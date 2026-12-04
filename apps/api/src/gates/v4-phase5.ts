import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateCriterion } from "@ae/agent-runner";
import { loadAllocatorConfig } from "@ae/config";

/**
 * v4 Phase 5 gate (PLAN.md §8, brain/build-reports/v4-phase5.md): margin tracking, the allocators and
 * the autonomy ladder. Gate: allocators reproduce hand-computed splits on fixed fixtures; synthetic and
 * holdout exclusion tests; demotion fires on a synthetic breach within one tick. Evidence is the named
 * tests behind every check, run with vitest; a check passes only when ALL its tests ran and passed.
 */
const FILES = [
  "packages/opportunity/src/__tests__/pnl.test.ts",
  "packages/opportunity/src/__tests__/allocate.test.ts",
  "packages/opportunity/src/__tests__/portfolio.test.ts",
  "packages/infra/src/__tests__/allocation.test.ts",
  "packages/infra/src/__tests__/ladder.test.ts",
  "apps/api/src/phase5.test.ts",
  "apps/api/src/panels.test.ts",
  "packages/storage/src/__tests__/placement.test.ts",
  "tests/architecture.test.ts",
];

const CHECKS: { criterion: string; tests: string[] }[] = [
  {
    criterion:
      "1. Cost kinds on the ledger: every cost event gets acquisition / serve / build / overhead (config rules, first match wins), and every cost of an opportunity's touch carries its opportunity id",
    tests: [
      "classifies by mode, playbook and node, in that order, with overhead as the default",
      "a kind the writer set is kept; otherwise it's filled in; and it's stored on the ledger",
      "a task's opportunity comes from its touch, else its source ref (with or without @version)",
      "costs carry the opportunity and a kind; the arm comes from the bandit; the holdout keeps the hash",
      "0039_v4_phase5.sql",
    ],
  },
  {
    criterion:
      "2. P&L per opportunity (hand-computed): costs by kind and stage, revenue from linked sales, margin, margin per £, CAC, cost to serve; point-in-time; synthetic only when asked; the opportunity's money columns and the lifecycle's spend come from it; a P&L panel on Home",
    tests: [
      "splits costs by kind and stage, and works out margin, CAC and cost to serve (hand-computed)",
      "asOf is point-in-time: only what was recorded before it counts",
      "synthetic rows are added only when asked, and the result says so",
      "writes the opportunity's money columns from real money, and the lifecycle's spend is the ledger's",
      "budget, cap and control panels are never served from KV; the others are",
    ],
  },
  {
    criterion:
      "3. Within-opportunity bandit (price-arm learning, arm splitting) reproduces hand-computed splits: Thompson shares match the closed form; the 10% floor holds until 30 sends; seeded and reproducible",
    tests: [
      "fixture 1, no floor: 8/40 vs 2/40 → shares are P(best) = 0.97598 / 0.02402",
      "fixture 2, one arm under its floor: 0/10 vs 10/50 → A gets 10% + 90% × P(A best) = 0.18433",
      "fixture 3, no data: three arms split equally (each floor 10% + 70% ÷ 3)",
      "fixture 4, more than ten starved arms: the floor mass is capped at 100%, split evenly",
      "chooseArm is reproducible from its seed, and its choices converge on the exact shares",
      "real touches go to the bandit, reproducibly, and lean to the arm that wins",
    ],
  },
  {
    criterion:
      "4. Exclusions: holdout, synthetic, dry-run and future rows never feed the bandit or the allocator; the holdout keeps hash assignment outside the bandit; only checkout-link sales move a price arm; synthetic opportunities never get a real budget",
    tests: [
      "counts real sends and positive replies; holdout, synthetic, dry-run and future rows never count",
      "switches to paid once any arm has a paid outcome",
      "only checkout-link sales count as paid; a sale linked by the business window never moves an arm",
      "the holdout keeps the stable hash of the company, whatever the data says",
      "synthetic wins never move a real touch's choice (rule 10)",
      "synthetic and non-running opportunities never get a real budget (rule 10)",
    ],
  },
  {
    criterion:
      "5. Portfolio allocator reproduces hand-computed splits: floors, 70/20/10 buckets, empty buckets pass on, stage caps, the 40% ceiling, floors scaled down; ranking = margin per £ + capped reuse bonus",
    tests: [
      "hand-computed: 2 paid of 100 sends, £50 acquisition, £2/month serve, £37 reuse on a £150 budget",
      "no sends yet: the prior and the planned acquisition cost (both assumed) are used",
      "the reuse bonus is capped at 0.5",
      "exploit needs paid and margin; adjacent shares a problem or segment or was spawned from one",
      "fixture A: floors, 70/20/10 buckets, stage caps and the 40% ceiling",
      "fixture B: empty buckets pass their share on; the order inside a bucket decides who is funded",
      "fixture C: floors bigger than the week are scaled down evenly",
      "Thompson mode is reproducible from its seed and, with well-separated posteriors, funds the winner first",
    ],
  },
  {
    criterion:
      "6. Advisory until real data: one weekly budget card (safe default: last week's split, rule 19); a default sets nothing; the week's total is capped by the pool's runway and the global cap; applied directly only after 3 opportunities each have a real sale",
    tests: [
      "advisory: one card a week, safe default 'keep last week's split', nothing set until Archie applies",
      "a card that defaults keeps last week's split and is recorded as defaulted (rule 19)",
      "the week's total is capped by the agent pool (runway) and seven days of the global cap",
      "applied directly (no card) once three real opportunities each have a real sale",
    ],
  },
  {
    criterion:
      "7. Autonomy ladder per node: demotion fires on a synthetic breach within one tick; research nodes stay at R0; D1 → S2 automatic; V3 only with Archie's recorded approval; never past the ceiling; real nodes never move on simulated rows",
    tests: [
      "GATE: a synthetic breach demotes the node within one tick, with an alert and its evidence",
      "demotion is immediate on any breach: bounce ≥3%, complaints ≥0.08%, verifier <90% of the last 20, a compliance block",
      "research nodes stay at R0; a research node above R0 goes straight back",
      "D1 → S2 is automatic at 30 drafts, ≥95% verifier, ≥90% approve-without-edit, no blocks",
      "never past the ceiling: at a 'draft' ceiling D1 stays; above it, straight down",
      "S2 → V3 is never a move by itself: after 30 days meeting the rules it asks Archie",
      "V3 only with Archie's recorded approval: a card, never a move; a default changes nothing",
      "a real node is never moved by simulated rows (rule 10)",
      "gives every graph node a rung: send starts at D1, research nodes at R0",
    ],
  },
  {
    criterion: "Safety layer: every safety path has an owner (CODEOWNERS)",
    tests: ["every safety path has an owner"],
  },
];

