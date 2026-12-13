import {
  loadGraphPolicy,
  loadInfraConfig,
  loadMarketPacksConfig,
  loadModelsConfig,
  loadSalesLinkConfig,
  rawOpportunity1,
} from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import { exportNodeLibrary, fixtureLibrary } from "@ae/graph";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { compileOpportunity } from "../compile-config.ts";
import { collectMetrics, lifecycleTick, startLifecycle } from "../lifecycle.ts";
import { proposeOpportunity } from "../register.ts";
import {
  attributeSale,
  createOfferLink,
  linkedMoney,
  recordPayment,
  recordSale,
  type SaleInput,
  salesLinkage,
} from "../sales-link.ts";

/**
 * Sales linked to opportunities (Archie's precondition for distribute): every payment is attributed in
 * code to an opportunity, version and touch, or kept as unlinked; the lifecycle's money comes only from
 * linked sales; and an opportunity counts as linked only after a test payment came through its checkout.
 */
const NOW = new Date("2027-02-01T12:00:00Z");
const DAY = 86_400_000;
const ago = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();
let storage: Storage;
let c: OpportunityConfig;

async function compiled(prices: boolean) {
  const policy = loadGraphPolicy();
  const live = await exportNodeLibrary({
    tools: [],
    models: loadModelsConfig(),
    playbooks: [],
    policy,
  });
  // biome-ignore lint/suspicious/noExplicitAny: a test edits the raw config.
  const raw = structuredClone(rawOpportunity1()) as Record<string, any>;
  if (prices) {
    raw.arms.price = [
      { arm: "P1", monthly_gbp: 49, assumed: false },
      { arm: "P2", monthly_gbp: 99, assumed: false },
    ];
    raw.route.offer.setup_gbp = 150;
  }
  return compileOpportunity(raw, {
    library: { ...fixtureLibrary(policy), nodes: live.nodes },
    policy,
    infra: loadInfraConfig(),
    packs: loadMarketPacksConfig(),
    purpose: "dry_run",
  });
}

async function touch(
  id: string,
  entity: string,
  o: {
    sentDaysAgo?: number | null;
    dry_run?: boolean;
    synthetic?: boolean;
    holdout?: boolean;
    arm?: string;
  } = {},
) {
  await storage.touches.add({
    touch_id: id,
    opportunity_id: c.opportunity_id,
    version: c.version,
    node_run_id: null,
    business_id: `gb-ch:${entity}`,
    contact_id: null,
    channel_id: "cold_email",
    inbox_id: null,
    market: "UK",
    region: "ENG",
    arm_id: null,
    price_arm: o.arm ?? "P1",
    holdout: o.holdout ?? false,
    basis: "corporate_b2b",
    compliance_pack: "uk@1",
    status: "queued",
    effect_key: null,
    dry_run: o.dry_run ?? false,
    synthetic: o.synthetic ?? false,
  });
  if (o.sentDaysAgo !== null)
    await storage.touches.setStatus(id, "sent", { sent_at: ago(o.sentDaysAgo ?? 5) });
}

const sale = (o: Partial<SaleInput> & { reference: string }): SaleInput => ({
  rail: "stripe",
  event: "paid",
  amount_gbp: 199,
  entity_id: "11111111",
  test_mode: false,
  synthetic: false,
  at: NOW.toISOString(),
  ...o,
});

beforeEach(async () => {
  const r = await compiled(true);
  c = r.config as OpportunityConfig;
  storage = await openSqliteStorage(":memory:");
  await proposeOpportunity(storage, r, { synthetic: false });
});

