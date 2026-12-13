import { CLAIM_PROBE_PATHS, PRIVATE_PROBE_PATHS } from "./public-host.ts";

/**
 * Archie's condition (v4 Phase 4c, 2026-12-04): "add a check that fails if a claim route sits behind
 * Access". This is the pure part: given the account's Access applications, does every claim path on
 * the public host resolve to a Bypass-for-everyone app, and does the dashboard's /api stay behind a
 * non-bypass app? `scripts/check-access.ts` fetches the apps (Cloudflare API, read-only) and runs it
 * before each deploy; any failure stops the deploy.
 *
 * Access picks the most specific application for a URL. Which counts as "more specific" between an exact
 * host with a short path and a wildcard host with a longer one isn't something to guess at, so the check
 * is conservative: it ranks the matching apps both ways and both winners must give the same answer.
 */
export interface AccessPolicy {
  decision: string;
  include?: Record<string, unknown>[];
}
export interface AccessApp {
  name: string;
  /** Public hostnames with optional paths, e.g. "sites.ejtech.co.uk", "*.ejtech.co.uk/claim/*". */
  domains: string[];
  policies: AccessPolicy[];
}

interface Target {
  host: string;
  path: string;
}

const split = (d: string): Target => {
  const s = d
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "");
  const i = s.indexOf("/");
  const host = i === -1 ? s : s.slice(0, i);
  const path = i === -1 ? "/" : s.slice(i).replace(/\*+$/, "");
  return { host, path: path.startsWith("/") ? path : `/${path}` };
};

/** How an app's domain matches a URL: null when it doesn't. */
function match(domain: string, url: Target): { hostExact: boolean; pathLen: number } | null {
  const d = split(domain);
  let hostExact: boolean;
  if (d.host === url.host) hostExact = true;
  else if (d.host.startsWith("*.") && url.host.endsWith(d.host.slice(1))) hostExact = false;
  else return null;
  const p = d.path === "/" ? "/" : d.path.replace(/\/$/, "");
  if (p !== "/" && url.path !== p && !url.path.startsWith(`${p}/`)) return null;
  return { hostExact, pathLen: p === "/" ? 0 : p.length };
}

/** A policy that lets anyone in without logging in. */
const bypassesEveryone = (a: AccessApp) =>
  a.policies.some(
    (p) =>
      p.decision === "bypass" &&
      (p.include ?? []).some((r) => Object.keys(r).length === 1 && "everyone" in r),
  );

/** The app Access would apply, ranked both ways (see above); null when no app covers the URL. */
function winners(apps: AccessApp[], url: Target): [AccessApp, AccessApp] | null {
  const m = apps.flatMap((a) =>
    a.domains.flatMap((d) => {
      const x = match(d, url);
      return x ? [{ a, ...x }] : [];
    }),
  );
  if (m.length === 0) return null;
  const byHost = [...m].sort(
    (x, y) => Number(y.hostExact) - Number(x.hostExact) || y.pathLen - x.pathLen,
  );
  const byPath = [...m].sort(
    (x, y) => y.pathLen - x.pathLen || Number(y.hostExact) - Number(x.hostExact),
  );
  return [(byHost[0] as (typeof m)[0]).a, (byPath[0] as (typeof m)[0]).a];
}

export interface AccessVerdict {
  ok: boolean;
  lines: string[];
}

