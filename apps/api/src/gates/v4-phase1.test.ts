import { join } from "node:path";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { expect, it } from "vitest";
import { useFixedClock } from "../../../../tests/fixed-clock.ts";
import { runV4Phase1Gate } from "./v4-phase1.ts";

useFixedClock();

it("v4 Phase 1 gate passes (CI-sized)", async () => {
  const storage = await openSqliteStorage(":memory:");
  const r = await runV4Phase1Gate(storage, join(import.meta.dirname, "../../../.."), {
    count: 600,
  });
  for (const c of r.criteria) expect(c.status, `${c.criterion}: ${c.evidence}`).not.toBe("failed");
}, 300_000);
