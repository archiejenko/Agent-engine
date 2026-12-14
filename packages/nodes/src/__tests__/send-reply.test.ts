import {
  loadDecisionsConfig,
  loadInfraConfig,
  loadOffersConfig,
  loadSendRulesConfig,
  type SendRulesConfig,
} from "@ae/config";
import type { CampaignAllocation, Claim, OffersConfig } from "@ae/contracts";
import {
  allocateForTest,
  decide,
  insertTaskWithTicket,
  SpendGateway,
  setKillSwitch,
  syncDecisions,
  ToolRegistry,
} from "@ae/infra";
import { FakeModel } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { defaultContext, ingestClaims, stableUuid } from "@ae/verification";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { crossSellAllowed, customerAccount, recordCrossSell } from "../customers.ts";
import { inboxCapacity, prepareOutboundTouch, sendingInbox } from "../outbound-send.ts";
import { holdSuppressed, originShares } from "../queue.ts";
import {
  answerReplyNode,
  classifyReplies,
  isPricingException,
  positiveNextStep,
  REPLY_REVIEW,
  replySendMode,
} from "../reply-agent.ts";
import { sendNode } from "../send.ts";
import { makeSuppressor } from "../suppress.ts";
import { seedTestOpportunity } from "../testing.ts";
import type { RealtimeEnv, SendEnv } from "../types.ts";

/**
 * Outbound Phase 6 (PLAN-outbound.md §9, §11 Phase 6): send and reply. Every send carries origin, contact,
 * offer and (named person) the LIA; capacity comes from the inboxes by the sender's own rule; breakers
 * still stop the new flow; replies are classified within 5 minutes; answers come from verified facts only;
 * an opt-out suppresses and holds the waiting lead; a customer gets one cross-sell per 60 days. Fakes only.
 */

const infra = loadInfraConfig();
const ENTITY = "23456789";
const BIZ = `gb-ch:${ENTITY}`;
const DOMAIN = "example-heating.co.uk";
const NOW = new Date("2026-12-05T10:00:00Z");
const LIA: SendRulesConfig = { ...loadSendRulesConfig(), lia_ref: "LIA-TEST-1" };
let storage: Storage;

async function seedBusiness(id = BIZ) {
  const entity = id.slice(6);
  const run = (await storage.runs.start({ kind: "phase6-test" })).run_id;
  await storage.vault.businesses.putMany([
    {
      business_id: id,
      name: "EXAMPLE HEATING LIMITED",
      name_normalised: "example heating",
      market: "UK",
      region: "ENG",
      status: "active",
      company_type: "ltd",
      industry_code: "43220",
      size_band: null,
      primary_domain: DOMAIN,
      merged_into: null,
      source_run_id: run,
    },
  ]);
  const at = NOW.toISOString();
  const claim = async (field: string, value: Claim["value"]): Promise<Claim> => ({
    claim_id: await stableUuid(["companies_house", entity, field, JSON.stringify(value)]),
    entity_id: entity,
    raw_entity_ref: { source_id: entity, name: "EXAMPLE HEATING LIMITED" },
    field,
    value,
    source: "companies_house",
    source_tier: 1,
    lane: "open",
    method: "api",
    evidence: { kind: "record", ref: "test" },
    observed_at: at,
    published_at: at,
    fetched_at: at,
    run_id: run,
  });
  await ingestClaims(storage, defaultContext(), { run_id: run, fetched_at: at }, [
    await claim("company_name", "EXAMPLE HEATING LIMITED"),
    await claim("incorporation_date", "2015-03-01"),
  ]);
  return id;
}

async function contact(
  id: string,
  o: { kind?: "role_address" | "named_person"; verify?: "valid" | "catchall" } = {},
) {
  const entity = id.slice(6);
  const kind = o.kind ?? "role_address";
  const cid = `ct_${kind}_${entity}`;
  await storage.contacts.putMany([
    {
      contact_id: cid,
      business_id: id,
      kind,
      email: kind === "named_person" ? `jane.doe@${DOMAIN}` : `info@${DOMAIN}`,
      email_verified: "unknown",
      verifier_source_id: null,
      name: kind === "named_person" ? "Jane Doe" : null,
      title: kind === "named_person" ? "Director" : null,
      recipient_type: "corporate",
      source_id: kind === "named_person" ? "treg_people" : "treg_local_business",
      lane: "paid_own_use",
      confidence: 0.8,
      market: "UK",
      region: "ENG",
      fetched_at: NOW.toISOString(),
      synthetic: false,
      ...(kind === "named_person" ? { tool_id: "people_email_find" } : {}),
    },
  ]);
  await storage.contacts.setVerification(cid, {
    result: o.verify ?? "valid",
    at: NOW.toISOString(),
    source_id: "neverbounce",
  });
  return cid;
}

