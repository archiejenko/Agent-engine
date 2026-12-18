import { join } from "node:path";
import type { Problem } from "@ae/contracts";
import { SEED_PROBLEM_SOURCE } from "@ae/infra";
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

const ROOT = join(import.meta.dirname, "../../../..");
const problem = (o: Partial<Problem> & Pick<Problem, "problem_id" | "source">): Problem => ({
  industry_code: "professional_services",
  function: "marketing",
  problem_slug: o.problem_id.replace(/^prb_/, ""),
  statement: "test problem",
  evidence_fact_ids: [],
  evidence_strength: 0,
  status: "sensed",
  markets_seen: ["UK"],
  seed_hypothesis_ids: [],
  synthetic: false,
  ...o,
});
const criterion5 = async (storage: Awaited<ReturnType<typeof openSqliteStorage>>) => {
  const r = await runV4Phase1Gate(storage, ROOT, { existing: { leadsBefore: 0 } });
  const c = r.criteria.find((x) => x.criterion.startsWith("The problem map is seeded"));
  if (!c) throw new Error("criterion 5 missing");
  return c;
};

// 2026-12-18: production gained a problem from the signed opportunity config, and the pre-deploy
// rehearsal refused every deploy. Criterion 5 checks seed problems only, both the count and rule 23.
it("criterion 5 ignores an opportunity_config problem with evidence and a non-sensed status", async () => {
  const storage = await openSqliteStorage(":memory:");
  await storage.portfolio.problems.putMany([
    problem({
      problem_id: "prb_no_modern_website",
      source: "opportunity_config",
      evidence_fact_ids: ["fact_1"],
      evidence_strength: 0.6,
      status: "evidenced",
    }),
  ]);
  const c = await criterion5(storage);
  expect(c.status, c.evidence).not.toBe("failed");
  expect(c.evidence).toMatch(/opportunity configs included \(not checked here\): 1\./);
});

it("criterion 5 still fails a seed problem with evidence (rule 23)", async () => {
  const storage = await openSqliteStorage(":memory:");
  await storage.portfolio.problems.putMany([
    problem({
      problem_id: "prb_seed_with_evidence",
      source: SEED_PROBLEM_SOURCE,
      evidence_strength: 0.4,
      status: "evidenced",
    }),
  ]);
  const c = await criterion5(storage);
  expect(c.status).toBe("failed");
  expect(c.evidence).toMatch(/Seed problems with any evidence or a status other than sensed: 1\./);
});
