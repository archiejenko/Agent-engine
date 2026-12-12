import {
  loadGraphPolicy,
  loadInfraConfig,
  loadMarketPacksConfig,
  loadModelsConfig,
  rawOpportunity1,
} from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import { exportNodeLibrary, fixtureLibrary } from "@ae/graph";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type ArmStat,
  armShares,
  armStats,
  armsOf,
  banditOptions,
  betaCdf,
  chooseArm,
  hashArm,
  pickArm,
  probBest,
  rngFrom,
} from "../allocate.ts";
import { compileOpportunity } from "../compile-config.ts";
import { proposeOpportunity } from "../register.ts";
import { recordSale } from "../sales-link.ts";

/**
 * v4 Phase 5 (3): the within-opportunity bandit (PLAN.md §5.3). The gate: it reproduces hand-computed
 * splits on fixed fixtures, and synthetic, holdout and dry-run touches never feed it.
 *
 * Reference values were computed independently with Evan Miller's closed form for P(B beats A) with
 * Beta posteriors (integer parameters), prior Beta(1, 1):
 *   P(B > A) = Σ_{i=0}^{αB−1} B(αA+i, βA+βB) / ((βB+i) · B(1+i, βB) · B(αA, βA)).
 */
const o = banditOptions(); // floor 10% until 30 sends, prior Beta(1, 1)
const stat = (key: string, sends: number, successes: number): ArmStat => ({
  key,
  sends,
  successes,
});

describe("the maths (pure, seeded)", () => {
  it("config: 10% floor until 30 sends, uniform prior labelled assumed", () => {
    expect(o).toEqual({ floor_share: 0.1, floor_until_sends: 30, prior: { alpha: 1, beta: 1 } });
  });

  it("the Beta distribution function matches known values", () => {
    expect(betaCdf(0.5, 1, 1)).toBeCloseTo(0.5, 12);
    expect(betaCdf(0.3, 2, 1)).toBeCloseTo(0.09, 12); // x²
    expect(betaCdf(0.3, 1, 3)).toBeCloseTo(1 - 0.7 ** 3, 12);
    expect(betaCdf(0.2, 9, 33)).toBeCloseTo(1 - betaCdf(0.8, 33, 9), 12);
  });

  it("fixture 1, no floor: 8/40 vs 2/40 → shares are P(best) = 0.97598 / 0.02402", () => {
    const s = armShares([stat("A", 40, 8), stat("B", 40, 2)], o);
    expect(s.A).toBeCloseTo(0.9759753771458289, 6);
    expect(s.B).toBeCloseTo(0.024024622854171063, 6);
  });

  it("fixture 2, one arm under its floor: 0/10 vs 10/50 → A gets 10% + 90% × P(A best) = 0.18433", () => {
    const s = armShares([stat("A", 10, 0), stat("B", 50, 10)], o);
    expect(s.A).toBeCloseTo(0.18433176007699026, 6);
    expect(s.B).toBeCloseTo(0.8156682399230097, 6);
    expect(s.A).toBeGreaterThanOrEqual(0.1); // the floor holds
  });

  it("fixture 3, no data: three arms split equally (each floor 10% + 70% ÷ 3)", () => {
    const s = armShares([stat("A", 0, 0), stat("B", 0, 0), stat("C", 0, 0)], o);
    for (const k of ["A", "B", "C"]) expect(s[k]).toBeCloseTo(1 / 3, 6);
  });

  it("fixture 4, more than ten starved arms: the floor mass is capped at 100%, split evenly", () => {
    const arms = Array.from({ length: 12 }, (_, i) =>
      stat(`A${i}`, i === 0 ? 29 : 0, i === 0 ? 29 : 0),
    );
    const s = armShares(arms, o);
    for (const a of arms) expect(s[a.key]).toBeCloseTo(1 / 12, 9);
  });

  it("an arm past its floor can fall to near zero; one under it never drops below 10%", () => {
    const s = armShares([stat("A", 200, 0), stat("B", 200, 40), stat("C", 5, 0)], o);
    expect(s.A).toBeLessThan(0.001);
    expect(s.C).toBeGreaterThanOrEqual(0.1);
  });

  it("probabilities of being best sum to 1", () => {
    const p = probBest([stat("A", 30, 3), stat("B", 60, 9), stat("C", 15, 1)], o);
    expect(p.reduce((a, x) => a + x, 0)).toBeCloseTo(1, 9);
  });

  it("chooseArm is reproducible from its seed, and its choices converge on the exact shares", () => {
    const fixture = [stat("A", 10, 0), stat("B", 50, 10)];
    const first = chooseArm(fixture, { ...o, seed: "touch-1" });
    expect(chooseArm(fixture, { ...o, seed: "touch-1" })).toEqual(first);
    const n = 20_000;
    let a = 0;
    for (let i = 0; i < n; i++) if (chooseArm(fixture, { ...o, seed: `t${i}` }).key === "A") a++;
    expect(Math.abs(a / n - 0.18433176007699026)).toBeLessThan(0.01);
  });

  it("the seeded generator is uniform and deterministic", () => {
    const r = rngFrom("x");
    const xs = Array.from({ length: 10_000 }, r);
    expect(rngFrom("x")()).toBe(xs[0]);
    const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
    expect(Math.abs(mean - 0.5)).toBeLessThan(0.01);
  });
});