export function accessVerdict(
  apps: AccessApp[],
  o: { publicHost: string | null; dashboardHost: string },
): AccessVerdict {
  const lines: string[] = [];
  let ok = true;
  const fail = (s: string) => {
    ok = false;
    lines.push(`FAIL ${s}`);
  };
  const pass = (s: string) => lines.push(`ok   ${s}`);

  // The dashboard's API must stay behind Access (an app that isn't a bypass for everyone).
  const dash = winners(apps, { host: o.dashboardHost, path: "/api/health" });
  if (!dash) fail(`${o.dashboardHost}/api is covered by no Access app`);
  else if (dash.some(bypassesEveryone))
    fail(
      `${o.dashboardHost}/api would be public: "${dash.find(bypassesEveryone)?.name}" bypasses it`,
    );
  else pass(`${o.dashboardHost}/api is behind Access ("${dash[0].name}")`);

  if (o.publicHost === null) {
    lines.push("skip no PUBLIC_BASE_URL: claim pages answer on no host, so nothing is public");
    return { ok, lines };
  }
  if (o.publicHost === o.dashboardHost)
    fail(`the public host can't be the dashboard's host (${o.dashboardHost})`);
  for (const path of CLAIM_PROBE_PATHS) {
    const w = winners(apps, { host: o.publicHost, path });
    if (!w)
      fail(`${o.publicHost}${path} is covered by no Access app (add one with the action Bypass)`);
    else if (!w.every(bypassesEveryone))
      fail(
        `${o.publicHost}${path} sits behind Access ("${w.find((a) => !bypassesEveryone(a))?.name}"): give the public host its own Access app with a Bypass policy for Everyone`,
      );
    else pass(`${o.publicHost}${path} is public ("${w[0].name}", Bypass)`);
  }
  // Follow-up 2 (2026-12-13): the Bypass covers only the public routes. Everything else on the public
  // host (/, the dashboard's files, /api, letters, x402) must sit behind an Access app that isn't a
  // Bypass, so a whole-host Bypass fails the deploy. The Worker 404s those paths there as well.
  const wide: string[] = [];
  for (const path of PRIVATE_PROBE_PATHS) {
    const w = winners(apps, { host: o.publicHost, path });
    if (!w) wide.push(`${path} (no Access app)`);
    else if (w.some(bypassesEveryone)) wide.push(`${path} ("${w.find(bypassesEveryone)?.name}")`);
  }
  if (wide.length)
    fail(
      `the public host's Bypass is too wide or the rest of the host has no Access app: ${wide.join(", ")}. Bypass only the listed paths and put the whole host behind an Allow app`,
    );
  else pass(`${o.publicHost}: everything but the public routes is behind Access`);
  return { ok, lines };
}

/** The Cloudflare API's application objects → AccessApp (destinations; self_hosted_domains; domain). */
export function toAccessApp(raw: Record<string, unknown>, policies: AccessPolicy[]): AccessApp {
  const dest = Array.isArray(raw.destinations)
    ? (raw.destinations as { type?: string; uri?: string }[])
        .filter((d) => (d.type ?? "public") === "public" && typeof d.uri === "string")
        .map((d) => d.uri as string)
    : [];
  const legacy = Array.isArray(raw.self_hosted_domains)
    ? (raw.self_hosted_domains as string[])
    : [];
  const one = typeof raw.domain === "string" ? [raw.domain] : [];
  return {
    name: String(raw.name ?? raw.id ?? "unnamed"),
    domains: [...new Set(dest.length ? dest : legacy.length ? legacy : one)],
    policies,
  };
}

/** Strips // and /* *\/ comments outside strings, and trailing commas, so JSONC parses as JSON. */
export function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** What the Worker's wrangler.jsonc says about hosts and the claim rate limit. */
export function wranglerHosts(text: string) {
  const c = parseJsonc(text) as {
    routes?: { pattern: string; custom_domain?: boolean }[];
    vars?: Record<string, string>;
    ratelimits?: {
      name: string;
      namespace_id: string;
      simple: { limit: number; period: number };
    }[];
  };
  const routes = c.routes ?? [];
  const dashboardHost = routes[0]?.pattern.toLowerCase() ?? "";
  const base = c.vars?.PUBLIC_BASE_URL ?? "";
  let publicHost: string | null = null;
  if (base) publicHost = new URL(base).hostname.toLowerCase();
  return {
    dashboardHost,
    publicHost,
    customDomains: routes.filter((r) => r.custom_domain).map((r) => r.pattern.toLowerCase()),
    claimRateLimit: c.ratelimits?.find((r) => r.name === "CLAIM_RATE_LIMIT") ?? null,
  };
}
