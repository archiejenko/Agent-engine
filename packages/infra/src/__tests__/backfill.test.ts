import { loadDecisionsConfig, loadInfraConfig } from "@ae/config";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { BACKFILL, openBackfillDecision, runApprovedBackfill } from "../backfill.ts";
import { decide, expireDecisions } from "../decisions.ts";

/** v4 Phase 3: the production backfill runs only after Archie approves one card, and only once. */
let storage: Storage;
const dcfg = loadDecisionsConfig();
const deps = () => ({ storage, cfg: loadInfraConfig(), dcfg });
beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
});

describe("v4 production backfill (decision-gated)", () => {
  it("opens ONE card; nothing runs before an approval", async () => {
    expect(await openBackfillDecision(storage, dcfg, new Date())).toBe(true);
    expect(await openBackfillDecision(storage, dcfg, new Date())).toBe(false);
    expect(await storage.decisions.list({ type: BACKFILL.type, limit: 10 })).toHaveLength(1);
    expect(await runApprovedBackfill(storage, () => new Date())).toBeNull();
  });

  it("Archie's 'run' approves it; it runs once, and a second run changes nothing", async () => {
    await openBackfillDecision(storage, dcfg, new Date());
    const card = (await storage.decisions.list({ type: BACKFILL.type, limit: 1 }))[0];
    if (!card) throw new Error("no card");
    await decide(deps(), card.id, "run", "archie");
    const first = await runApprovedBackfill(storage, () => new Date());
    expect(first).not.toBeNull();
    expect(await runApprovedBackfill(storage, () => new Date())).toBeNull();
    expect(await openBackfillDecision(storage, dcfg, new Date())).toBe(false); // done: no new card
  });

  it("a card left to its deadline defaults to 'don't run' and is never an approval", async () => {
    await openBackfillDecision(storage, dcfg, new Date(Date.now() - 400 * 3_600_000));
    await expireDecisions({ ...deps(), now: () => new Date() });
    const card = (await storage.decisions.list({ type: BACKFILL.type, limit: 1 }))[0];
    expect(card?.status).toBe("defaulted");
    expect(await storage.controls.get(BACKFILL.approved)).toBeFalsy();
    expect(await runApprovedBackfill(storage, () => new Date())).toBeNull();
  });
});
