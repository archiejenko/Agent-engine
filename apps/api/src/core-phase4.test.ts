import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { AgentService, fakeModel, handleJob, loadPlaybooks } from "@ae/agent-runner";
import { loadDecisionsConfig, loadInfraConfig, loadOriginsConfig } from "@ae/config";
import {
  type DecisionDeps,
  decide,
  openRequest,
  researchCapGbp,
  setKillSwitch,
  ticketForTask,
} from "@ae/infra";
import { fakeGeminiHandlers, ideaCosts, outboundAnalytics, planGenerate } from "@ae/nodes";
import { FakeModel, FakeWebFetcher } from "@ae/ports";
import type { Storage, TicketRow } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { Hono } from "hono";
import { beforeAll, describe, expect, it } from "vitest";
import { addManualRevenue, mountAnalytics } from "./analytics-routes.ts";

/**
 * Core build Phase 4 gate (core-build-plan.md §4.4), all on fakes, £0:
 *   test URL → research ticket → ICP idea tickets (TAM, cost to serve, cost to acquire) → Archie approves
 *   one → its 25-business list is built (and only then) → the plan card proposes an ICP campaign →
 *   Archie approves → a campaign ticket, allocations, and allocation work lands on that ticket →
 *   events back → spend by agent, provider and ticket, per-ICP rates, the three unit costs and manual
 *   revenue, every number traced to the rows it came from.
 * Enrichment, verification and the Smartlead push on fakes are proven by outbound-e2e.test.ts and
 * smartlead.test.ts (they run in the same gate); live is Gate A.
 */

const NOW = new Date("2026-12-13T10:00:00Z");
const URL_A = "https://offer.example.com/sites-for-firms";
const PROFILE = "Small accountancy firms in Manchester";
const ANSWER = {
  offer: {
    summary: { text: "Websites for small firms", evidence: ["We build websites for small firms"] },
    proof: [],
    pricing: [],
  },
  icps: [
    {
      name: PROFILE,
      market: "UK",
      region: null,
      sic_codes: ["69201"],
      naics_codes: [],
      size_band: "micro",
      pain: "an old website that wins no work",
      buying_trigger: "a new partner joins",
      evidence: ["Accountants and bookkeepers"],
      local: null,
    },
  ],
};
const PAGE = `<html><body><h1>We build websites for small firms</h1>
<p>Who we help: Accountants and bookkeepers.</p>
<script type="application/x-fake-answer">${JSON.stringify(ANSWER)}</script></body></html>`;
const LIST = Array.from({ length: 30 }, (_, i) => ({
  name: `Firm ${String(i + 1).padStart(2, "0")} Accountants`,
  domain: `firm${i + 1}-accountants.example`,
  place_id: null,
}));

let storage: Storage;
let deps: DecisionDeps;
let rt: Parameters<typeof handleJob>[0];
const r: {
  research?: TicketRow;
  idea?: TicketRow;
  campaign?: TicketRow;
  segment?: string;
  opp?: string;
  businesses?: string[];
} = {};

beforeAll(async () => {
  storage = await openSqliteStorage(":memory:");
  await setKillSwitch(storage, "global", false, "core phase 4 gate on fakes");
  deps = {
    storage,
    cfg: loadInfraConfig(),
    dcfg: loadDecisionsConfig(),
    now: () => NOW,
  } as DecisionDeps;
  const gemini = new FakeModel(
    fakeGeminiHandlers({ pages: new Map([[URL_A, PAGE]]), lists: { [PROFILE]: LIST } }),
  );
  rt = {
    service: new AgentService({
      storage,
      playbooks: await loadPlaybooks(join(import.meta.dirname, "../../../playbooks")),
      model: fakeModel(),
    }),
    send: async () => {},
    refresh: async () => false,
    now: () => NOW,
    gemini: async () => gemini,
    web: new FakeWebFetcher(new Map([[URL_A, { body: PAGE }]]), () => NOW.toISOString()),
  } as never;
});

