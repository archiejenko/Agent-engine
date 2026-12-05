import { loadSalesLinkConfig } from "@ae/config";
import type { MiddlewareHandler } from "hono";

/**
 * Archie's conditions for the public checkout page (v4 Phase 4c approval, 2026-12-04):
 * - claim pages are served on the public hostname (an Access app with the action Bypass), never on the
 *   dashboard's hostname behind Access; and the public hostname serves only public paths, never /api or
 *   the dashboard;
 * - every claim response is noindex and rate-limited per visitor.
 * `scripts/check-access.ts` checks the Access side before each deploy.
 */

/** Paths a buyer can reach without logging in. Everything else is the dashboard (behind Access). */
export const PUBLIC_PREFIXES = [
  "/x402/",
  "/public/",
  "/webhooks/",
  "/demo/",
  "/stop/",
  "/claim/",
  "/s/",
] as const;
/** Claim pages: the checkout and the forms after it. These answer only on the public hostname. */
export const CLAIM_PREFIXES = ["/claim/", "/public/claim/"] as const;
/** Sample claim paths the Access check tests (a token's shape, not a real token). */
export const CLAIM_PROBE_PATHS = [
  "/claim/offer/probe",
  "/claim/offer/probe/thanks",
  "/public/claim/offer/probe",
] as const;

export const NOINDEX = {
  "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "no-store",
  // The token is in the URL: never send it on to another site (Stripe included) as a Referer.
  "Referrer-Policy": "no-referrer",
};

const starts = (path: string, prefixes: readonly string[]) =>
  prefixes.some((p) => path.startsWith(p));
export const isClaimPath = (path: string) => starts(path, CLAIM_PREFIXES);
export const isPublicPath = (path: string) => starts(path, PUBLIC_PREFIXES);

/** The host part of PUBLIC_BASE_URL, or null when it's unset or not a URL. */
export function publicHostOf(baseUrl: string | undefined | null): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

const notFound = (body = "Not found") =>
  new Response(body, {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", ...NOINDEX },
  });

/**
 * Host rules. With no public host configured (null), claim pages answer nowhere: fail closed.
 * - A claim path on any host but the public one: 404.
 * - On the public host, anything that isn't a public path (the dashboard, /api): 404.
 */
export function hostGate(publicHost: string | null): MiddlewareHandler {
  return async (c, next) => {
    const url = new URL(c.req.url);
    const host = url.hostname.toLowerCase();
    const onPublic = publicHost !== null && host === publicHost;
    if (isClaimPath(url.pathname) && !onPublic) return notFound();
    if (onPublic && !isPublicPath(url.pathname)) return notFound();
    await next();
  };
}

/** The Workers Rate Limiting binding's shape (`env.CLAIM_RATE_LIMIT.limit({ key })`). */
export interface RateLimiter {
  limit(o: { key: string }): Promise<{ success: boolean }>;
}

/** A fixed-window limiter for local runs and tests (the Worker uses the binding). */
export function memoryRateLimiter(
  limit: number,
  periodS: number,
  now: () => number = Date.now,
): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    async limit({ key }) {
      const t = now();
      const w = windows.get(key);
      if (!w || t - w.start >= periodS * 1000) {
        windows.set(key, { start: t, count: 1 });
        return { success: true };
      }
      if (w.count >= limit) return { success: false };
      w.count += 1;
      return { success: true };
    },
  };
}

export const defaultClaimLimiter = () => {
  const r = loadSalesLinkConfig().public_rate_limit;
  return memoryRateLimiter(r.limit, r.period_s);
};

/** Rate limit per visitor IP on every claim path. Over the limit: 429, noindex. */
export function claimRateLimit(limiter: (env: unknown) => RateLimiter): MiddlewareHandler {
  return async (c, next) => {
    if (!isClaimPath(new URL(c.req.url).pathname)) return next();
    const ip = c.req.header("cf-connecting-ip") ?? "local";
    const { success } = await limiter(c.env).limit({ key: `claim:${ip}` });
    if (!success)
      return new Response("Too many requests. Please wait a minute and try again.", {
        status: 429,
        headers: { "content-type": "text/plain; charset=utf-8", "Retry-After": "60", ...NOINDEX },
      });
    await next();
  };
}
