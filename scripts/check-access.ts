import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  type AccessApp,
  type AccessPolicy,
  accessVerdict,
  liveHost,
  toAccessApp,
  wranglerHosts,
} from "../apps/api/src/access-check.ts";
import { loadDevVars, ROOT } from "./lib.ts";

// Archie's condition (v4 Phase 4c, 2026-12-04): a check that fails if a claim route sits behind Access.
// `pnpm cf:deploy` runs this before deploying (and with --live after). It only reads: the Access apps
// (Cloudflare API, needs the deploy token's "Access: Apps and Policies Read"), the Worker's settings
// and wrangler.jsonc.
// Review fixes 5 and 6 (2026-12-14):
// - an empty PUBLIC_BASE_URL FAILS (it used to skip);
// - PUBLIC_BASE_URL is read from the shell / .dev.vars, wrangler.jsonc "vars" and every "env.*.vars",
//   and the live Worker's own binding; any disagreement fails;
// - every Access app guarding the dashboard must let in OWNER_EMAIL only (no Everyone, 0.0.0.0/0,
//   country, domain or login-method rules).
const { values } = parseArgs({ options: { live: { type: "boolean", default: false } } });
const env = { ...loadDevVars(), ...process.env } as Record<string, string | undefined>;
const w = wranglerHosts(readFileSync(join(ROOT, "apps/api/wrangler.jsonc"), "utf8"), env);

function done(ok: boolean, lines: string[]) {
  for (const l of lines) console.log(l);
  if (!ok) {
    console.error(
      values.live
        ? "Access check FAILED AFTER DEPLOYING: the new version is ALREADY LIVE. Fix Access now (or roll back with `npx wrangler rollback`). See docs/runbooks/deploy.md → Public host."
        : "Access check failed: nothing was deployed. See docs/runbooks/deploy.md → Public host.",
    );
    process.exit(1);
  }
}

if (w.publicHostProblem) done(false, [`FAIL ${w.publicHostProblem}`]);

const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const api = async (path: string) => {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await r.json().catch(() => ({}))) as {
    success?: boolean;
    result?: unknown;
    result_info?: { total_pages?: number };
  };
  if (!r.ok || body.success === false)
    throw new Error(
      `Cloudflare API ${path} answered HTTP ${r.status}${r.status === 403 ? ' (give the deploy token "Access: Apps and Policies Read" and "Workers Scripts Read")' : ""}`,
    );
  return body;
};

// The live Worker's own PUBLIC_BASE_URL (a var set in the dashboard, or a secret). A 404 means the
// Worker doesn't exist yet (first deploy): the config alone decides.
const startLines: string[] = [];
let resolvedHost: string | null = w.publicHost;
if (account && token && w.workerName) {
  type Binding = { type?: string; name?: string; text?: string };
  let bindings: Binding[] | null = null;
  try {
    const b = await api(`/workers/scripts/${w.workerName}/settings`);
    bindings = (b.result as { bindings?: Binding[] } | undefined)?.bindings ?? [];
  } catch (e) {
    if (!/HTTP 404/.test((e as Error).message)) done(false, [`FAIL ${(e as Error).message}`]);
  }
  const l = liveHost(bindings, w.publicHost);
  if (l.problem) done(false, [`FAIL ${l.problem}`]);
  if (l.line) startLines.push(l.line);
  resolvedHost = l.host;
}

if (resolvedHost === null) {
  done(false, [
    ...startLines,
    "FAIL PUBLIC_BASE_URL is empty everywhere the check looks (shell, .dev.vars, wrangler.jsonc vars, the live Worker): set the public host before deploying",
  ]);
}
const publicHost = resolvedHost as string;