/** An enriched lead: allocated, a verified contact and a stored report (as Phase 5 leaves it). */
async function enrichedLead(
  o: { kind?: "role_address" | "named_person"; origin?: "icp" | "signal" | "local" } = {},
) {
  const id = await seedBusiness();
  const cid = await contact(id, { kind: o.kind ?? "role_address" });
  await seedTestOpportunity(storage);
  await allocateForTest(storage, infra, [id], {
    target: { opportunity_id: "opp_test", version: 1 },
    campaign: `p6_${crypto.randomUUID().slice(0, 6)}`,
    state: "enriched",
    origin: o.origin ?? "local",
    synthetic: false,
  });
  await storage.outboundReports.put({
    report_id: "rpt_p6",
    business_id: id,
    opportunity_id: "opp_test",
    offer_id: "web_build",
    contact_id: cid,
    findings: [{ key: "site_https", value: false, source: "home_page" }],
    uses_rank: false,
    cost_gbp: 0,
    run_id: null,
    synthetic: false,
    created_at: NOW.toISOString(),
  });
  return {
    id,
    cid,
    a: (await storage.campaignAllocations.forBusiness(id))[0] as CampaignAllocation,
  };
}

async function inbox(id: string, health: "ok" | "paused" = "ok", limit = 20) {
  await storage.guardrails.inboxes.add({
    inbox_id: id,
    domain: `mail-${id}.example`,
    market: "UK",
    warmup_started_at: "2026-09-01T00:00:00.000Z",
    daily_limit: limit,
  } as never);
  await storage.guardrails.inboxes.setHealth(id, health, limit);
}

async function queuedLead(inboxId: string, n: number, at = NOW) {
  for (let k = 0; k < n; k++)
    await storage.providerLeads.add({
      provider: "smartlead",
      touch_id: `t_${inboxId}_${k}_${at.getTime()}`,
      campaign_id: "c1",
      lead_id: null,
      inbox_id: inboxId,
      recipient: `x${k}@other.example`,
      recipient_hash: `h${k}${inboxId}${at.getTime()}`,
      recipient_domain: "other.example",
      business_id: null,
      status: "queued",
      synthetic: false,
    });
}

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  await setKillSwitch(storage, "global", false, "test");
});

