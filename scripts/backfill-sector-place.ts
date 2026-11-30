// Missions plan §3: sets sector and place on every company that hasn't got them at the current sector
// map version. Idempotent and resumable (stop it any time; run it again to carry on).
//
//   pnpm backfill:sector-place            # writes
//   pnpm backfill:sector-place --dry      # counts only
//   AE_DB=data/other.sqlite pnpm backfill:sector-place
//
// On Cloudflare the same function runs as the one-off backfill job (v4 Phase 3), never from a laptop
// against production.
import { parseArgs } from "node:util";
import { backfillSectorPlace } from "@ae/verification";
import { log, openDb } from "./lib.ts";

const { values } = parseArgs({
  options: { dry: { type: "boolean", default: false }, batch: { type: "string", default: "500" } },
});
const storage = await openDb();
const r = await backfillSectorPlace(storage, {
  dry: values.dry,
  batch: Number(values.batch),
  log,
});
const pct = (n: number) => (r.coverage.total ? ((100 * n) / r.coverage.total).toFixed(1) : "0.0");
console.log(
  `${r.dry ? "Dry run: would set" : "Set"} ${r.processed.toLocaleString()} companies in ${r.batches} batches.`,
);
console.log(
  `Coverage: ${r.coverage.with_sector.toLocaleString()} of ${r.coverage.total.toLocaleString()} have a sector (${pct(r.coverage.with_sector)}%), ${r.coverage.with_place.toLocaleString()} have a place (${pct(r.coverage.with_place)}%).`,
);
console.log(`By sector: ${JSON.stringify(r.coverage.by_sector)}`);
