import { join } from "node:path";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { expect, it } from "vitest";
import { runCorePhase3Gate } from "./core-phase3.ts";

it("core build Phase 3 gate passes", async () => {
  const storage = await openSqliteStorage(":memory:");
  const r = await runCorePhase3Gate(storage, join(import.meta.dirname, "../../../.."));
  for (const c of r.criteria)
    expect(c.status, `${c.criterion}: ${c.evidence}`).toBe("passed (synthetic)");
}, 180_000);