describe("send: every send carries origin, contact, offer and LIA", () => {
  it("passes: a role-address touch carries origin, contact, offer, signals and sources, from the inbox with most room", async () => {
    const { a, cid } = await enrichedLead({ origin: "signal" });
    await inbox("ib_a");
    await inbox("ib_b");
    await queuedLead("ib_a", 3);
    const p = await prepareOutboundTouch(storage, a, { now: NOW });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const t = p.input.touch;
    expect(t).toMatchObject({
      origin: "signal",
      contact_id: cid,
      contact_kind: "role_address",
      offer_id: "web_build",
      lia_ref: null,
      inbox_id: "ib_b",
      basis: "corporate_b2b",
      // D10/D11 (2026-12-07): the newest UK pack is uk@3; the touch says why the address is sendable.
      compliance_pack: "uk@3",
      address_basis: "business_controlled_domain",
    });
    expect(t.source_ids).toEqual(["treg_local_business", "neverbounce"]);
    expect(p.input.recipient).toBe(`info@${DOMAIN}`);
  });

  it("stores the outbound fields on the touch (round trip)", async () => {
    const { a } = await enrichedLead();
    await inbox("ib_a");
    const p = await prepareOutboundTouch(storage, a, { now: NOW });
    if (!p.ok) throw new Error(p.reason);
    await storage.touches.add({
      ...p.input.touch,
      status: "queued",
      effect_key: null,
      dry_run: true,
      synthetic: false,
    } as never);
    const back = await storage.touches.get(p.input.touch.touch_id);
    expect(back).toMatchObject({
      origin: "local",
      contact_kind: "role_address",
      offer_id: "web_build",
      source_ids: ["treg_local_business", "neverbounce"],
      lia_ref: null,
    });
  });

  it("fails: a named person without an LIA is refused; with one, the LIA travels on the touch", async () => {
    const { a } = await enrichedLead({ kind: "named_person" });
    await inbox("ib_a");
    expect(await prepareOutboundTouch(storage, a, { now: NOW })).toEqual({
      ok: false,
      reason: "no_lia",
    });
    // D11: the LIA alone isn't enough; the Article 14 notice page must be live too.
    expect(await prepareOutboundTouch(storage, a, { now: NOW, cfg: LIA })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("named_switch"),
    });
    const p = await prepareOutboundTouch(storage, a, { now: NOW, cfg: LIA, notice_status: 200 });
    expect(p.ok && p.input.touch.lia_ref).toBe("LIA-TEST-1");
    expect(p.ok && p.input.touch.contact_kind).toBe("named_person");
  });

  it("fails: send@1 refuses a named-person touch with no LIA, and records nothing", async () => {
    const { a } = await enrichedLead({ kind: "named_person" });
    await inbox("ib_a");
    // D11: LIA + live notice page, so the touch is built; send@1 must still refuse without the LIA.
    const p = await prepareOutboundTouch(storage, a, { now: NOW, cfg: LIA, notice_status: 200 });
    if (!p.ok) throw new Error(p.reason);
    const task = await insertTaskWithTicket(storage, {
      task_id: crypto.randomUUID(),
      idempotency_key: "p6-send",
      playbook: "sme_outreach",
      playbook_version: 1,
      revenue_path: "sme_outreach",
      source_ref: "test:send-reply",
      lane: "open",
      autonomy: "L0",
      status: "running",
      budget_gbp: 1,
      revenue_gbp: 0,
      cost_gbp: 0,
      priority: "internal",
      synthetic: false,
    });
    const env: SendEnv = {
      storage,
      ctx: defaultContext(),
      now: () => NOW,
      synthetic: false,
      lane: "open",
      run_id: "r",
      tools: new ToolRegistry(storage, infra),
      task,
    };
    const r = await sendNode(
      {
        touch: { ...p.input.touch, lia_ref: null, node_run_id: "r" },
        recipient: p.input.recipient,
        send_args: {
          ...p.input.send_args,
          thread_id: "t",
          attempt: 1,
          subject: "Hello",
          body: "Hi",
        },
      },
      env,
    );
    expect(r.status === "failed" && r.failure).toBe("named_without_lia");
    expect(await storage.touches.get(p.input.touch.touch_id)).toBeNull();
  });

  it("fails: an address that isn't valid, or a lead that isn't enriched, is never prepared", async () => {
    const { a, id } = await enrichedLead();
    await inbox("ib_a");
    await contact(id, { verify: "catchall" });
    expect(await prepareOutboundTouch(storage, a, { now: NOW })).toEqual({
      ok: false,
      reason: "not_verified:catchall",
    });
    expect(await prepareOutboundTouch(storage, { ...a, state: "queued" }, { now: NOW })).toEqual({
      ok: false,
      reason: "not_enriched:queued",
    });
  });
});

describe("capacity is read from inboxes; breakers re-tested in the new flow", () => {
  it("passes: limit minus today's queued leads; tomorrow it's back", async () => {
    // Leads are stamped with the wall clock, so pin it to the test's day (not the real date).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { a } = await enrichedLead();
    await inbox("ib_a", "ok", 2);
    const [cap] = await inboxCapacity(storage, "UK", NOW);
    expect(cap?.daily_limit).toBeGreaterThan(0);
    await queuedLead("ib_a", cap?.daily_limit ?? 0);
    expect((await inboxCapacity(storage, "UK", NOW))[0]?.left_today).toBe(0);
    expect(await prepareOutboundTouch(storage, a, { now: NOW })).toEqual({
      ok: false,
      reason: "no_capacity",
    });
    const tomorrow = new Date(NOW.getTime() + 86_400_000);
    expect((await sendingInbox(storage, "UK", tomorrow))?.inbox_id).toBe("ib_a");
  });

  it("fails: a paused inbox (breaker trip) has no capacity and is never picked; send@1 still refuses it", async () => {
    const { a } = await enrichedLead();
    await inbox("ib_a", "paused");
    expect((await inboxCapacity(storage, "UK", NOW))[0]).toMatchObject({
      health: "paused",
      left_today: 0,
    });
    expect(await sendingInbox(storage, "UK", NOW)).toBeNull();
    expect(await prepareOutboundTouch(storage, a, { now: NOW })).toEqual({
      ok: false,
      reason: "no_capacity",
    });
  });
});

