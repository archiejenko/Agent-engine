import { type AllocatorConfig, loadAllocatorConfig } from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import type { Storage } from "@ae/storage";

/**
 * v4 Phase 5 (PLAN.md §5): the allocators. All maths here, in code (rule 4). Inputs are the outcome
 * ledgers (touches, replies, sales) and the cost ledger only: synthetic rows, the holdout and dry-run
 * touches are excluded, and a run at time T reads only what was recorded before T (rule 11). Archie's
 * approve/edit/reject decisions never feed any of it (rule 12).
 *
 * Randomness is seeded: the same inputs and seed always give the same choice (guardrail 8).
 */

// ---- seeded randomness (deterministic; no Math.random anywhere in the allocators)

/** FNV-1a, 32 bits: a seed string → an integer. */
export function seedOf(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: a small, fast, seeded uniform generator on [0, 1). */
export function rngFrom(seed: string): () => number {
  let a = seedOf(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(rng: () => number): number {
  // Box–Muller; 1 − u keeps the log away from 0.
  const u = 1 - rng();
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** A Gamma(shape, 1) draw (Marsaglia–Tsang; shape < 1 boosted). */
export function gammaDraw(shape: number, rng: () => number): number {
  if (shape < 1) return gammaDraw(shape + 1, rng) * rng() ** (1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = normal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x ** 4) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

/** A Beta(a, b) draw. */
export function betaDraw(a: number, b: number, rng: () => number): number {
  const x = gammaDraw(a, rng);
  const y = gammaDraw(b, rng);
  return x / (x + y);
}

// ---- Beta density and distribution function (for exact shares on fixtures)

function lnGamma(z: number): number {
  // Lanczos (g = 7, n = 9).
  const g = 7;
  const p = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lnGamma(1 - z);
  const zz = z - 1;
  let x = p[0] as number;
  for (let i = 1; i < g + 2; i++) x += (p[i] as number) / (zz + i);
  const t = zz + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zz + 0.5) * Math.log(t) - t + Math.log(x);
}
const lnBeta = (a: number, b: number) => lnGamma(a) + lnGamma(b) - lnGamma(a + b);

function betaPdf(x: number, a: number, b: number): number {
  if (x <= 0 || x >= 1) return 0;
  return Math.exp((a - 1) * Math.log(x) + (b - 1) * Math.log(1 - x) - lnBeta(a, b));
}

/** The regularised incomplete beta function I_x(a, b) (continued fraction, Lentz). */
export function betaCdf(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (x > (a + 1) / (a + b + 2)) return 1 - betaCdf(1 - x, b, a);
  const front = Math.exp(a * Math.log(x) + b * Math.log(1 - x) - lnBeta(a, b)) / a;
  const tiny = 1e-300;
  let f = 1;
  let c = 1;
  let d = 0;
  for (let i = 0; i <= 400; i++) {
    const m = Math.floor(i / 2);
    let num: number;
    if (i === 0) num = 1;
    else if (i % 2 === 0) num = (m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m));
    else num = -((a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1));
    d = 1 + num * d;
    if (Math.abs(d) < tiny) d = tiny;
    d = 1 / d;
    c = 1 + num / c;
    if (Math.abs(c) < tiny) c = tiny;
    const cd = c * d;
    f *= cd;
    if (Math.abs(1 - cd) < 1e-12) break;
  }
  return front * (f - 1);
}

// ---- within-opportunity bandit (PLAN.md §5.3)

export interface ArmStat {
  /** `signal×region×offer×price`. */
  key: string;
  sends: number;
  /** Successes on the metric in use (positive replies, or paid businesses). */
  successes: number;
}

export interface BanditOptions {
  floor_share: number;
  floor_until_sends: number;
  prior: { alpha: number; beta: number };
}

export const banditOptions = (cfg: AllocatorConfig = loadAllocatorConfig()): BanditOptions => ({
  floor_share: cfg.bandit.floor_share,
  floor_until_sends: cfg.bandit.floor_until_sends,
  prior: { alpha: cfg.bandit.prior.alpha, beta: cfg.bandit.prior.beta },
});

const posterior = (s: ArmStat, o: BanditOptions) => ({
  a: o.prior.alpha + s.successes,
  b: o.prior.beta + Math.max(0, s.sends - s.successes),
});

/** The arms still under their floor (fewer sends than floor_until_sends), and the mass they share. */
function floorOf(stats: ArmStat[], o: BanditOptions) {
  const starved = stats.filter((s) => s.sends < o.floor_until_sends);
  return { starved, mass: Math.min(1, o.floor_share * starved.length) };
}

/**
 * P(each arm has the highest rate), exactly (numerical integration of pdf_i × Π cdf_j over [0, 1],
 * Simpson's rule). This is what Thompson sampling converges to; the fixtures check it by hand.
 */
export function probBest(stats: ArmStat[], o: BanditOptions, intervals = 4000): number[] {
  const post = stats.map((s) => posterior(s, o));
  const h = 1 / intervals;
  const out = post.map(() => 0);
  for (let k = 0; k <= intervals; k++) {
    const x = k * h;
    const w = k === 0 || k === intervals ? 1 : k % 2 === 1 ? 4 : 2;
    const cdfs = post.map((p) => betaCdf(x, p.a, p.b));
    post.forEach((p, i) => {
      let prod = betaPdf(x, p.a, p.b);
      if (prod === 0) return;
      cdfs.forEach((cv, j) => {
        if (j !== i) prod *= cv;
      });
      out[i] = (out[i] as number) + w * prod;
    });
  }
  const raw = out.map((v) => (v * h) / 3);
  const total = raw.reduce((a, v) => a + v, 0);
  return raw.map((v) => (total > 0 ? v / total : 1 / raw.length));
}

/**
 * The expected share of sends each arm gets: every arm under its floor gets an equal part of the floor
 * mass (floor_share each, at most all of it); the rest goes by P(best).
 */
export function armShares(stats: ArmStat[], o: BanditOptions): Record<string, number> {
  if (stats.length === 0) return {};
  const { starved, mass } = floorOf(stats, o);
  const best = probBest(stats, o);
  const out: Record<string, number> = {};
  stats.forEach((s, i) => {
    const floor = starved.includes(s) ? mass / starved.length : 0;
    out[s.key] = floor + (1 - mass) * (best[i] as number);
  });
  return out;
}

/**
 * Chooses one arm for one send. With probability (floor mass) an arm under its floor is picked
 * uniformly; otherwise one draw per arm from its Beta posterior and the highest wins (ties go to the
 * earlier arm). Seeded: the same stats and seed always pick the same arm.
 */
export function chooseArm(
  stats: ArmStat[],
  o: BanditOptions & { seed: string },
): { key: string; via: "floor" | "thompson" } {
  if (stats.length === 0) throw new Error("no arms to choose from");
  const rng = rngFrom(o.seed);
  const { starved, mass } = floorOf(stats, o);
  if (starved.length > 0 && rng() < mass) {
    const s = starved[Math.min(starved.length - 1, Math.floor(rng() * starved.length))] as ArmStat;
    return { key: s.key, via: "floor" };
  }
  let bestKey = (stats[0] as ArmStat).key;
  let bestDraw = -1;
  for (const s of stats) {
    const p = posterior(s, o);
    const d = betaDraw(p.a, p.b, rng);
    if (d > bestDraw) {
      bestDraw = d;
      bestKey = s.key;
    }
  }
  return { key: bestKey, via: "thompson" };
}

// ---- the opportunity's arms and their stats, from the ledgers

export interface Arm {
  key: string;
  signal: string;
  region: string;
  offer: string;
  price: string;
}

export const armKey = (a: Omit<Arm, "key">) => `${a.signal}×${a.region}×${a.offer}×${a.price}`;

export interface ArmFilter {
  /** Only offers that have wording. */
  offers?: string[];
  /** The company's own region: a region arm is the company's, never chosen for it. */
  region?: string;
}

/** Every arm the config allows: signal × region × offer × price (optionally narrowed). */
export function armsOf(c: OpportunityConfig, f: ArmFilter = {}): Arm[] {
  const out: Arm[] = [];
  for (const signal of c.arms.signal)
    for (const region of c.arms.region.filter((x) => !f.region || x === f.region))
      for (const offer of c.arms.offer.filter((x) => !f.offers || f.offers.includes(x)))
        for (const p of c.arms.price) {
          const a = { signal, region, offer, price: p.arm };
          out.push({ key: armKey(a), ...a });
        }
  return out;
}

/** A touch's arm key, from what was stored on it (arm_id is `signal×offer`). */
export function touchArmKey(t: {
  arm_id: string | null;
  region: string | null;
  price_arm: string | null;
}): string | null {
  const [signal, offer] = (t.arm_id ?? "").split("×");
  if (!signal || !offer || !t.price_arm) return null;
  return armKey({ signal, region: t.region ?? "", offer, price: t.price_arm });
}

export interface ArmStats {
  metric: "positive_reply" | "paid";
  arms: (ArmStat & Arm & { positives: number; paid: number })[];
}

/**
 * Sends and successes per arm, as of `asOf`. Counted: sent (or bounced) touches that are not holdout,
 * not synthetic and not dry-run, sent before asOf. Successes: positive replies received before asOf, or,
 * once any arm has one, businesses that paid through the touch's checkout link (net of refunds, live
 * payments only, before asOf).
 */
export async function armStats(
  storage: Storage,
  c: OpportunityConfig,
  o: { asOf: string } & ArmFilter,
): Promise<ArmStats> {
  const arms = armsOf(c, o);
  const touches = (await storage.touches.forOpportunity(c.opportunity_id)).filter(
    (t) =>
      (t.status === "sent" || t.status === "bounced") &&
      !t.holdout &&
      !t.synthetic &&
      !t.dry_run &&
      t.sent_at !== null &&
      t.sent_at < o.asOf,
  );
  const keyOf = new Map(touches.map((t) => [t.touch_id, touchArmKey(t)]));
  const positives = new Set(
    (await storage.replies.forTouches(touches.map((t) => t.touch_id)))
      .filter((r) => r.class === "positive" && !r.synthetic && r.received_at < o.asOf)
      .map((r) => r.touch_id),
  );
  // Only checkout-link sales charge the touch's own price arm, so only they (and the refunds and
  // cancellations that follow them) count; a claim from a letter's page is linked by the business
  // window and never moves an arm (known bias 20).
  const sales = (await storage.sales.forOpportunity(c.opportunity_id)).filter(
    (s) => s.touch_id && keyOf.has(s.touch_id) && !s.test_mode && !s.synthetic && s.at < o.asOf,
  );
  const viaLink = new Set(sales.filter((s) => s.method === "offer_link").map((s) => s.touch_id));
  const net = new Map<string, number>();
  for (const s of sales)
    if (
      viaLink.has(s.touch_id) &&
      (s.method === "offer_link" || s.method === "follows_sale") &&
      s.touch_id
    )
      net.set(s.touch_id, (net.get(s.touch_id) ?? 0) + s.amount_gbp);
  const paidTouches = new Set([...net].filter(([, v]) => v > 0.005).map(([k]) => k));
  const rows = arms.map((a) => {
    const mine = touches.filter((t) => keyOf.get(t.touch_id) === a.key);
    return {
      ...a,
      sends: mine.length,
      positives: mine.filter((t) => positives.has(t.touch_id)).length,
      paid: mine.filter((t) => paidTouches.has(t.touch_id)).length,
      successes: 0,
    };
  });
  const metric = rows.some((r) => r.paid > 0) ? "paid" : "positive_reply";
  for (const r of rows) r.successes = metric === "paid" ? r.paid : r.positives;
  return { metric, arms: rows };
}

/** The holdout's (and pre-Phase 5) assignment: a stable hash of the company, no learning. */
export function hashArm(c: OpportunityConfig, hashHex: string, f: ArmFilter = {}): Arm {
  const h = Number.parseInt(hashHex.slice(0, 8), 16);
  const signal = c.arms.signal[0] as string;
  const region = f.region ?? (c.arms.region[0] as string);
  const offer = (f.offers ?? c.arms.offer)[0] as string;
  const price = (c.arms.price[h % c.arms.price.length] as { arm: string }).arm;
  return { key: armKey({ signal, region, offer, price }), signal, region, offer, price };
}

/**
 * The arm for one touch. The holdout keeps hash assignment (it stays outside the bandit, for lift);
 * every other touch is chosen by the bandit, seeded by the touch id.
 */
export async function pickArm(
  storage: Storage,
  c: OpportunityConfig,
  o: {
    touch_id: string;
    holdout: boolean;
    asOf: string;
    hashHex: string;
    cfg?: AllocatorConfig;
  } & ArmFilter,
): Promise<{
  arm: Arm;
  policy: "holdout" | "bandit" | "hash";
  via: "hash" | "floor" | "thompson";
}> {
  if (o.holdout) return { arm: hashArm(c, o.hashHex, o), policy: "holdout", via: "hash" };
  const stats = await armStats(storage, c, o);
  if (stats.arms.length === 0)
    return { arm: hashArm(c, o.hashHex, o), policy: "hash", via: "hash" };
  const pick = chooseArm(stats.arms, { ...banditOptions(o.cfg), seed: o.touch_id });
  return {
    arm: stats.arms.find((a) => a.key === pick.key) as Arm,
    policy: "bandit",
    via: pick.via,
  };
}
