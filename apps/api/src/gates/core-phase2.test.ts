import { join } from "node:path";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { expect, it } from "vitest";
import { runCorePhase2Gate } from "./core-phase2.ts";

it("core build Phase 2 gate passes", async () => {
  const storage = await openSqliteStorage(":memory:");
  const r = await runCorePhase2Gate(storage, join(import.meta.dirname, "../../../.."));
  for (const c of r.criteria)
    expect(c.status, `${c.criterion}: ${c.evidence}`).toBe("passed (synthetic)");
}, 180_000);
