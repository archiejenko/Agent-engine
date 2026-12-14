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

/**
 * Review fix 6 (2026-12-14): an include rule that lets in anyone at all, however it's written: Everyone,
 * an IP range of the whole internet (0.0.0.0/0 or ::/0), or a country rule (everyone in that country,
 * with no login).
 */
export function opensToEveryone(rule: Record<string, unknown>): boolean {
  if ("everyone" in rule) return true;
  if ("geo" in rule) return true;
  const ip = (rule.ip as { ip?: string } | undefined)?.ip;
  if (typeof ip === "string" && /\/0$/.test(ip.trim())) return true;
  return false;
}

/** A policy that lets anyone in without logging in. */
const bypassesEveryone = (a: AccessApp) =>
  a.policies.some(
    (p) => p.decision === "bypass" && (p.include ?? []).some((r) => opensToEveryone(r)),
  );

/**
 * Review fix 5 (2026-12-14): a policy is limited to Archie when it is an Allow (or a Deny, which only
 * keeps people out) whose every include rule is exactly Archie's email. Anything else (a Bypass, an
 * email domain, a group, an IP range, a country, Everyone, a service token) lets someone else in.
 */
export function ownerOnly(p: AccessPolicy, ownerEmail: string): boolean {
  if (p.decision === "deny") return true;
  if (p.decision !== "allow") return false;
  const inc = p.include ?? [];
  return (
    inc.length > 0 &&
    inc.every((r) => {
      if (Object.keys(r).length !== 1 || !("email" in r)) return false;
      const e = (r.email as { email?: string } | undefined)?.email;
      return typeof e === "string" && e.trim().toLowerCase() === ownerEmail.trim().toLowerCase();
    })
  );
}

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
  o: { publicHost: string | null; dashboardHost: string; ownerEmail: string | null },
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

  // Review fix 5: every Access app that guards the dashboard (or the private part of the public host)
  // must let in Archie's email and nobody else.
  const guarding = new Map<string, AccessApp>();
  const guard = (host: string, path: string) => {
    for (const a of winners(apps, { host, path }) ?? []) guarding.set(a.name, a);
  };
  for (const path of ["/", "/api/health", "/index.html", "/inbox"]) guard(o.dashboardHost, path);
  if (o.publicHost) for (const path of PRIVATE_PROBE_PATHS) guard(o.publicHost, path);
  if (!o.ownerEmail)
    fail(
      "OWNER_EMAIL isn't set: the check can't tell whether the Access policies are limited to you",
    );
  else
    for (const a of guarding.values()) {
      const loose = a.policies.filter((p) => !ownerOnly(p, o.ownerEmail as string));
      if (loose.length)
        fail(
          `Access app "${a.name}" lets in more than your email: ${loose
            .map((p) => `${p.decision} ${JSON.stringify(p.include ?? [])}`)
            .join("; ")}. Limit every policy to your email only`,
        );
      else pass(`Access app "${a.name}" lets in your email only`);
    }

  if (o.publicHost === null) {
    // Review fix 6: an empty PUBLIC_BASE_URL is a failure, not a skip.
    fail(
      "PUBLIC_BASE_URL is empty: set the public host (docs/runbooks/deploy.md → Public host) before deploying",
    );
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

/** A URL's host, lower case; null for an empty or unreadable value. */
const hostOf = (v: string | undefined | null): string | null => {
  if (!v?.trim()) return null;
  try {
    return new URL(v.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
};

/**
 * What the Worker's wrangler.jsonc (and the shell running the check) say about hosts and the claim rate
 * limit. Review fix 6: PUBLIC_BASE_URL is read however it's configured: the shell's environment
 * (or .dev.vars), the top-level "vars", and every "env.<name>.vars". The live Worker's own value is
 * compared by scripts/check-access.ts. Differing values are reported, never guessed between.
 */
export function wranglerHosts(text: string, env: Record<string, string | undefined> = {}) {
  const c = parseJsonc(text) as {
    name?: string;
    routes?: { pattern: string; custom_domain?: boolean }[];
    vars?: Record<string, string>;
    env?: Record<string, { vars?: Record<string, string> }>;
    ratelimits?: {
      name: string;
      namespace_id: string;
      simple: { limit: number; period: number };
    }[];
  };
  const routes = c.routes ?? [];
  const dashboardHost = routes[0]?.pattern.toLowerCase() ?? "";
  const sources: { where: string; value: string }[] = [];
  const add = (where: string, v: string | undefined) => {
    if (v !== undefined) sources.push({ where, value: v });
  };
  add("the shell's PUBLIC_BASE_URL", env.PUBLIC_BASE_URL);
  add('wrangler.jsonc "vars"', c.vars?.PUBLIC_BASE_URL);
  for (const [name, e] of Object.entries(c.env ?? {}))
    add(`wrangler.jsonc "env.${name}.vars"`, e.vars?.PUBLIC_BASE_URL);
  const hosts = sources.map((x) => ({ ...x, host: hostOf(x.value) }));
  const set = [...new Set(hosts.map((h) => h.host).filter((h): h is string => h !== null))];
  const unreadable = hosts.filter((h) => h.value.trim() && h.host === null);
  return {
    workerName: c.name ?? null,
    dashboardHost,
    publicHost: set.length === 1 ? (set[0] as string) : null,
    /** Where PUBLIC_BASE_URL was found, and any disagreement or unreadable value (each fails the check). */
    publicHostSources: hosts,
    publicHostProblem:
      set.length > 1
        ? `PUBLIC_BASE_URL differs between ${hosts
            .filter((h) => h.host)
            .map((h) => `${h.where} (${h.host})`)
            .join(" and ")}`
        : unreadable.length
          ? `PUBLIC_BASE_URL in ${unreadable.map((h) => h.where).join(", ")} isn't a URL`
          : null,
    /** Archie's email for the Access policy check (review fix 5): the shell's OWNER_EMAIL or a var. */
    ownerEmail: (env.OWNER_EMAIL ?? c.vars?.OWNER_EMAIL ?? "").trim().toLowerCase() || null,
    customDomains: routes.filter((r) => r.custom_domain).map((r) => r.pattern.toLowerCase()),
    claimRateLimit: c.ratelimits?.find((r) => r.name === "CLAIM_RATE_LIMIT") ?? null,
  };
}

/**
 * Review fix 6: compares the deployed Worker's own PUBLIC_BASE_URL binding (Cloudflare API, script
 * settings → bindings) with the host the config gives. A plain-text var is read and must match; a
 * secret can't be read back, so it passes only if the config also names a host (the deploy then sets
 * the same value). Returns the host to check and a problem (each problem fails the check).
 */
export function liveHost(
  bindings: { type?: string; name?: string; text?: string }[] | null,
  configHost: string | null,
): { host: string | null; problem: string | null; line: string | null } {
  const b = (bindings ?? []).find((x) => x.name === "PUBLIC_BASE_URL");
  if (!b) return { host: configHost, problem: null, line: null };
  if (b.type === "plain_text") {
    const h = hostOf(b.text);
    if (configHost && h && h !== configHost)
      return {
        host: null,
        problem: `the live Worker's PUBLIC_BASE_URL (${h}) differs from the config (${configHost})`,
        line: null,
      };
    if (!h && b.text?.trim())
      return { host: null, problem: "the live Worker's PUBLIC_BASE_URL isn't a URL", line: null };
    return {
      host: configHost ?? h,
      problem: null,
      line: h ? `ok   the live Worker's PUBLIC_BASE_URL is ${h}` : null,
    };
  }
  if (!configHost)
    return {
      host: null,
      problem:
        "the live Worker's PUBLIC_BASE_URL is a secret the check can't read: also put the same URL in the deploy shell's PUBLIC_BASE_URL",
      line: null,
    };
  return {
    host: configHost,
    problem: null,
    line: `ok   the live Worker's PUBLIC_BASE_URL is a secret (unreadable); checking ${configHost} from the config`,
  };
}
