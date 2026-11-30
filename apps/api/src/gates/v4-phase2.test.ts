import { join } from "node:path";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { expect, it } from "vitest";
import { useFixedClock } from "../../../../tests/fixed-clock.ts";
import { runV4Phase2Gate } from "./v4-phase2.ts";

useFixedClock();

it("v4 Phase 2 gate passes (CI-sized)", async () => {
  const storage = await openSqliteStorage(":memory:");
  const r = await runV4Phase2Gate(storage, join(import.meta.dirname, "../../../.."));
  for (const c of r.criteria) expect(c.status, `${c.criterion}: ${c.evidence}`).not.toBe("failed");
}, 300_000);
