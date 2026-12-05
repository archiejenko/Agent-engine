import type { DecisionsConfig } from "@ae/config";
import type { Storage } from "@ae/storage";
import { backfillVault } from "@ae/verification";

/**
 * The production backfill of the v4 tables (decided 2026-11-30; v4 Phase 3). Deploys create the v4 tables
 * empty; filling them runs the SAME code the pre-deploy rehearsal runs (`backfillVault`), once, only after
 * Archie approves one decision card (rule 18). The safe default is "don't run" (rule 19), and a defaulted
 * card is never an approval. Running it twice changes nothing: the job checks its done flag, and the
 * backfill itself only upserts.
 */
export const BACKFILL = {
  type: "v4_backfill",
  ref: "v4_backfill:production",
  approved: "v4_backfill:approved",
  done: "v4_backfill:done",
} as const;

/** Opens the card once, while the backfill hasn't run and no card is open. */
export async function openBackfillDecision(storage: Storage, dcfg: DecisionsConfig, now: Date) {
  if (await storage.controls.get(BACKFILL.done)) return false;
  if (await storage.controls.get(BACKFILL.approved)) return false;
  if (await storage.decisions.openFor(BACKFILL.type, BACKFILL.ref)) return false;
  const hours = dcfg.deadline_hours[BACKFILL.type] ?? 168;
  await storage.decisions.open({
    type: BACKFILL.type,
    source_ref: BACKFILL.ref,
    summary:
      "Fill the v4 tables in production (businesses and their IDs, signals, routes and channels) from the data already there. It runs the same code as the pre-deploy rehearsal, once. Nothing is sent or spent.",
    money_at_stake_gbp: 0,
    money_kind: "none",
    options: [
      {
        key: "run",
        label: "Run the backfill",
        effect: "The next scheduled run fills the v4 tables once.",
      },
      {
        key: "dont_run",
        label: "Not now",
        effect: "Nothing changes. The card comes back after its deadline.",
      },
    ],
    recommended: "run",
    safe_default: "dont_run",
    deadline: new Date(now.getTime() + hours * 3_600_000).toISOString(),
    context: { same_code_as: "pnpm rehearse:prod (v4 backfill)" },
    synthetic: false,
  });
  return true;
}

/** Runs the backfill once, only after a recorded approval. Returns its report, or null when it didn't run. */
export async function runApprovedBackfill(storage: Storage, now: () => Date) {
  if (!(await storage.controls.get(BACKFILL.approved))) return null;
  if (await storage.controls.get(BACKFILL.done)) return null;
  const report = await backfillVault(storage, { now });
  await storage.controls.set(BACKFILL.done, { at: now().toISOString(), report }, "v4_backfill");
  return report;
}