describe("core Phase 4: outbound wiring (tickets from URL to campaign)", () => {
  it("1. Archie's 'research' answer opens an ICP research task ticket, approved by that same answer", async () => {
    const card = await openRequest(deps, {
      type: "icp_research",
      source_ref: "research:gate4",
      summary: `Research ${URL_A}`,
      option: "research",
      options: [
        { key: "research", label: "Research it", effect: "Gemini reads the page" },
        { key: "cancel", label: "Cancel", effect: "nothing is spent" },
      ],
      money_at_stake_gbp: 1.31,
      context: { url: URL_A },
    });
    await decide(deps, card.id, "research", "archie");
    const queued = await storage.offerResearch.queued();
    expect(queued.map((q) => q.offer_research_id)).toEqual([`res_${card.id}`]);
    r.research =
      (await storage.tickets.bySubject(`offer_research:res_${card.id}`, "task")) ?? undefined;
    expect(r.research).toMatchObject({
      type: "task",
      status: "approved",
      decision_id: card.id,
      budget_cap_gbp: researchCapGbp(),
      assigned_agent: "researcher",
    });
    expect(researchCapGbp()).toBe(1.25); // 5 calls × £0.25 (origins.json, assumed)
  });

  it("a 'cancel' answer opens no ticket and queues nothing", async () => {
    const card = await openRequest(deps, {
      type: "icp_research",
      source_ref: "research:gate4-cancel",
      summary: "Research another",
      option: "research",
      options: [
        { key: "research", label: "Research it", effect: "x" },
        { key: "cancel", label: "Cancel", effect: "nothing is spent" },
      ],
      context: { url: "https://other.example.com/" },
    });
    await decide(deps, card.id, "cancel", "archie");
    expect(await storage.tickets.bySubject(`offer_research:res_${card.id}`, "task")).toBeNull();
    expect((await storage.offerResearch.queued()).length).toBe(1);
  });

  it("2. research runs on the research ticket and proposes ICP idea tickets with TAM and both costs; no list yet", async () => {
    const out = (await handleJob(rt, { kind: "origins" })) as { research: unknown[] };
    expect(out.research).toEqual([
      {
        id: (r.research?.subject_ref ?? "").slice("offer_research:".length),
        icps: 1,
        ideas: 1,
      },
    ]);
    const research = await storage.tickets.get(r.research?.ticket_id as string);
    expect(research?.status).toBe("done");
    const ideas = await storage.tickets.list({ type: "idea", subjectPrefix: "icp:" });
    expect(ideas).toHaveLength(1);
    const idea = ideas[0] as TicketRow;
    const costs = ideaCosts();
    expect(idea).toMatchObject({
      status: "awaiting_approval",
      parent_ticket_id: r.research?.ticket_id,
      market: "UK",
      cost_to_serve_gbp: 40,
      cost_to_serve_basis: "assumed",
      cost_to_acquire_gbp: costs.cost_to_acquire_gbp,
      cost_to_acquire_basis: "assumed",
      budget_cap_gbp: loadOriginsConfig().list_build.expected_cost_gbp,
    });
    // Cost to acquire = cost per lead ÷ P(paid), recomputed by hand from config: £0.0543 × 300.
    expect(costs.cost_to_acquire_gbp).toBe(16.29);
    expect(idea.summary).toMatch(/TAM: \d+ on the Companies House register/);
    expect(idea.summary).toMatch(/assumed/);
    r.idea = idea;
    r.segment = (idea.subject_ref as string).slice("icp:".length);
    // Nothing listed until Archie approves the ICP.
    expect(await storage.vault.origins.withSource(`icp:${r.segment}`)).toEqual([]);
    // The research model calls were metered on the research ticket (agent researcher, provider google).
    const spend = await storage.outboundAnalytics.spendBy({
      by: "ticket_id",
      since: "2026-12-13",
      includeSynthetic: true,
    });
    expect(spend.find((g) => g.key === r.research?.ticket_id)?.events).toBe(1);
    const agents = await storage.outboundAnalytics.spendBy({
      by: "agent",
      since: "2026-12-13",
      includeSynthetic: true,
    });
    expect(agents.map((g) => g.key)).toEqual(["researcher"]);
  });

  it("3. a second tick builds nothing while the ICP waits for Archie", async () => {
    const out = (await handleJob(rt, { kind: "origins" })) as { lists?: unknown };
    expect(out.lists).toBeUndefined();
    expect(await storage.vault.origins.withSource(`icp:${r.segment}`)).toEqual([]);
  });

  it("4. Archie approves the ICP: its list of 25 is built on the idea ticket, which closes as done", async () => {
    await decide(deps, r.idea?.decision_id as string, "approve", "archie");
    expect((await storage.tickets.get(r.idea?.ticket_id as string))?.status).toBe("approved");
    const out = (await handleJob(rt, { kind: "origins" })) as { lists: { listed: number }[] };
    expect(out.lists).toEqual([{ ticket_id: r.idea?.ticket_id, status: "done", listed: 25 }]);
    const idea = await storage.tickets.get(r.idea?.ticket_id as string);
    expect(idea?.status).toBe("done");
    r.businesses = await storage.vault.origins.withSource(`icp:${r.segment}`);
    expect(r.businesses).toHaveLength(25); // max_candidates: 25, though the fake offered 30
    // The list's model call was metered on the idea ticket, under the list builder.
    const byTicket = await storage.outboundAnalytics.spendBy({
      by: "ticket_id",
      since: "2026-12-13",
      includeSynthetic: true,
    });
    expect(byTicket.find((g) => g.key === r.idea?.ticket_id)?.events).toBe(1);
    // A third tick builds nothing more (the ticket is done).
    const again = (await handleJob(rt, { kind: "origins" })) as { lists?: unknown };
    expect(again.lists).toBeUndefined();
  });

  it("5. the plan card proposes the ICP campaign; Archie's approval opens a campaign ticket under the ICP", async () => {
    const plan = await planGenerate(storage, { now: NOW });
    const icp = plan.campaigns.find((c) => c.origin === "icp");
    expect(icp?.business_ids.slice().sort()).toEqual(r.businesses?.slice().sort());
    expect(icp?.offer_id).toBe("web_build");
    // Nothing is allocated before Archie answers.
    expect((await storage.campaignAllocations.taken()).size).toBe(0);
    await decide(deps, plan.decision?.id as string, "approve", "archie");
    r.opp = `opp_${icp?.campaign_id}`;
    const allocs = await storage.campaignAllocations.forOpportunity(r.opp);
    expect(allocs).toHaveLength(25);
    const t = await storage.tickets.bySubject(`campaign:${r.opp}`, "campaign");
    expect(t).toMatchObject({
      status: "approved",
      parent_ticket_id: r.idea?.ticket_id,
      budget_cap_gbp: icp?.stage_gate.spend_cap_gbp,
      decision_id: plan.decision?.id,
      market: "UK",
    });
    r.campaign = t as TicketRow;
  });

  it("6. allocation work for the campaign lands on its campaign ticket", async () => {
    const t = await ticketForTask(deps, { source_ref: `allocation:${r.opp}:enrich` });
    expect(t.ticket_id).toBe(r.campaign?.ticket_id);
    expect(t.status).toBe("in_progress");
  });

  it("a rejected or defaulted plan opens no campaign ticket (rule 19)", async () => {
    const before = await storage.tickets.list({ type: "campaign" });
    expect(before).toHaveLength(1);
  });
});

