import { join } from "node:path";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { expect, it } from "vitest";
import { runAllNodeEvals } from "../evals.ts";

/** CI runs every node eval set (v4 Phase 3): a regression in the code around any model fails the build. */
it("every node eval set passes in the sandbox setup, within 1.5x of its expected cost", async () => {
  const results = await runAllNodeEvals(join(import.meta.dirname, "../../../.."), () =>
    openSqliteStorage(":memory:"),
  );
  expect(results).toHaveLength(19);
  for (const r of results) expect(r.passed, `${r.node}: ${r.failures.join(" | ")}`).toBe(true);
}, 300_000);
