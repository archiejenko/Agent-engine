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

/**
 * Archie's follow-up 2 to Phase 3 (2026-12-13): the public host answers **only** the offer pages and the
 * webhooks they need. Every route is listed exactly (method + path shape), never by prefix, so a new
 * route is private until someone adds it here on purpose (and CODEOWNERS sends that to Archie).
 * Anything else on the public host, including `/`, the dashboard's files and `/api`, is a 404 from the
 * Worker, whatever the Access app in front of the host says.
 *
 * Each entry gives the reason it is public. Removed from the public host on 2026-12-13 (they still exist
 * on the dashboard host, behind Access): the letters' `/claim/:slug`, `/public/claim/:slug`, `/s/:slug`,
 * `/demo/*`, `/stop/*`, the human check's `/public/checkout` and x402's `/x402/check/*`. Re-adding one is
 * a one-line change here plus a path on the Access Bypass app, and needs Archie's say-so.
 */
export const PUBLIC_ROUTES: readonly { method: "GET" | "POST"; path: RegExp; why: string }[] = [
  { method: "GET", path: /^\/claim\/offer\/[^/]+$/, why: "the offer page" },
  { method: "GET", path: /^\/claim\/offer\/[^/]+\/thanks$/, why: "after paying" },
  { method: "GET", path: /^\/claim\/offer\/[^/]+\/cancelled$/, why: "after cancelling checkout" },
  { method: "POST", path: /^\/public\/claim\/offer\/[^/]+$/, why: "the offer page's Buy button" },
  { method: "GET", path: /^\/claim\/details\/[^/]+$/, why: "the form linked from the paid email" },
  { method: "POST", path: /^\/public\/claim\/details\/[^/]+$/, why: "that form's submit" },
  { method: "POST", path: /^\/webhooks\/stripe$/, why: "Stripe confirms an offer page payment" },
  { method: "POST", path: /^\/webhooks\/smartlead$/, why: "replies, bounces and opt-outs" },
  { method: "POST", path: /^\/webhooks\/telegram$/, why: "Archie's Telegram buttons" },
];

/** The Access Bypass app's paths: exactly what the public routes need, nothing wider. */
export const PUBLIC_ACCESS_PATHS = [
  "/claim/offer/*",
  "/public/claim/offer/*",
  "/claim/details/*",
  "/public/claim/details/*",
  "/webhooks/stripe",
  "/webhooks/smartlead",
  "/webhooks/telegram",
] as const;

/** Claim pages: the checkout and the forms after it. These answer only on the public hostname. */
export const CLAIM_PREFIXES = ["/claim/", "/public/claim/"] as const;
/** Sample paths the Access check needs to be public (a token's shape, not a real token). */
export const CLAIM_PROBE_PATHS = [
  "/claim/offer/probe",
  "/claim/offer/probe/thanks",
  "/public/claim/offer/probe",
  "/claim/details/probe",
  "/webhooks/stripe",
  "/webhooks/smartlead",
  "/webhooks/telegram",
] as const;
/** Sample paths on the public host that must NOT be covered by a Bypass (dashboard, API, the rest). */
export const PRIVATE_PROBE_PATHS = [
  "/",
  "/index.html",
  "/assets/index.js",
  "/inbox",
  "/api/health",
  "/api/controls",
  "/x402/check/00000000",
  "/stop/probe",
  "/demo/probe",
  "/s/probe",
  "/claim/probe",
  "/public/checkout",
  "/webhooks/other",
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
/** True only for a route listed in PUBLIC_ROUTES (method and path). HEAD counts as GET. */
export const isPublicRoute = (method: string, path: string) => {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  return PUBLIC_ROUTES.some((r) => r.method === m && r.path.test(path));
};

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
 * - On the public host, anything that isn't a listed public route (the dashboard, /api, the rest): 404.
 */
export function hostGate(publicHost: string | null): MiddlewareHandler {
  return async (c, next) => {
    const url = new URL(c.req.url);
    const host = url.hostname.toLowerCase();
    const onPublic = publicHost !== null && host === publicHost;
    if (isClaimPath(url.pathname) && !onPublic) return notFound();
    if (onPublic && !isPublicRoute(c.req.method, url.pathname)) return notFound();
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

/**
 * Where a request goes before the app runs (the Worker runs first for every request, `run_worker_first:
 * true`): the public host never reaches the dashboard's files; the dashboard host gets its files for any
 * path the app doesn't own. Pure, so it is tested without Cloudflare.
 */
export function routeRequest(
  o: { host: string; path: string; method: string },
  publicHost: string | null,
): "app" | "assets" | "not_found" {
  const onPublic = publicHost !== null && o.host.toLowerCase() === publicHost;
  if (onPublic) return isPublicRoute(o.method, o.path) ? "app" : "not_found";
  return APP_PREFIXES.some((p) => o.path === p.slice(0, -1) || o.path.startsWith(p))
    ? "app"
    : "assets";
}
/** Paths the Hono app owns on the dashboard host (everything else is the dashboard's files). */
export const APP_PREFIXES = [
  "/api/",
  "/x402/",
  "/public/",
  "/webhooks/",
  "/demo/",
  "/stop/",
  "/claim/",
  "/s/",
] as const;
export { notFound as publicNotFound };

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