describe("attribution (deterministic, no model)", () => {
  it("offer link first, then the paying task's touch, then the business's latest touch in the window", async () => {
    await touch("ct_old", "11111111", { sentDaysAgo: 30 });
    await touch("ct_new", "11111111", { sentDaysAgo: 3 });
    await touch("ct_other", "22222222", { sentDaysAgo: 1 });
    // 1. The checkout carried a touch.
    expect(
      await attributeSale(storage, sale({ reference: "a", touch_id: "ct_other" })),
    ).toMatchObject({
      method: "offer_link",
      touch_id: "ct_other",
      opportunity_id: c.opportunity_id,
      version: 1,
    });
    // 2. The paying task is a touch.
    await storage.tasks.insertIdempotent({
      ticket_id: await ticketFor(storage),
      task_id: "00000000-0000-4000-8000-000000000001",
      idempotency_key: "touch:ct_old",
      playbook: "opportunity",
      playbook_version: 1,
      revenue_path: "sme_outreach",
      source_ref: "opportunity:x",
      lane: "open",
      autonomy: "L0",
      status: "done",
      budget_gbp: 1,
      revenue_gbp: 0,
      cost_gbp: 0,
      priority: "outreach",
      state: { opportunity_touch: { touch_id: "ct_old" } },
    });
    expect(
      await attributeSale(
        storage,
        sale({ reference: "b", source_task_id: "00000000-0000-4000-8000-000000000001" }),
      ),
    ).toMatchObject({ method: "touch_task", touch_id: "ct_old" });
    // 3. Neither: the business's most recent sent touch.
    expect(await attributeSale(storage, sale({ reference: "c" }))).toMatchObject({
      method: "business_window",
      touch_id: "ct_new",
      price_arm: "P1",
    });
  });

  it("the window is enforced; a live payment never links to a dry-run or synthetic touch", async () => {
    const w = loadSalesLinkConfig().attribution_window_days;
    await touch("ct_too_old", "11111111", { sentDaysAgo: w + 1 });
    await touch("ct_dry", "33333333", { sentDaysAgo: 2, dry_run: true });
    await touch("ct_syn", "44444444", { sentDaysAgo: 2, synthetic: true });
    await touch("ct_unsent", "55555555", { sentDaysAgo: null });
    for (const entity of ["11111111", "33333333", "44444444", "55555555", "99999999"])
      expect(
        (await attributeSale(storage, sale({ reference: entity, entity_id: entity }))).method,
      ).toBe("unlinked");
    // A Stripe test-mode payment may link to a dry-run touch (that's how the wire test runs).
    expect(
      await attributeSale(
        storage,
        sale({ reference: "t", entity_id: "33333333", test_mode: true }),
      ),
    ).toMatchObject({ method: "business_window", touch_id: "ct_dry" });
  });

  it("refunds and cancellations follow the payment they undo; x402 links only through a listed endpoint", async () => {
    await touch("ct_1", "11111111");
    await recordSale(storage, sale({ reference: "cs_1" }));
    const refund = await recordSale(
      storage,
      sale({
        reference: "ch_1",
        event: "refunded",
        amount_gbp: 49,
        entity_id: null,
        follows: { rail: "stripe", reference: "cs_1" },
      }),
    );
    expect(refund.sale).toMatchObject({
      method: "follows_sale",
      touch_id: "ct_1",
      amount_gbp: -49,
    });
    const x = await recordSale(
      storage,
      sale({ rail: "x402", reference: "0xabc", entity_id: null, endpoint: "/x402/check" }),
    );
    expect(x.sale.method).toBe("unlinked");
    const mapped = {
      ...loadSalesLinkConfig(),
      x402_endpoints: { "/x402/check": { opportunity_id: c.opportunity_id, version: 1 } },
    };
    expect(
      await attributeSale(
        storage,
        sale({ rail: "x402", reference: "0xdef", entity_id: null, endpoint: "/x402/check" }),
        mapped,
      ),
    ).toMatchObject({ method: "endpoint", opportunity_id: c.opportunity_id, touch_id: null });
  });

  it("recordPayment writes the payment and its sale once; a replay changes nothing; unlinked raises an alert", async () => {
    const p = {
      rail: "stripe" as const,
      reference: "cs_live_9",
      payer: "a@b.example",
      amount_gbp: 199,
      currency_amount: "199.00 GBP",
      dry_run: false,
      task_id: null,
    };
    expect(
      await recordPayment(storage, p, {
        entity_id: "77777777",
        synthetic: false,
        at: NOW.toISOString(),
      }),
    ).toBe(true);
    expect(
      await recordPayment(storage, p, {
        entity_id: "77777777",
        synthetic: false,
        at: NOW.toISOString(),
      }),
    ).toBe(false);
    const rows = await storage.sales.unlinked();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reference: "cs_live_9", business_id: "gb-ch:77777777" });
    const alerts = await storage.alerts.list({ limit: 10 });
    expect(alerts.filter((a) => a.kind === "sales")).toHaveLength(1);
  });
});

