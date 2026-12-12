import { loadAllocatorConfig } from "@ae/config";
import { describe, expect, it } from "vitest";
import {
  allocatePortfolio,
  bucketsOf,
  type PortfolioInput,
  rankOpportunity,
} from "../portfolio.ts";

/**
 * v4 Phase 5 (3): ranking with the reuse bonus and the weekly portfolio allocator (PLAN.md §5.1–5.2).
 * Gate: the allocator reproduces hand-computed splits on fixed fixtures. Every figure below is worked
 * out by hand in the comments, in pence where it matters.
 */
const cfg = loadAllocatorConfig(); // exploit 70 / adjacent 20 / explore 10; floor £5; max 40%

const opp = (id: string, o: Partial<PortfolioInput> = {}): PortfolioInput => ({
  opportunity_id: id,
  version: 1,
  status: "running",
  stage: "smoke_test",
  problem_id: `p_${id}`,
  segment_id: `s_${id}`,
  parent_opportunity_id: null,
  sends: 0,
  paid: 0,
  revenue_gbp: 0,
  margin_gbp: 0,
  acquisition_gbp: 0,
  serve_gbp_per_month: null,
  first_year_value_gbp: 1038,
  planned_acq_per_send_gbp: 0.5,
  stage_remaining_gbp: 100,
  budget_total_gbp: 150,
  reuse_savings_gbp: 0,
  prior: { alpha: 1, beta: 99, assumed: true },
  assumed: [],
  ...o,
});

describe("ranking: expected margin per £ + reuse bonus", () => {
  it("hand-computed: 2 paid of 100 sends, £50 acquisition, £2/month serve, £37 reuse on a £150 budget", () => {
    // P(paid) = (1 + 2) / (1 + 99 + 100) = 0.015; acquisition per send = 50 / 100 = 0.5.
    // first-year value 1038 (150 + 12 × 74); a year's serve = 24.
    // margin per £ = (0.015 × (1038 − 24) − 0.5) / 0.5 = 29.42.
    // reuse = 37 / 150 = 0.2467 (under the 0.5 cap); score = 29.6667.
    const r = rankOpportunity(
      opp("a", {
        sends: 100,
        paid: 2,
        acquisition_gbp: 50,
        serve_gbp_per_month: 2,
        reuse_savings_gbp: 37,
      }),
      cfg,
    );
    expect(r).toEqual({
      opportunity_id: "a",
      p_paid: 0.015,
      acq_per_send_gbp: 0.5,
      expected_margin_per_gbp: 29.42,
      reuse_bonus: 0.2467,
      score: 29.6667,
    });
  });

  it("no sends yet: the prior and the planned acquisition cost (both assumed) are used", () => {
    // P(paid) = 1 / 100; (0.01 × 1038 − 0.5) / 0.5 = 19.76.
    expect(rankOpportunity(opp("b"), cfg).expected_margin_per_gbp).toBe(19.76);
  });

  it("the reuse bonus is capped at 0.5", () => {
    expect(rankOpportunity(opp("c", { reuse_savings_gbp: 500 }), cfg).reuse_bonus).toBe(0.5);
  });
});

describe("buckets", () => {
  it("exploit needs paid and margin; adjacent shares a problem or segment or was spawned from one", () => {
    const b = bucketsOf([
      opp("x", { paid: 1, margin_gbp: 10, problem_id: "p1", segment_id: "s1" }),
      opp("y", { problem_id: "p1" }),
      opp("y2", { segment_id: "s1" }),
      opp("y3", { parent_opportunity_id: "x" }),
      opp("z", { paid: 3, margin_gbp: -5 }), // paid but losing money: not exploit
      opp("w"),
    ]);
    expect(b).toEqual({
      x: "exploit",
      y: "adjacent",
      y2: "adjacent",
      y3: "adjacent",
      z: "explore",
      w: "explore",
    });
  });
});