describe("reply agent", () => {
  async function reply(o: { id: string; body: string; at: Date; touchId?: string }) {
    const lead = `info@${DOMAIN}`;
    await storage.touches.add({
      touch_id: o.touchId ?? "tch_r1",
      opportunity_id: "opp_test",
      version: 1,
      node_run_id: null,
      business_id: BIZ,
      contact_id: null,
      channel_id: "cold_email",
      inbox_id: null,
      market: "UK",
      region: "ENG",
      arm_id: null,
      price_arm: null,
      holdout: false,
      basis: "corporate_b2b",
      compliance_pack: "uk@2",
      status: "sent",
      effect_key: null,
      dry_run: true,
      synthetic: false,
    });
    await storage.providerLeads.add({
      provider: "smartlead",
      touch_id: o.touchId ?? "tch_r1",
      campaign_id: "c1",
      lead_id: "l1",
      inbox_id: "ib_a",
      recipient: lead,
      recipient_hash: await sha(lead),
      recipient_domain: DOMAIN,
      business_id: BIZ,
      status: "sent",
      synthetic: false,
    });
    await storage.webhookEvents.firstSeen("smartlead", o.id, "EMAIL_REPLY", {
      event_type: "EMAIL_REPLY",
      to_email: lead,
      subject: "Re: your website",
      preview_text: o.body,
      time_replied: o.at.toISOString(),
    });
  }
  const sha = async (t: string) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))]
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("");
  const envAt = (now: Date, model: FakeModel): RealtimeEnv => ({
    storage,
    ctx: defaultContext(),
    now: () => now,
    synthetic: false,
    lane: "paid_own_use",
    run_id: "replies",
    model,
  });
  const suppress = () =>
    makeSuppressor({ storage, api: () => null, dryRun: async () => true, now: () => NOW });

  it("passes: a reply is classified on the next 5-minute tick (fake clock), once", async () => {
    await enrichedLead();
    await reply({ id: "ev1", body: "Sounds good, tell me more", at: NOW });
    const model = new FakeModel({
      handle_reply: () => JSON.stringify({ class: "positive", confidence: 0.9 }),
    });
    const tick = new Date(NOW.getTime() + 5 * 60_000);
    const r = await classifyReplies(envAt(tick, model), {
      since: new Date(NOW.getTime() - 86_400_000).toISOString(),
      suppress: suppress(),
    });
    expect(r).toMatchObject({ classified: 1, by_model: 1, late: 0 });
    expect(r.max_wait_minutes).toBeLessThanOrEqual(
      loadSendRulesConfig().reply.classify_within_minutes,
    );
    const again = await classifyReplies(envAt(tick, model), {
      since: new Date(NOW.getTime() - 86_400_000).toISOString(),
      suppress: suppress(),
    });
    expect(again.classified).toBe(0);
    expect(model.calls).toHaveLength(1);
  });

  it("fails: a reply left past 5 minutes is counted late", async () => {
    await enrichedLead();
    await reply({ id: "ev2", body: "Out of office until Monday", at: NOW });
    const r = await classifyReplies(
      envAt(new Date(NOW.getTime() + 11 * 60_000), new FakeModel({})),
      {
        since: new Date(NOW.getTime() - 86_400_000).toISOString(),
        suppress: suppress(),
      },
    );
    expect(r).toMatchObject({ classified: 1, by_rule: 1, late: 1 });
  });

  it("opt-out → suppression and the waiting lead is held at once", async () => {
    const { id } = await enrichedLead();
    await reply({ id: "ev3", body: "We'd rather you didn't write again", at: NOW });
    const model = new FakeModel({
      handle_reply: () => JSON.stringify({ class: "opt_out", confidence: 0.95 }),
    });
    const r = await classifyReplies(envAt(new Date(NOW.getTime() + 60_000), model), {
      since: new Date(NOW.getTime() - 86_400_000).toISOString(),
      suppress: suppress(),
    });
    expect(r.suppressed).toBe(1);
    const a = (await storage.campaignAllocations.forBusiness(id))[0];
    expect(a?.state).toBe("held");
    expect(await storage.suppressions.isSuppressed(`info@${DOMAIN}`)).toBe(true);
  });

  describe("review M2: a reply that can't be classified is never dropped", () => {
    const LEAD = `info@${DOMAIN}`;
    const LOOKBACK_DAYS = loadSendRulesConfig().reply.retry_lookback_days;
    /** What the replies job passes: the configured lookback from `now`. */
    const tickAt = (now: Date, model: Parameters<typeof envAt>[1]) =>
      classifyReplies(envAt(now, model), {
        since: new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000).toISOString(),
        suppress: suppress(),
      });
    /** A classifier behind the real spend gateway whose global day has no room: every call refused. */
    const refused = (inner: FakeModel) => {
      const full = structuredClone(infra);
      full.caps.global_per_day_gbp = 0;
      return new SpendGateway({ storage, infra: full, now: () => NOW }).model(
        inner,
      ) as unknown as FakeModel;
    };
    const cards = () => storage.decisions.list({ type: REPLY_REVIEW, limit: 100 });

    it("the job looks back long enough for a monthly budget to refill", () => {
      expect(LOOKBACK_DAYS).toBeGreaterThanOrEqual(31);
    });

    it("budget refused: the contact is suppressed pending review, one card opens, and the reply is classified once budget returns", async () => {
      await enrichedLead();
      // No rule matches this wording: only the model could call it an opt-out.
      await reply({ id: "evM2a", body: "We'd rather you didn't write again", at: NOW });
      const inner = new FakeModel({
        handle_reply: () => JSON.stringify({ class: "opt_out", confidence: 0.95 }),
      });
      const r1 = await tickAt(new Date(NOW.getTime() + 60_000), refused(inner));
      expect(r1).toMatchObject({ classified: 0, unclassified: 1, held_for_review: 1 });
      expect(inner.calls).toHaveLength(0); // refused before it ran: nothing spent
      // Not saved as classified: it will be retried.
      expect((await storage.replies.known(["smartlead:evM2a"])).size).toBe(0);
      // Suppressed now: no further email of any kind to them.
      expect(await storage.suppressions.isSuppressed(LEAD)).toBe(true);
      const [card] = await cards();
      expect(card).toMatchObject({ status: "open", safe_default: "wait_for_budget" });
      expect(card?.options.map((o) => o.key)).toEqual([
        "opt_out",
        "not_opt_out",
        "wait_for_budget",
      ]);
      // Next tick, still no budget: retried, but no second card and no second hold.
      const r2 = await tickAt(new Date(NOW.getTime() + 6 * 60_000), refused(inner));
      expect(r2).toMatchObject({ unclassified: 1, held_for_review: 0 });
      expect(await cards()).toHaveLength(1);
      // Ten days later (well past the old 2-day window) the budget has room: classified at last.
      const later = new Date(NOW.getTime() + 10 * 86_400_000);
      const r3 = await tickAt(later, inner);
      expect(r3).toMatchObject({ classified: 1, by_model: 1, suppressed: 1 });
      expect(inner.calls).toHaveLength(1);
      expect((await storage.replies.known(["smartlead:evM2a"])).size).toBe(1);
      // The card has nothing left to ask: the decisions sync closes it.
      await syncDecisions({ storage, cfg: infra, dcfg: loadDecisionsConfig(), now: () => later });
      expect((await cards())[0]?.status).toBe("superseded");
    });

    it("any classifier error: held the same way; once Archie classifies it on the card, it is never retried", async () => {
      await enrichedLead();
      await reply({ id: "evM2b", body: "Who is this from exactly?", at: NOW });
      const broken = new FakeModel({
        handle_reply: () => {
          throw new Error("upstream 529");
        },
      });
      const r1 = await tickAt(new Date(NOW.getTime() + 60_000), broken);
      expect(r1).toMatchObject({ unclassified: 1, held_for_review: 1 });
      expect(await storage.suppressions.isSuppressed(LEAD)).toBe(true);
      const [card] = await cards();
      expect(card?.context).toMatchObject({ failure: "model_error" });
      await decide(
        { storage, cfg: infra, dcfg: loadDecisionsConfig(), now: () => NOW },
        card?.id as string,
        "not_opt_out",
        "archie",
        {},
        { channel: "dashboard" },
      );
      const calls = broken.calls.length;
      const r2 = await tickAt(new Date(NOW.getTime() + 6 * 60_000), broken);
      expect(r2).toMatchObject({ unclassified: 0, held_for_review: 0 });
      expect(broken.calls.length).toBe(calls); // Archie's answer stands: no more model calls
      // The suppression list only grows: still suppressed (rule 14).
      expect(await storage.suppressions.isSuppressed(LEAD)).toBe(true);
    });

    it("a defaulted card keeps the automatic retries going", async () => {
      await enrichedLead();
      await reply({ id: "evM2c", body: "Hmm, maybe", at: NOW });
      const inner = new FakeModel({
        handle_reply: () => JSON.stringify({ class: "not_now", confidence: 0.9 }),
      });
      await tickAt(new Date(NOW.getTime() + 60_000), refused(inner));
      const [card] = await cards();
      await storage.decisions.close(card?.id as string, {
        status: "defaulted",
        chosen_option: "wait_for_budget",
        decided_by: "system",
      });
      const r = await tickAt(new Date(NOW.getTime() + 2 * 86_400_000), inner);
      expect(r).toMatchObject({ classified: 1, by_model: 1 });
    });

    it("the opt-out rules run on every reply, before and whatever the budget: no model, no card", async () => {
      await enrichedLead();
      await reply({ id: "evM2d", body: "Please unsubscribe me from this list", at: NOW });
      const inner = new FakeModel({});
      const r = await tickAt(new Date(NOW.getTime() + 60_000), refused(inner));
      expect(r).toMatchObject({ classified: 1, by_rule: 1, suppressed: 1, held_for_review: 0 });
      expect(inner.calls).toHaveLength(0);
      expect(await storage.suppressions.isSuppressed(LEAD)).toBe(true);
      expect(await cards()).toHaveLength(0);
    });
  });

  it("holdSuppressed holds approved, queued and enriched leads, and leaves sent ones alone", async () => {
    const { id, a } = await enrichedLead();
    expect(await holdSuppressed(storage, id, { source: "opt_out", at: NOW.toISOString() })).toBe(1);
    expect((await storage.campaignAllocations.forBusiness(id))[0]?.state).toBe("held");
    await storage.campaignAllocations.setState(a.opportunity_id, id, "sent", {
      reason: "t",
      actor: "test",
      at: NOW.toISOString(),
    });
    expect(await holdSuppressed(storage, id, { source: "opt_out", at: NOW.toISOString() })).toBe(0);
  });

  it("passes: an answer whose every sentence cites a verified fact", async () => {
    await seedBusiness();
    const model = new FakeModel({
      answer_reply: (req) => {
        const m = req.user.match(/- fact_id (\S+) \(key: "[^"]*"\): (.+)/);
        return JSON.stringify({ sentences: [{ text: m?.[2] ?? "", fact_ids: [m?.[1] ?? ""] }] });
      },
    });
    const r = await answerReplyNode(
      {
        business_id: BIZ,
        question: { subject: "Re", body: "How long have you known about us?" },
        as_of: NOW.toISOString(),
      },
      envAt(NOW, model),
    );
    expect(r.status === "done" && r.output.action).toBe("answer");
  });

  it("fails: an answer citing no fact (or a number no fact has) is blocked and goes to Archie", async () => {
    await seedBusiness();
    for (const sentence of [
      { text: "We have built 400 sites for heating firms.", fact_ids: [] },
      { text: "You were founded 40 years ago.", fact_ids: ["not-a-fact"] },
    ]) {
      const model = new FakeModel({
        answer_reply: () => JSON.stringify({ sentences: [sentence] }),
      });
      const r = await answerReplyNode(
        {
          business_id: BIZ,
          question: { subject: "Re", body: "Who are you?" },
          as_of: NOW.toISOString(),
        },
        envAt(NOW, model),
      );
      expect(r.status === "done" && r.output.action).toBe("to_archie");
    }
  });

  it("fails: a pricing question never reaches the model; it's Archie's", async () => {
    await seedBusiness();
    const model = new FakeModel({});
    const q = { subject: "Re", body: "Can you do a discount if we sign today?" };
    expect(isPricingException(q)).toBe(true);
    const r = await answerReplyNode(
      { business_id: BIZ, question: q, as_of: NOW.toISOString() },
      envAt(NOW, model),
    );
    expect(r.status === "done" && r.output).toEqual({
      action: "to_archie",
      why: "pricing exception: Archie decides",
    });
    expect(model.calls).toHaveLength(0);
    expect(isPricingException({ subject: "Re", body: "When could you start?" })).toBe(false);
  });

  it("positive → checkout for a priced ready offer, booking link when set, else Archie", () => {
    expect(positiveNextStep("web_build")).toEqual({
      kind: "checkout",
      offer_id: "web_build",
      price_gbp: 149,
    });
    expect(
      positiveNextStep("web_build", {
        cfg: {
          ...loadSendRulesConfig(),
          reply: { ...loadSendRulesConfig().reply, booking_url: "https://cal.example.com/archie" },
        },
      }),
    ).toEqual({ kind: "booking", url: "https://cal.example.com/archie" });
    expect(positiveNextStep("video").kind).toBe("to_archie");
    expect(positiveNextStep(null).kind).toBe("to_archie");
  });

  it("reply sending follows the ladder (D5): drafts at R0/D1, sends only from S2", () => {
    expect(["R0", "D1", "S2", "V3"].map((r) => replySendMode(r as never))).toEqual([
      "draft_only",
      "approve_each",
      "send_sampled",
      "send",
    ]);
  });
});