describe("the lifecycle's money comes only from linked sales", () => {
  it("test-mode, synthetic and holdout sales don't count; refunds net off; paid counts businesses", async () => {
    await touch("ct_a", "11111111");
    await touch("ct_b", "22222222");
    await touch("ct_h", "33333333", { holdout: true });
    await recordSale(storage, sale({ reference: "a1", touch_id: "ct_a", amount_gbp: 199 }));
    await recordSale(storage, sale({ reference: "a2", touch_id: "ct_a", amount_gbp: 49 }));
    await recordSale(
      storage,
      sale({ reference: "b1", touch_id: "ct_b", entity_id: "22222222", amount_gbp: 199 }),
    );
    await recordSale(
      storage,
      sale({
        reference: "b1r",
        event: "refunded",
        amount_gbp: 199,
        // The refund event names another business: it still nets off against b1's.
        entity_id: "11111111",
        follows: { rail: "stripe", reference: "b1" },
      }),
    );
    await recordSale(
      storage,
      sale({ reference: "h1", touch_id: "ct_h", entity_id: "33333333", amount_gbp: 199 }),
    );
    await recordSale(storage, sale({ reference: "t1", touch_id: "ct_a", test_mode: true }));
    await startLifecycle(storage, c, NOW);
    const { metrics } = await collectMetrics(storage, {
      opportunity_id: c.opportunity_id,
      version: 1,
      stage: "smoke_test",
      cap_gbp: 25,
      now: NOW,
    });
    // ct_a paid 248; ct_b paid then was refunded in full; holdout and test mode are out.
    expect(metrics.paid).toBe(1);
    expect(metrics.revenue_gbp).toBe(248);
    const counted = await linkedMoney(storage, {
      opportunity_id: c.opportunity_id,
      countedTouchIds: new Set(["ct_a", "ct_b", "ct_h"]),
    });
    expect(counted).toEqual({ paid: 2, revenue_gbp: 447 });
  });
});

