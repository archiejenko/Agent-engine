import { join } from "node:path";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { expect, it } from "vitest";
import { useFixedClock } from "../../../../tests/fixed-clock.ts";
import { runV3Phase5Gate } from "./v3-phase5.ts";

useFixedClock();

it("v3 Phase 5 gate passes", async () => {
  const storage = await openSqliteStorage(":memory:");
  const r = await runV3Phase5Gate(storage, join(import.meta.dirname, "../../../.."));
  for (const c of r.criteria)
    expect(c.status, `${c.criterion}: ${c.evidence}`).toBe("passed (synthetic)");
}, 120_000);