describe("the weekly split (hand-computed fixtures)", () => {
  it("fixture A: floors, 70/20/10 buckets, stage caps and the 40% ceiling", () => {
    // Week £100.00 → ceiling £40.00. Running: X (exploit), Y (adjacent), Z and W (explore); V is paused.
    // Floors: X 500p, Y 500p, Z 500p, W 300p (only £3 left in its stage) = 1800p; rest 8200p.
    // Buckets: exploit 5740p, adjacent 1640p, explore 820p.
    // X: room to the ceiling 4000 − 500 = 3500p → £40.00; 2240p of exploit can't be placed.
    // Y: room 3000 − 500 = 2500p ≥ 1640p → £21.40.  Z: 820p → £13.20.  W: no room → £3.00.
    // Unallocated: 2240p = £22.40. Total: 40 + 21.40 + 13.20 + 3 + 22.40 = £100.00.
    const s = allocatePortfolio(
      [
        opp("X", { paid: 2, margin_gbp: 50, problem_id: "p1", stage_remaining_gbp: 60 }),
        opp("Y", { problem_id: "p1", stage_remaining_gbp: 30 }),
        opp("Z"),
        opp("W", { stage_remaining_gbp: 3 }),
        opp("V", { status: "paused" }),
      ],
      { total_gbp: 100, seed: "week-1", mode: "mean", cfg },
    );
    expect(Object.fromEntries(s.rows.map((r) => [r.opportunity_id, r.allocated_gbp]))).toEqual({
      X: 40,
      Y: 21.4,
      Z: 13.2,
      W: 3,
    });
    expect(Object.fromEntries(s.rows.map((r) => [r.opportunity_id, r.floor_gbp]))).toEqual({
      X: 5,
      Y: 5,
      Z: 5,
      W: 3,
    });
    expect(s.bucket_gbp).toEqual({ exploit: 57.4, adjacent: 16.4, explore: 8.2 });
    expect(s.unallocated_gbp).toBe(22.4);
    expect(s.rows.find((r) => r.opportunity_id === "V")).toBeUndefined();
    const sum = s.rows.reduce((a, r) => a + r.allocated_gbp * 100, 0) + s.unallocated_gbp * 100;
    expect(Math.round(sum)).toBe(10_000);
  });

  it("fixture B: empty buckets pass their share on; the order inside a bucket decides who is funded", () => {
    // Week £30.00, no ceiling (max_share 1). Two explore opportunities; E1 has a reuse bonus, so it
    // ranks first. Floors 500p + 500p; rest 2000p. Exploit (1400p) and adjacent (400p) are empty, so
    // explore gets 2000p. E1 (room 9500p) takes all 2000p → £25.00; E2 keeps its floor → £5.00.
    const flat = { ...cfg, portfolio: { ...cfg.portfolio, max_share: 1 } };
    const s = allocatePortfolio([opp("E2"), opp("E1", { reuse_savings_gbp: 30 })], {
      total_gbp: 30,
      seed: "week-2",
      mode: "mean",
      cfg: flat,
    });
    expect(Object.fromEntries(s.rows.map((r) => [r.opportunity_id, r.allocated_gbp]))).toEqual({
      E1: 25,
      E2: 5,
    });
    expect(s.bucket_gbp).toEqual({ exploit: 0, adjacent: 0, explore: 20 });
    expect(s.unallocated_gbp).toBe(0);
  });

  it("fixture C: floors bigger than the week are scaled down evenly", () => {
    // Week £10.00; three floors of 500p = 1500p > 1000p → each floor(500 × 1000 / 1500) = 333p.
    const s = allocatePortfolio([opp("a"), opp("b"), opp("c")], {
      total_gbp: 10,
      seed: "w",
      mode: "mean",
      cfg,
    });
    expect(s.rows.map((r) => r.floor_gbp)).toEqual([3.33, 3.33, 3.33]);
  });

  it("Thompson mode is reproducible from its seed and, with well-separated posteriors, funds the winner first", () => {
    const flat = { ...cfg, portfolio: { ...cfg.portfolio, max_share: 1 } };
    const inputs = [
      opp("good", { sends: 400, paid: 20, acquisition_gbp: 200 }),
      opp("poor", { sends: 400, paid: 0, acquisition_gbp: 200 }),
    ];
    const a = allocatePortfolio(inputs, { total_gbp: 30, seed: "s1", cfg: flat });
    expect(allocatePortfolio(inputs, { total_gbp: 30, seed: "s1", cfg: flat })).toEqual(a);
    for (let k = 0; k < 50; k++) {
      const s = allocatePortfolio(inputs, { total_gbp: 30, seed: `seed-${k}`, cfg: flat });
      expect(s.rows.find((r) => r.opportunity_id === "good")?.allocated_gbp).toBe(25);
    }
  });
});