describe("linked = a sales path for the route AND a test payment through it (the wire test)", () => {
  it("no wire test: not linked; a synthetic or business-window test payment doesn't count; an offer-link one does", async () => {
    expect(await salesLinkage(storage, c.opportunity_id, 1)).toMatchObject({
      linked: false,
      why: expect.stringContaining("wire test"),
    });
    await touch("ct_w", "11111111", { dry_run: true });
    await recordSale(storage, sale({ reference: "cs_test_bw", test_mode: true }));
    await recordSale(
      storage,
      sale({ reference: "cs_test_syn", test_mode: true, touch_id: "ct_w", synthetic: true }),
    );
    expect((await salesLinkage(storage, c.opportunity_id, 1)).linked).toBe(false);
    await recordSale(storage, sale({ reference: "cs_test_ok", test_mode: true, touch_id: "ct_w" }));
    expect(await salesLinkage(storage, c.opportunity_id, 1)).toMatchObject({ linked: true });
    // Another version of the opportunity needs its own wire test.
    expect((await salesLinkage(storage, c.opportunity_id, 2)).linked).toBe(false);
  });

  it("a route with no sales path is never linked", async () => {
    const cfg = { ...loadSalesLinkConfig(), routes: {} };
    await touch("ct_w", "11111111", { dry_run: true });
    await recordSale(storage, sale({ reference: "cs_test_ok", test_mode: true, touch_id: "ct_w" }));
    expect(await salesLinkage(storage, c.opportunity_id, 1, cfg)).toMatchObject({
      linked: false,
      why: expect.stringContaining("no sales path"),
    });
  });

  it("after the wire test, build_minimum advances into distribute", async () => {
    await startLifecycle(storage, c, NOW);
    const [first] = await storage.portfolio.stages.list(c.opportunity_id, 1);
    await storage.portfolio.stages.exit({
      ...first,
      exited_at: NOW.toISOString(),
      spent_gbp: 0,
      exit_result: "passed",
      evidence: null,
    } as never);
    await storage.portfolio.stages.enter({
      opportunity_id: c.opportunity_id,
      version: 1,
      stage: "build_minimum",
      entered_at: new Date(NOW.getTime() + 1).toISOString(),
      cap_gbp: c.stages.build_minimum.cap_gbp,
    });
    await storage.portfolio.opportunities.setStage(c.opportunity_id, 1, "build_minimum");
    const later = new Date(NOW.getTime() + 30 * DAY);
    const tick = () =>
      lifecycleTick(storage, { config: c, now: later, blocked: {}, problem_evidence: 0.5 });
    expect(await tick()).toMatchObject({ kind: "blocked", to: "distribute" });
    await touch("ct_w", "11111111", { dry_run: true });
    await recordSale(storage, sale({ reference: "cs_test_ok", test_mode: true, touch_id: "ct_w" }));
    expect(await tick()).toMatchObject({ kind: "advance", to: "distribute" });
    expect((await storage.portfolio.opportunities.get(c.opportunity_id, 1))?.stage).toBe(
      "distribute",
    );
  });
});

describe("offer links (a checkout for one touch, at its opportunity's price)", () => {
  it("frozen at the touch's arm price; refuses an unsent touch", async () => {
    await touch("ct_1", "11111111", { arm: "P2" });
    const l = await createOfferLink(storage, { touch_id: "ct_1", created_by: "archie", now: NOW });
    expect(l).toMatchObject({
      setup_gbp: 150,
      monthly_gbp: 99,
      price_arm: "P2",
      business_id: "gb-ch:11111111",
    });
    if ("refused" in l) return;
    expect(Date.parse(l.expires_at) - NOW.getTime()).toBe(
      loadSalesLinkConfig().offer_link_ttl_days * DAY,
    );
    await touch("ct_2", "22222222", { sentDaysAgo: null });
    expect(
      await createOfferLink(storage, { touch_id: "ct_2", created_by: "archie", now: NOW }),
    ).toMatchObject({
      refused: expect.stringContaining("wasn't sent"),
    });
  });

  it("refuses while the opportunity's prices aren't set", async () => {
    const r = await compiled(false);
    const s2 = await openSqliteStorage(":memory:");
    await proposeOpportunity(s2, r, { synthetic: false });
    const prev = storage;
    storage = s2;
    await touch("ct_1", "11111111");
    storage = prev;
    expect(
      await createOfferLink(s2, { touch_id: "ct_1", created_by: "archie", now: NOW }),
    ).toMatchObject({
      refused: expect.stringContaining("setup fee"),
    });
  });
});

/** Core build Phase 2: every task needs a ticket. A plain one, straight through storage. */
async function ticketFor(storage: Storage): Promise<string> {
  const { ticket } = await storage.tickets.insert({
    ticket_id: `tk_${crypto.randomUUID()}`,
    type: "task",
    title: "test",
    summary: "",
    priority: "normal",
    parent_ticket_id: null,
    created_by: "test",
    assigned_agent: null,
    subject_ref: null,
    budget_cap_gbp: 0,
    cost_to_serve_gbp: null,
    cost_to_serve_basis: null,
    cost_to_acquire_gbp: null,
    cost_to_acquire_basis: null,
    market: null,
    finding_key: null,
    synthetic: true,
    requires_approval: false,
    at: new Date().toISOString(),
  });
  return ticket.ticket_id;
}