// ---- the ledger side

const NOW = new Date("2027-03-01T12:00:00Z");
const DAY = 86_400_000;
const ago = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();
let storage: Storage;
let c: OpportunityConfig;

beforeEach(async () => {
  const policy = loadGraphPolicy();
  const live = await exportNodeLibrary({
    tools: [],
    models: loadModelsConfig(),
    playbooks: [],
    policy,
  });
  const raw = structuredClone(rawOpportunity1()) as Record<string, unknown> & {
    arms: { price: unknown[] };
  };
  raw.arms.price = [
    { arm: "P1", monthly_gbp: 49, assumed: false },
    { arm: "P2", monthly_gbp: 99, assumed: false },
  ];
  const r = await compileOpportunity(raw, {
    library: { ...fixtureLibrary(policy), nodes: live.nodes },
    policy,
    infra: loadInfraConfig(),
    packs: loadMarketPacksConfig(),
    purpose: "dry_run",
  });
  c = r.config as OpportunityConfig;
  storage = await openSqliteStorage(":memory:");
  await proposeOpportunity(storage, r, { synthetic: false });
});

let k = 0;
async function touch(
  price: "P1" | "P2",
  o2: {
    positive?: boolean;
    holdout?: boolean;
    synthetic?: boolean;
    dry_run?: boolean;
    sentDaysAgo?: number;
    paid?: boolean;
    /** Paid without a checkout link (a letter's claim page): linked by the business window. */
    paidWithoutLink?: boolean;
  } = {},
) {
  const id = `ct_${++k}`;
  await storage.touches.add({
    touch_id: id,
    opportunity_id: c.opportunity_id,
    version: c.version,
    node_run_id: null,
    business_id: `gb-ch:${String(k).padStart(8, "0")}`,
    contact_id: null,
    channel_id: "cold_email",
    inbox_id: null,
    market: "UK",
    region: "ENG",
    arm_id: "website_age_years×claim_this_site",
    price_arm: price,
    holdout: o2.holdout ?? false,
    basis: "corporate_b2b",
    compliance_pack: "uk@1",
    status: "queued",
    effect_key: null,
    dry_run: o2.dry_run ?? false,
    synthetic: o2.synthetic ?? false,
  });
  await storage.touches.setStatus(id, "sent", { sent_at: ago(o2.sentDaysAgo ?? 5) });
  if (o2.positive)
    await storage.replies.add({
      reply_id: `r_${id}`,
      touch_id: id,
      mail_message_id: null,
      class: "positive",
      class_method: "rule",
      routed_to: null,
      synthetic: o2.synthetic ?? false,
      received_at: ago((o2.sentDaysAgo ?? 5) - 1),
    });
  if (o2.paid)
    await recordSale(storage, {
      rail: "stripe",
      reference: `s_${id}`,
      event: "paid",
      amount_gbp: 150,
      entity_id: String(k).padStart(8, "0"),
      touch_id: id,
      test_mode: false,
      synthetic: false,
      at: ago(1),
    });
  if (o2.paidWithoutLink)
    await recordSale(storage, {
      rail: "stripe",
      reference: `w_${id}`,
      event: "paid",
      amount_gbp: 150,
      entity_id: String(k).padStart(8, "0"),
      test_mode: false,
      synthetic: false,
      at: ago(1),
    });
  return id;
}