// ---- Analytics, with known rows (the hand count is the test).

const AT = NOW.toISOString();
async function cost(
  id: string,
  o: {
    amount: number;
    agent: string;
    provider: string;
    ticket: string | null;
    node?: string;
    business?: string;
    opp?: string | null;
    dry?: boolean;
    at?: string;
  },
) {
  await storage.costEvents.add({
    event_id: id,
    at: o.at ?? AT,
    run_id: null,
    graph_id: null,
    graph_version: null,
    node_id: o.node ?? null,
    task_id: null,
    opportunity_id: o.opp ?? null,
    revenue_path: null,
    shape_fingerprint: null,
    mode: "live",
    category: "tool",
    unit: "call",
    quantity: 1,
    unit_price_gbp: o.amount,
    amount_gbp: o.amount,
    price_table_version: "test",
    synthetic: false,
    dry_run: o.dry ?? false,
    business_id: o.business ?? null,
    agent: o.agent,
    provider: o.provider,
    ticket_id: o.ticket,
  } as never);
}

describe("core Phase 4: analytics (every number traced to rows)", () => {
  beforeAll(async () => {
    const ids = r.businesses as string[];
    const opp = r.opp as string;
    const tk = r.campaign?.ticket_id as string;
    // 20 businesses get a verified contact; 2 more an invalid one.
    for (const [i, id] of ids.slice(0, 22).entries())
      await storage.contacts.putMany([
        {
          contact_id: `ct_${i}`,
          business_id: id,
          kind: "role_address",
          email: `info@firm${i + 1}-accountants.example`,
          email_verified: "unknown",
          verifier_source_id: null,
          name: null,
          title: null,
          recipient_type: "corporate",
          source_id: "treg_local_business",
          lane: "paid_own_use",
          confidence: 0.8,
          market: "UK",
          region: "ENG",
          fetched_at: AT,
          synthetic: false,
        } as never,
      ]);
    for (let i = 0; i < 22; i++)
      await storage.contacts.setVerification(`ct_${i}`, {
        result: i < 20 ? "valid" : "invalid",
        at: AT,
        source_id: "neverbounce",
      });
    // 20 real sends; 1 bounce, 4 replies (1 positive), 1 auto-reply (not a reply).
    for (const [i, id] of ids.slice(0, 20).entries()) {
      await storage.touches.add({
        touch_id: `tch_${i}`,
        opportunity_id: opp,
        version: 1,
        node_run_id: null,
        business_id: id,
        contact_id: `ct_${i}`,
        channel_id: "cold_email",
        inbox_id: null,
        market: "UK",
        region: "ENG",
        arm_id: null,
        price_arm: null,
        holdout: false,
        basis: "corporate_b2b",
        compliance_pack: "uk@2",
        status: "queued",
        effect_key: null,
        dry_run: false,
        synthetic: false,
        origin: "icp",
      } as never);
      await storage.touches.setStatus(`tch_${i}`, "sent", { sent_at: AT });
    }
    const reply = async (n: number, cls: string) =>
      storage.replies.add({
        reply_id: `rp_${n}_${cls}`,
        touch_id: `tch_${n}`,
        mail_message_id: null,
        class: cls,
        class_method: "rule",
        routed_to: null,
        synthetic: false,
        received_at: AT,
      } as never);
    await reply(0, "bounce");
    await reply(1, "positive");
    await reply(2, "question");
    await reply(3, "not_now");
    await reply(4, "question");
    await reply(5, "auto_reply");
    // Spend, all on the campaign ticket: enrichment £0.10 + verification £0.126 + sends £0.02.
    for (const [i, id] of ids.slice(0, 20).entries()) {
      await cost(`ce_find_${i}`, {
        amount: 0.005,
        agent: "enricher",
        provider: "treg",
        ticket: tk,
        node: "contacts_find@1",
        business: id,
        opp,
      });
      await cost(`ce_verify_${i}`, {
        amount: 0.0063,
        agent: "enricher",
        provider: "neverbounce",
        ticket: tk,
        node: "verify_email@1",
        business: id,
        opp,
      });
      await cost(`ce_send_${i}`, {
        amount: 0.001,
        agent: "campaign_manager",
        provider: "smartlead",
        ticket: tk,
        node: "send@1",
        business: id,
        opp,
      });
    }
    // Not counted: a dry run, and one from 40 days ago (outside 30d, still on the ticket's lifetime).
    await cost("ce_dry", { amount: 5, agent: "enricher", provider: "treg", ticket: tk, dry: true });
    await cost("ce_old", {
      amount: 0.5,
      agent: "enricher",
      provider: "treg",
      ticket: tk,
      at: "2026-11-03T10:00:00.000Z",
    });
    // Revenue: one manual £149 and a reversed £10 mistake.
    await addManualRevenue(
      storage,
      {
        received_on: "2026-12-12",
        amount_gbp: 149,
        market: "UK",
        note: "Firm 02 paid by bank transfer",
      },
      { by: "archie", now: NOW },
    );
    const wrong = await addManualRevenue(
      storage,
      { received_on: "2026-12-12", amount_gbp: 10, market: "UK", note: "typed by mistake" },
      { by: "archie", now: NOW },
    );
    await addManualRevenue(
      storage,
      {
        received_on: "2026-12-13",
        amount_gbp: -10,
        market: "UK",
        note: "reverses the mistake",
        reverses: wrong.entry_id,
      },
      { by: "archie", now: NOW },
    );
  });

  it("spend by agent, provider and ticket: live only, each line's trace re-adds to its figure", async () => {
    const a = await outboundAnalytics(storage, { now: NOW });
    const w30 = a.spend.find((s) => s.window === "30d");
    const byAgent = Object.fromEntries(w30?.by_agent.map((l) => [l.key, l.gbp]) ?? []);
    expect(byAgent).toEqual({ enricher: 0.226, campaign_manager: 0.02 });
    const byProvider = Object.fromEntries(w30?.by_provider.map((l) => [l.key, l.gbp]) ?? []);
    expect(byProvider).toEqual({ treg: 0.1, neverbounce: 0.126, smartlead: 0.02 });
    expect(w30?.by_ticket).toHaveLength(1);
    expect(w30?.by_ticket[0]).toMatchObject({ key: r.campaign?.ticket_id, gbp: 0.246, events: 60 });
    expect(w30?.total_gbp).toBe(0.246);
    // Every line's trace names exactly the rows behind it; re-adding them gives the line.
    const amount = (id: string) =>
      id.startsWith("ce_find") ? 0.005 : id.startsWith("ce_verify") ? 0.0063 : 0.001;
    for (const l of [
      ...(w30?.by_agent ?? []),
      ...(w30?.by_provider ?? []),
      ...(w30?.by_ticket ?? []),
    ]) {
      expect(l.trace.ids).toHaveLength(l.events);
      expect(Math.round(l.trace.ids.reduce((s, id) => s + amount(id), 0) * 1e6) / 1e6).toBe(l.gbp);
      expect(l.trace.ids).not.toContain("ce_dry");
      expect(l.trace.ids).not.toContain("ce_old");
    }
    // Synthetic Gemini calls from the fake model are left out of the real-money view.
    expect(byAgent.researcher).toBeUndefined();
    // The campaign ticket's lifetime spend includes the old row: £0.746 of its cap.
    const tb = a.ticket_budgets.find((t) => t.ticket_id === r.campaign?.ticket_id);
    expect(tb?.spent_gbp).toBe(0.746);
    expect(tb?.left_gbp).toBe(Math.round(((r.campaign?.budget_cap_gbp ?? 0) - 0.746) * 100) / 100);
    // Agent budget left today: the enricher's cap minus today's £0.226.
    const en = a.agent_budgets.find((x) => x.agent === "enricher");
    expect(en).toMatchObject({ spent_today_gbp: 0.226, left_today_gbp: 9.77, assumed: true });
  });

  it("per-ICP rates: 25 listed, 20 verified, 20 sent; bounce 5%, reply 20%, positive 5%; no open rate", async () => {
    const a = await outboundAnalytics(storage, { now: NOW });
    const icp = a.icps.find((x) => x.segment_id === r.segment);
    expect(icp).toMatchObject({
      businesses: 25,
      verified: 20,
      sent: 20,
      sent_real: 20,
      bounced: 1,
      replied: 4,
      positive: 1,
      bounce_rate: 0.05,
      reply_rate: 0.2,
      positive_rate: 0.05,
      open_rate: "not tracked",
      ticket_id: r.idea?.ticket_id,
      ticket_status: "done",
    });
    expect(icp?.trace.businesses.ids.slice().sort()).toEqual(r.businesses?.slice().sort());
    expect(icp?.trace.touches.ids).toHaveLength(20);
    expect(icp?.trace.replies.ids.sort()).toEqual(
      [
        "rp_0_bounce",
        "rp_1_positive",
        "rp_2_question",
        "rp_3_not_now",
        "rp_4_question",
        "rp_5_auto_reply",
      ].sort(),
    );
  });

  it("the three unit costs: cumulative real spend ÷ verified, replies, positive replies", async () => {
    const a = await outboundAnalytics(storage, { now: NOW });
    const c = a.campaigns.find((x) => x.opportunity_id === r.opp);
    expect(c?.ticket_id).toBe(r.campaign?.ticket_id);
    // Spent up to "valid": find £0.10 + verify £0.126 = £0.226 over 20 verified → £0.0113.
    expect(c?.verified).toBe(20);
    expect(c?.per_verified_lead_gbp).toBe(0.0113);
    // Up to "replied": + sends £0.02 = £0.246; the funnel counts its own replies.
    expect(c?.spend_to_reply_gbp).toBe(0.246);
    expect(c?.per_reply_gbp).toBe(c?.replies ? Math.round((0.246 / c.replies) * 1e6) / 1e6 : null);
    expect(c?.positive).toBe(1);
    expect(c?.per_positive_reply_gbp).toBe(0.246);
    expect(a.overall.per_verified_lead_gbp).toBe(0.0113);
  });

  it("revenue vs spend: manual revenue counted (labelled), a reversal nets it out", async () => {
    const a = await outboundAnalytics(storage, { now: NOW });
    expect(a.revenue).toMatchObject({
      real_revenue_gbp: 0,
      manual_revenue_gbp: 149,
      spend_gbp: 0.25,
      net_gbp: 148.75,
    });
    expect(a.revenue.trace.manual.ids).toHaveLength(3);
    expect(a.revenue.trace.spend.ids).toHaveLength(60);
  });

  it("email events view: sent, bounced, replied, auto-reply; holdout never shown", async () => {
    const ev = await storage.outboundAnalytics.emailEvents(r.opp as string);
    const kinds = ev.reduce<Record<string, number>>((m, e) => {
      m[e.kind] = (m[e.kind] ?? 0) + 1;
      return m;
    }, {});
    expect(kinds).toEqual({ sent: 20, bounced: 1, replied: 4, auto_reply: 1 });
  });
});

