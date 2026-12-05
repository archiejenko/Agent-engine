// Missions plan §3 (country-aware): sets sector and place on every business that hasn't got them at
// the current sector map version, in every market. Idempotent and resumable (stop it any time; run it
// again to carry on).
//
//   pnpm backfill:sector-place                 # writes, every market
//   pnpm backfill:sector-place --market UK     # one market
//   pnpm backfill:sector-place --dry           # counts only
//   pnpm backfill:sector-place --compare-m0    # read only: what changes versus M0, and why
//   AE_DB=data/other.sqlite pnpm backfill:sector-place
//
// US businesses need US sources (v4 Phase 6); until then they're "unclassified" with no place. On
// Cloudflare the same function runs as the one-off backfill job (v4 Phase 3), never from a laptop
// against production.
import { parseArgs } from "node:util";
import { backfillSectorPlace, compareWithM0 } from "@ae/verification";
import { log, openDb } from "./lib.ts";

const { values } = parseArgs({
  options: {
    dry: { type: "boolean", default: false },
    batch: { type: "string", default: "500" },
    market: { type: "string" },
    "compare-m0": { type: "boolean", default: false },
    target: { type: "string" },
    via: { type: "string", default: "wrangler" },
  },
});
const market = values.market?.toUpperCase();
if (market && market !== "UK" && market !== "US") throw new Error("--market is UK or US");
if (values.target && (values.target !== "production" || !values["compare-m0"]))
  throw new Error("--target production works only with --compare-m0 (read only)");
const storage = values.target ? await productionReadOnly(values.via ?? "wrangler") : await openDb();
if (values["compare-m0"]) {
  // Read only: nothing is written.
  const c = await compareWithM0(storage, { log });
  console.log(
    `Compared ${c.companies.toLocaleString()} Companies House companies with M0 (nothing written).`,
  );
  console.log(
    `Sector would change for ${c.sector_changed.toLocaleString()}; place for ${c.place_changed.toLocaleString()}.`,
  );
  console.log(
    `  no SIC code → "unclassified" (was "other"): ${c.by_reason.no_sic_now_unclassified.toLocaleString()}`,
  );
  console.log(
    `  dormant (only SIC 99999): ${c.dormant_99999.total.toLocaleString()} companies, ${c.dormant_99999.changed.toLocaleString()} would change`,
  );
  console.log(`  any other reason (should be 0): ${c.by_reason.other.toLocaleString()}`);
  if (c.examples.length) console.log(JSON.stringify(c.examples, null, 2));
  process.exit(c.by_reason.other || c.place_changed ? 1 : 0);
}
const r = await backfillSectorPlace(storage, {
  dry: values.dry,
  batch: Number(values.batch),
  log,
  ...(market ? { market: market as "UK" | "US" } : {}),
});
const c = r.coverage;
const pct = (n: number) => (c.total ? ((100 * n) / c.total).toFixed(1) : "0.0");
console.log(
  `${r.dry ? "Dry run: would set" : "Set"} ${r.processed.toLocaleString()} businesses in ${r.batches} batches.`,
);
console.log(
  `Coverage${market ? ` (${market})` : ""}: ${c.with_sector.toLocaleString()} of ${c.total.toLocaleString()} have a sector (${pct(c.with_sector)}%), ${c.unclassified.toLocaleString()} of them unclassified; ${c.with_place.toLocaleString()} have a place (${pct(c.with_place)}%), ${c.approximate_place.toLocaleString()} approximate.`,
);
console.log(`By sector: ${JSON.stringify(c.by_sector)}`);

/**
 * Production's companies database, READ ONLY (first-load plan, step 6). `--via wrangler` uses
 * `wrangler login` on a laptop; `--via http` uses the Cloudflare API (CLOUDFLARE_API_TOKEN, or the
 * token a cloud session's proxy injects). Both refuse anything but a single SELECT.
 */
async function productionReadOnly(via: string) {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { SqlStorage } = await import("@ae/storage");
  const { readOnlyDriver } = await import("@ae/storage/first-load");
  const { httpReadOnlyD1, wranglerD1 } = await import("@ae/storage/d1-remote");
  const { ROOT } = await import("./lib.ts");
  const cfg = readFileSync(join(ROOT, "apps/api/wrangler.jsonc"), "utf8");
  const m = cfg.match(
    /"binding":\s*"FACTS",\s*"database_name":\s*"([^"]+)",[\s\S]*?"database_id":\s*"([^"]+)"/,
  );
  if (!m?.[1] || !m[2]) throw new Error("no FACTS database in apps/api/wrangler.jsonc");
  const [, name, id] = m;
  if (via === "http") {
    const token = process.env.CLOUDFLARE_API_TOKEN ?? "injected-by-proxy";
    let account = process.env.CLOUDFLARE_ACCOUNT_ID;
    if (!account) {
      const r = (await (
        await fetch("https://api.cloudflare.com/client/v4/accounts", {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()) as { result?: { id: string }[] };
      account = r.result?.[0]?.id;
    }
    if (!account) throw new Error("no Cloudflare account id (set CLOUDFLARE_ACCOUNT_ID)");
    return new SqlStorage(
      readOnlyDriver(httpReadOnlyD1({ name, accountId: account, databaseId: id, token })),
    );
  }
  return new SqlStorage(readOnlyDriver(wranglerD1(name, { cwd: ROOT })));
}