const P = (p: string) => `website_age_years×ENG×claim_this_site×${p}`;

describe("arm stats from the ledgers (exclusions)", () => {
  it("arms are signal × region × offer × price from the config", () => {
    expect(armsOf(c).map((a) => a.key)).toEqual([P("P1"), P("P2")]);
  });

  it("counts real sends and positive replies; holdout, synthetic, dry-run and future rows never count", async () => {
    await touch("P1", { positive: true });
    await touch("P1");
    await touch("P2", { positive: true });
    // Never counted:
    await touch("P1", { positive: true, holdout: true });
    await touch("P1", { positive: true, synthetic: true });
    await touch("P1", { positive: true, dry_run: true });
    await touch("P2", { positive: true, sentDaysAgo: -2 }); // after asOf (rule 11)
    const s = await armStats(storage, c, { asOf: NOW.toISOString() });
    expect(s.metric).toBe("positive_reply");
    expect(s.arms.map((a) => [a.key, a.sends, a.successes])).toEqual([
      [P("P1"), 2, 1],
      [P("P2"), 1, 1],
    ]);
  });

  it("switches to paid once any arm has a paid outcome", async () => {
    await touch("P1", { positive: true });
    await touch("P2", { positive: true, paid: true });
    await touch("P2");
    const s = await armStats(storage, c, { asOf: NOW.toISOString() });
    expect(s.metric).toBe("paid");
    expect(s.arms.map((a) => [a.key, a.sends, a.successes])).toEqual([
      [P("P1"), 1, 0],
      [P("P2"), 2, 1],
    ]);
  });

  it("only checkout-link sales count as paid; a sale linked by the business window never moves an arm", async () => {
    await touch("P1", { positive: true, paidWithoutLink: true });
    await touch("P2", { positive: true });
    const s = await armStats(storage, c, { asOf: NOW.toISOString() });
    expect(s.metric).toBe("positive_reply");
    expect(s.arms.map((a) => [a.key, a.sends, a.paid])).toEqual([
      [P("P1"), 1, 0],
      [P("P2"), 1, 0],
    ]);
  });
});

describe("pickArm: the bandit for real touches, the hash for the holdout", () => {
  it("the holdout keeps the stable hash of the company, whatever the data says", async () => {
    for (let i = 0; i < 40; i++) await touch("P2", { positive: true });
    const hex = "0000000100000000";
    const h = await pickArm(storage, c, {
      touch_id: "ct_h",
      holdout: true,
      asOf: NOW.toISOString(),
      hashHex: hex,
    });
    expect(h).toMatchObject({ policy: "holdout", via: "hash" });
    expect(h.arm).toEqual(hashArm(c, hex));
    expect(h.arm.price).toBe("P2"); // 1 % 2
  });

  it("real touches go to the bandit, reproducibly, and lean to the arm that wins", async () => {
    for (let i = 0; i < 40; i++) await touch("P1", { positive: i < 1 });
    for (let i = 0; i < 40; i++) await touch("P2", { positive: i < 12 });
    let p2 = 0;
    for (let i = 0; i < 200; i++) {
      const r = await pickArm(storage, c, {
        touch_id: `new_${i}`,
        holdout: false,
        asOf: NOW.toISOString(),
        hashHex: "00000000",
      });
      expect(r.policy).toBe("bandit");
      if (r.arm.price === "P2") p2++;
    }
    expect(p2).toBeGreaterThan(190);
    const again = await pickArm(storage, c, {
      touch_id: "new_7",
      holdout: false,
      asOf: NOW.toISOString(),
      hashHex: "00000000",
    });
    const first = await pickArm(storage, c, {
      touch_id: "new_7",
      holdout: false,
      asOf: NOW.toISOString(),
      hashHex: "00000000",
    });
    expect(again).toEqual(first);
  });

  it("synthetic wins never move a real touch's choice (rule 10)", async () => {
    for (let i = 0; i < 60; i++) await touch("P2", { positive: true, synthetic: true });
    const before = await armStats(storage, c, { asOf: NOW.toISOString() });
    expect(before.arms.every((a) => a.sends === 0)).toBe(true);
    const shares = armShares(before.arms, banditOptions());
    expect(shares[P("P1")]).toBeCloseTo(0.5, 9);
  });
});
