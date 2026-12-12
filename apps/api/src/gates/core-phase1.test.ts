import { openSqliteStorage } from "@ae/storage/sqlite";
import { expect, it } from "vitest";
import { runCorePhase1Gate } from "./core-phase1.ts";

it("core build Phase 1 gate passes", async () => {
  const storage = await openSqliteStorage(":memory:");
  const r = await runCorePhase1Gate(storage);
  for (const c of r.criteria)
    expect(c.status, `${c.criterion}: ${c.evidence}`).toBe("passed (synthetic)");
}, 120_000);
