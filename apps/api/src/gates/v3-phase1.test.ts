import { join } from "node:path";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { expect, it } from "vitest";
import { useFixedClock } from "../../../../tests/fixed-clock.ts";
import { runV3Phase1Gate } from "./v3-phase1.ts";

useFixedClock();

it("v3 Phase 1 gate passes", async () => {
  const storage = await openSqliteStorage(":memory:");
  const r = await runV3Phase1Gate(storage, join(import.meta.dirname, "../../../.."));
  for (const c of r.criteria)
    expect(c.status, `${c.criterion}: ${c.evidence}`).toBe("passed (synthetic)");
}, 300_000);