if (values.live) {
  // After the deploy: the public host answers claim paths itself (no Access login), and never /api.
  const lines: string[] = [...startLines];
  let ok = true;
  // A custom domain created by this deploy can take a few seconds to resolve (2026-12-17: ENOTFOUND
  // 2 s after wrangler created sites.ejtech.co.uk). Wait up to 60 s for DNS before probing; any other
  // error, or still no DNS after 60 s, fails as before.
  for (let waited = 0; ; waited += 5) {
    try {
      await lookup(publicHost);
      if (waited > 0) lines.push(`ok   ${publicHost} resolves (after ${waited} s)`);
      break;
    } catch (e) {
      const code = (e as { code?: string }).code;
      if ((code !== "ENOTFOUND" && code !== "EAI_AGAIN") || waited >= 60) throw e;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  const probe = async (url: string) =>
    fetch(url, { redirect: "manual", headers: { accept: "text/html" } });
  const offer = await probe(`https://${publicHost}/claim/offer/${"x".repeat(43)}`);
  const loc = offer.headers.get("location") ?? "";
  if (loc.includes("cloudflareaccess.com") || offer.status === 401 || offer.status === 403) {
    ok = false;
    lines.push(
      `FAIL https://${publicHost}/claim/offer/… sits behind Access (HTTP ${offer.status})`,
    );
  } else if (offer.status !== 404 || !offer.headers.get("x-robots-tag")?.includes("noindex")) {
    ok = false;
    lines.push(
      `FAIL https://${publicHost}/claim/offer/… answered HTTP ${offer.status}, not the Worker's noindex 404`,
    );
  } else lines.push(`ok   https://${publicHost}/claim/offer/… is public and noindex`);
  // Follow-up 2: nothing but the public routes answers on the public host: not /api, not the dashboard.
  for (const path of [
    "/api/health",
    "/",
    "/index.html",
    "/inbox",
    "/stop/probe",
    "/x402/check/1",
  ]) {
    const r = await probe(`https://${publicHost}${path}`);
    if (r.status >= 200 && r.status < 300) {
      ok = false;
      lines.push(`FAIL https://${publicHost}${path} answered without a login (HTTP ${r.status})`);
    } else lines.push(`ok   https://${publicHost}${path} doesn't answer (HTTP ${r.status})`);
  }
  // Telegram's webhook must reach the Worker (a 401 from the Worker for a missing secret), not Access.
  const tg = await fetch(`https://${publicHost}/webhooks/telegram`, {
    method: "POST",
    redirect: "manual",
    body: "{}",
  });
  const tgLoc = tg.headers.get("location") ?? "";
  if (tgLoc.includes("cloudflareaccess.com") || tg.status === 403 || tg.status === 302) {
    ok = false;
    lines.push(
      `FAIL https://${publicHost}/webhooks/telegram sits behind Access (HTTP ${tg.status})`,
    );
  } else
    lines.push(
      `ok   https://${publicHost}/webhooks/telegram reaches the Worker (HTTP ${tg.status})`,
    );
  done(ok, lines);
  process.exit(0);
}

const lines: string[] = [...startLines];
let ok = true;
if (!w.customDomains.includes(publicHost)) {
  ok = false;
  lines.push(`FAIL ${publicHost} isn't a Custom Domain in wrangler.jsonc "routes"`);
}
if (!account || !token) {
  done(false, [
    ...lines,
    "FAIL CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are needed to read the Access apps",
  ]);
}
const apps: AccessApp[] = [];
try {
  for (let page = 1; page <= 20; page++) {
    const b = await api(`/access/apps?page=${page}&per_page=100`);
    const rows = (b.result as Record<string, unknown>[]) ?? [];
    for (const raw of rows) {
      let policies = Array.isArray(raw.policies) ? (raw.policies as AccessPolicy[]) : [];
      if (policies.length === 0 && raw.id)
        policies = ((await api(`/access/apps/${raw.id}/policies`)).result as AccessPolicy[]) ?? [];
      apps.push(toAccessApp(raw, policies));
    }
    if (rows.length === 0 || page >= (b.result_info?.total_pages ?? 1)) break;
  }
} catch (e) {
  done(false, [...lines, `FAIL ${(e as Error).message}`]);
}
const v = accessVerdict(apps, {
  publicHost,
  dashboardHost: w.dashboardHost,
  ownerEmail: w.ownerEmail,
});
done(ok && v.ok, [...lines, ...v.lines]);