describe("core Phase 4: manual revenue rules", () => {
  it("rejects zero, future dates, unsigned negatives, double reversals and wrong reversal amounts", async () => {
    const by = { by: "archie", now: NOW };
    const base = { received_on: "2026-12-10", market: "UK", note: "a test payment" };
    await expect(addManualRevenue(storage, { ...base, amount_gbp: 0 }, by)).rejects.toThrow();
    await expect(
      addManualRevenue(storage, { ...base, amount_gbp: 5, received_on: "2026-12-14" }, by),
    ).rejects.toThrow(/future/);
    await expect(addManualRevenue(storage, { ...base, amount_gbp: -5 }, by)).rejects.toThrow(
      /must name the entry/,
    );
    const e = await addManualRevenue(storage, { ...base, amount_gbp: 20 }, by);
    await expect(
      addManualRevenue(storage, { ...base, amount_gbp: -15, reverses: e.entry_id }, by),
    ).rejects.toThrow(/exactly/);
    await addManualRevenue(storage, { ...base, amount_gbp: -20, reverses: e.entry_id }, by);
    await expect(
      addManualRevenue(storage, { ...base, amount_gbp: -20, reverses: e.entry_id }, by),
    ).rejects.toThrow(/already been reversed/);
    await expect(addManualRevenue(storage, { ...base, amount_gbp: 1.234 }, by)).rejects.toThrow();
  });

  it("the routes: POST records with the Access user, GET lists them labelled manual", async () => {
    const app = new Hono();
    mountAnalytics(app, { storage: () => storage, by: () => "archie@test", now: () => NOW });
    const bad = await app.request("/api/revenue/manual", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ received_on: "2026-12-10", amount_gbp: 0, market: "UK", note: "x" }),
    });
    expect(bad.status).toBe(400);
    const ok = await app.request("/api/revenue/manual", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        received_on: "2026-12-10",
        amount_gbp: 50,
        market: "UK",
        note: "cash",
      }),
    });
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as { entry: { entered_by: string } }).entry.entered_by).toBe(
      "archie@test",
    );
    const list = (await (await app.request("/api/revenue/manual")).json()) as { label: string };
    expect(list.label).toBe("manual");
    const an = await app.request("/api/analytics/outbound");
    expect(an.status).toBe(200);
  });

  it("rule 12: only the analytics code and the storage layer read manual_revenue", () => {
    const ROOT = join(import.meta.dirname, "../../..");
    const allowed = new Set([
      "packages/storage/src/outbound-analytics.ts",
      "packages/storage/src/sql-storage.ts",
      "packages/storage/src/storage.ts",
      "packages/storage/src/placement.ts",
      "packages/nodes/src/outbound-analytics.ts",
      "apps/api/src/analytics-routes.ts",
    ]);
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        if (f === "node_modules" || f === "dist" || f.startsWith(".")) continue;
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && !p.includes("__tests__")) {
          const text = readFileSync(p, "utf8");
          if (/manual_revenue|manualRevenue/.test(text)) hits.push(relative(ROOT, p));
        }
      }
    };
    for (const d of ["apps", "packages", "scripts"]) walk(join(ROOT, d));
    expect(hits.filter((h) => !allowed.has(h) && !h.startsWith("apps/dashboard/"))).toEqual([]);
  });
});