export async function runV4Phase5Gate(root: string): Promise<{ criteria: GateCriterion[] }> {
  const criteria: GateCriterion[] = [];
  const a = loadAllocatorConfig();
  criteria.push({
    criterion: "Config: allocator.json (cost kinds, bandit, ranking, portfolio, autonomy ladder)",
    status:
      a.bandit.floor_share === 0.1 &&
      a.bandit.floor_until_sends === 30 &&
      a.portfolio.bucket_shares.exploit === 0.7 &&
      a.portfolio.max_share === 0.4 &&
      a.ranking.reuse_bonus_cap === 0.5 &&
      a.portfolio.applied_after_paid_opportunities === 3
        ? "passed"
        : "failed",
    evidence: `${a.cost_kinds.rules.length} cost-kind rules (default ${a.cost_kinds.default}); bandit floor ${a.bandit.floor_share * 100}% until ${a.bandit.floor_until_sends} sends, prior Beta(${a.bandit.prior.alpha}, ${a.bandit.prior.beta}); buckets ${a.portfolio.bucket_shares.exploit}/${a.portfolio.bucket_shares.adjacent}/${a.portfolio.bucket_shares.explore}, max ${a.portfolio.max_share * 100}% each, floor £${a.portfolio.stage_floor_gbp}, weekly total £${a.portfolio.weekly_total_gbp} (assumed), applied after ${a.portfolio.applied_after_paid_opportunities} paid opportunities; reuse bonus cap ${a.ranking.reuse_bonus_cap}; ladder climbs ${a.autonomy.climbing_nodes.join(", ")} from ${a.autonomy.start_rung}`,
  });

  const out = join(mkdtempSync(join(tmpdir(), "ae-gate-v4p5-")), "results.json");
  try {
    execFileSync(
      "pnpm",
      ["exec", "vitest", "run", ...FILES, "--reporter=json", `--outputFile=${out}`],
      { cwd: root, stdio: "pipe" },
    );
  } catch {
    // Failures are reported per check below.
  }
  const json = JSON.parse(readFileSync(out, "utf8")) as {
    testResults: { assertionResults: { fullName: string; status: string }[] }[];
  };
  const results = json.testResults.flatMap((f) => f.assertionResults);
  for (const c of CHECKS) {
    let ok = true;
    const lines: string[] = [];
    for (const t of c.tests) {
      const hits = results.filter((x) => x.fullName.includes(t));
      const passed = hits.filter((h) => h.status === "passed").length;
      if (hits.length === 0 || passed !== hits.length) ok = false;
      lines.push(`"${t}": ${passed}/${hits.length} passed`);
    }
    criteria.push({
      criterion: c.criterion,
      status: ok ? "passed" : "failed",
      evidence: lines.join("; "),
    });
  }
  return { criteria };
}