describe("customers: lifetime value and one cross-sell per 60 days", () => {
  const READY: OffersConfig = {
    ...loadOffersConfig(),
    offers: loadOffersConfig().offers.map((o) =>
      o.offer_id === "marketing" ? { ...o, fulfilment_ready: true } : o,
    ),
  };
  async function paid(id: string, amount: number, o: { test?: boolean; ref?: string } = {}) {
    await storage.touches.add({
      touch_id: `tch_paid_${o.ref ?? amount}`,
      opportunity_id: "opp_test",
      version: 1,
      node_run_id: null,
      business_id: id,
      contact_id: null,
      channel_id: "cold_email",
      inbox_id: null,
      market: "UK",
      region: "ENG",
      arm_id: null,
      price_arm: null,
      holdout: false,
      basis: "corporate_b2b",
      compliance_pack: "uk@2",
      status: "sent",
      effect_key: null,
      dry_run: false,
      synthetic: false,
      offer_id: "web_build",
    });
    await storage.sales.add({
      rail: "stripe",
      reference: `cs_${o.ref ?? amount}`,
      event: "paid",
      amount_gbp: amount,
      business_id: id,
      opportunity_id: "opp_test",
      version: 1,
      touch_id: `tch_paid_${o.ref ?? amount}`,
      price_arm: null,
      method: "offer_link",
      why: "test",
      test_mode: o.test ?? false,
      synthetic: false,
      at: NOW.toISOString(),
    });
  }

  it("crossSellAllowed: refused at day 59, allowed at day 60", () => {
    const last = NOW.toISOString();
    const at = (d: number) => new Date(NOW.getTime() + d * 86_400_000);
    expect(crossSellAllowed(last, at(59), 60).allowed).toBe(false);
    expect(crossSellAllowed(last, at(60), 60).allowed).toBe(true);
    expect(crossSellAllowed(null, NOW, 60).allowed).toBe(true);
  });

  it("lifetime value counts real live-mode payments only; offers bought come from the touch", async () => {
    const id = await seedBusiness();
    await seedTestOpportunity(storage);
    await paid(id, 149, { ref: "a" });
    await paid(id, 49, { ref: "b" });
    await paid(id, 999, { ref: "c", test: true });
    const acc = await customerAccount(storage, id, { now: NOW, offers: READY });
    expect(acc).toMatchObject({
      customer: true,
      lifetime_value_gbp: 198,
      payments: 2,
      offers_bought: ["web_build"],
    });
    expect(acc.cross_sell).toMatchObject({ allowed: true, offer_id: "marketing" });
  });

  it("fails: a second cross-sell inside 60 days is refused (day 59); day 60 is allowed", async () => {
    const id = await seedBusiness();
    await seedTestOpportunity(storage);
    await paid(id, 149);
    const first = await recordCrossSell(
      storage,
      { business_id: id, offer_id: "marketing", touch_id: null, synthetic: false },
      { now: NOW, offers: READY },
    );
    expect(first.recorded).toBe(true);
    const day = (d: number) => new Date(NOW.getTime() + d * 86_400_000);
    const r59 = await recordCrossSell(
      storage,
      { business_id: id, offer_id: "marketing", touch_id: null, synthetic: false },
      { now: day(59), offers: READY },
    );
    expect(r59.recorded).toBe(false);
    expect(r59.why).toMatch(/one cross-sell per 60 days/);
    const r60 = await recordCrossSell(
      storage,
      { business_id: id, offer_id: "marketing", touch_id: null, synthetic: false },
      { now: day(60), offers: READY },
    );
    expect(r60.recorded).toBe(true);
  });

  it("fails: someone who hasn't paid is never cross-sold", async () => {
    const id = await seedBusiness();
    const r = await recordCrossSell(
      storage,
      { business_id: id, offer_id: "marketing", touch_id: null, synthetic: false },
      { now: NOW, offers: READY },
    );
    expect(r).toEqual({ recorded: false, why: "not a paying customer" });
  });
});

describe("origin bandit: 40/30/30 until 200 real sends per origin, then margin per £", () => {
  const Q = loadSendRulesConfig().queue;
  const row = (origin: string, sends: number, paid: number, cost: number) => ({
    origin,
    sends,
    paid_gbp: paid,
    cost_gbp: cost,
  });

  it("fails: with 199 sends in one origin the configured split stays", () => {
    const r = originShares(
      [row("icp", 300, 900, 100), row("signal", 199, 0, 100), row("local", 300, 100, 100)],
      Q,
    );
    expect(r.mode).toBe("configured");
    expect(r.shares).toEqual(Q.origin_split);
    expect(r.why).toContain("signal");
  });

  it("passes: at 200 sends each, the split follows margin per £ with a 10% floor", () => {
    // Margins: icp (900−100)/100 = 8, signal (300−100)/100 = 2, local (50−100)/100 = −0.5 → 0.
    // Shares: 0.1 + 0.7 × 8/10 = 0.66; 0.1 + 0.7 × 2/10 = 0.24; local keeps its 0.1 floor.
    const r = originShares(
      [row("icp", 200, 900, 100), row("signal", 250, 300, 100), row("local", 200, 50, 100)],
      Q,
    );
    expect(r.mode).toBe("bandit");
    expect(r.shares).toEqual({ icp: 0.66, signal: 0.24, local: 0.1 });
    expect(r.margin_per_gbp).toEqual({ icp: 8, signal: 2, local: -0.5 });
  });

  it("fails: no positive margin anywhere keeps the configured split", () => {
    const r = originShares(
      [row("icp", 200, 0, 10), row("signal", 200, 0, 10), row("local", 200, 0, 0)],
      Q,
    );
    expect(r.mode).toBe("configured");
    expect(r.shares).toEqual(Q.origin_split);
  });

  it("the ledger counts real sends, live sales and real spend by origin; synthetic, holdout and test rows don't count", async () => {
    const id = await seedBusiness();
    await seedTestOpportunity(storage);
    const touch = async (n: string, o: { synthetic?: boolean; holdout?: boolean } = {}) => {
      await storage.touches.add({
        touch_id: `tch_led_${n}`,
        opportunity_id: "opp_test",
        version: 1,
        node_run_id: null,
        business_id: id,
        contact_id: null,
        channel_id: "cold_email",
        inbox_id: null,
        market: "UK",
        region: "ENG",
        arm_id: null,
        price_arm: null,
        holdout: o.holdout ?? false,
        basis: "corporate_b2b",
        compliance_pack: "uk@2",
        status: "queued",
        effect_key: null,
        dry_run: false,
        synthetic: o.synthetic ?? false,
        origin: "icp",
      });
      await storage.touches.setStatus(`tch_led_${n}`, "sent", {
        sent_at: `2026-12-0${n}T09:00:00.000Z`,
      });
    };
    await touch("1");
    await touch("2", { synthetic: true });
    await touch("3", { holdout: true });
    const sale = async (ref: string, test: boolean) =>
      storage.sales.add({
        rail: "stripe",
        reference: ref,
        event: "paid",
        amount_gbp: 149,
        business_id: id,
        opportunity_id: "opp_test",
        version: 1,
        touch_id: "tch_led_1",
        price_arm: null,
        method: "offer_link",
        why: "test",
        test_mode: test,
        synthetic: false,
        at: NOW.toISOString(),
      });
    await sale("cs_live", false);
    await sale("cs_test", true);
    const cost = (n: string, amount: number, dry: boolean) =>
      storage.costEvents.add({
        event_id: `ce_led_${n}`,
        at: NOW.toISOString(),
        run_id: null,
        graph_id: null,
        graph_version: null,
        node_id: "verify_email",
        task_id: null,
        opportunity_id: "opp_test",
        revenue_path: null,
        shape_fingerprint: null,
        mode: "live",
        category: "tool",
        unit: "call",
        quantity: 1,
        unit_price_gbp: amount,
        amount_gbp: amount,
        price_table_version: "test",
        synthetic: false,
        dry_run: dry,
        business_id: id,
      } as never);
    await cost("a", 0.5, false);
    await cost("b", 9, true);
    const led = await storage.outboundAccounts.originLedger();
    expect(led.find((r) => r.origin === "icp")).toEqual({
      origin: "icp",
      sends: 1,
      paid_gbp: 149,
      cost_gbp: 0.5,
    });
    expect(led.find((r) => r.origin === "local")).toEqual({
      origin: "local",
      sends: 0,
      paid_gbp: 0,
      cost_gbp: 0,
    });
  });
});
