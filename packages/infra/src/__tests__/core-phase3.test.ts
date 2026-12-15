import {
  type InfraConfig,
  loadDecisionsConfig,
  loadInfraConfig,
  loadTelegramConfig,
  nightSafeDeadline,
  TELEGRAM_CLASSES,
  zonedDate,
} from "@ae/config";
import { telegramClassOf, telegramMayDecide } from "@ae/guardrails";
import {
  FakeModel,
  FakeTelegramApi,
  HttpTelegramApi,
  scrubTelegramToken,
  TelegramError,
} from "@ae/ports";
import type { DecisionRow, Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BudgetBook, LocalBudgetPort, MapKv } from "../budget.ts";
import { K, setKillSwitch } from "../controls.ts";
import { type DecisionDeps, decide, expireDecisions } from "../decisions.ts";
import { meteredModel } from "../metered-model.ts";
import {
  answerAsk,
  cut,
  decisionText,
  esc,
  handleTelegramUpdate,
  newCode,
  redact,
  type TelegramDeps,
  telegramTick,
} from "../telegram/index.ts";
import { createTicket, requestApproval } from "../tickets.ts";

/**
 * Core build Phase 3: Telegram approvals (Archie's decisions T1-T3, 2026-12-13).
 *
 * T1: saying no is always allowed; spend-only approvals up to £50; a FIRST campaign launch is
 * dashboard-only; a later send batch of a live campaign up to £50 AND 100 contacts; going live, spend
 * tiers, autonomy and every budget raise (even under £50) stay dashboard-only. Enforced in decide().
 * T2: Telegram has its own switch; /pause turns the kill switch on, /resume never turns sending on.
 * T3: quiet 22:00-07:00 London (urgent alerts still make a sound); a decision deadline that falls in
 * the night moves to 09:00 London.
 */

const cfg = loadTelegramConfig();
const dcfg = loadDecisionsConfig();
const infra: InfraConfig = loadInfraConfig();
const W = dcfg.night_deadlines;
const CHAT = "5550001";
const USER = "5550001";

let storage: Storage;
let api: FakeTelegramApi;
let clock: Date;
/** Moves the test clock; storage's own timestamps (alerts) follow it. */
const setClock = (d: Date) => {
  clock = d;
  vi.setSystemTime(d);
};
afterEach(() => {
  vi.useRealTimers();
});
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  storage = await openSqliteStorage(":memory:");
  api = new FakeTelegramApi();
  setClock(new Date("2026-12-14T07:30:00.000Z"));
  await storage.controls.set(K.telegram, true, "test");
});

const decisions = (): DecisionDeps => ({ storage, cfg: infra, dcfg, now: () => clock });
const deps = (o: Partial<TelegramDeps> = {}): TelegramDeps => ({
  storage,
  api,
  chatId: CHAT,
  userId: USER,
  dashboardUrl: "https://engine.example",
  decisions: decisions(),
  now: () => clock,
  ...o,
});
let nextUpdate = 1;
const press = (
  data: string,
  from = Number(USER),
  chat = { id: Number(CHAT), type: "private" },
) => ({
  update_id: nextUpdate++,
  callback_query: {
    id: `cq${nextUpdate}`,
    from: { id: from },
    message: { message_id: 1, chat },
    data,
  },
});
const text = (
  t: string,
  o: { from?: number; chat?: { id: number; type: string }; reply?: number } = {},
) => ({
  update_id: nextUpdate++,
  message: {
    message_id: nextUpdate,
    from: { id: o.from ?? Number(USER) },
    chat: o.chat ?? { id: Number(CHAT), type: "private" },
    text: t,
    ...(o.reply ? { reply_to_message: { message_id: o.reply } } : {}),
  },
});

/** A decision row for policy checks (no database needed). */
const row = (
  p: Omit<Partial<DecisionRow>, "type" | "options"> & { type: string; options: string[] },
): DecisionRow =>
  ({
    id: "dec_1",
    source_ref: "test:1",
    summary: "Test decision",
    money_at_stake_gbp: 10,
    money_kind: "estimated",
    recommended: p.options[0],
    safe_default: p.options[p.options.length - 1],
    deadline: "2026-12-20T12:00:00.000Z",
    context: {},
    status: "open",
    synthetic: false,
    created_at: "2026-12-14T12:00:00.000Z",
    ticket_id: null,
    ...p,
    options: p.options.map((key) => ({ key, label: key, effect: key })),
  }) as unknown as DecisionRow;

/** A storage stub with just what the send policy reads: plans and allocations. */
function outboundStub(o: { sent: string[]; campaigns: { id: string; n: number }[] }) {
  return {
    plans: {
      get: async () => ({
        plan_id: "p1",
        campaigns: o.campaigns.map((c) => ({ campaign_id: c.id, allocation: c.n })),
      }),
    },
    campaignAllocations: {
      forOpportunity: async (opp: string) =>
        o.sent.includes(opp)
          ? [{ state: "sent", synthetic: false }]
          : [{ state: "approved", synthetic: false }],
    },
    telegram: { approvals: { totalSince: async () => 0 } },
    tickets: { get: async () => null },
  } as unknown as Storage;
}

/** A campaign ticket awaiting Archie's approval, with its "ticket" decision. */
async function ticketAwaiting(cap: number, tag = "") {
  const t = await createTicket(
    { storage },
    {
      type: "campaign",
      title: "Test campaign",
      summary: "test",
      created_by: "archie",
      budget_cap_gbp: cap,
      subject_ref: `test:t${cap}${tag}`,
    },
  );
  await requestApproval({ storage, now: () => clock }, t.ticket_id, { actor: "test" });
  const x = (await storage.decisions.list({ type: "ticket", status: "open" })).find(
    (d) => d.source_ref === `ticket:${t.ticket_id}`,
  ) as DecisionRow;
  return { ticket: t, decision: x };
}

describe("T3: night deadlines move to 09:00 London", () => {
  it("a deadline at 23:30 London (winter) moves to 09:00 the next morning", () => {
    expect(nightSafeDeadline("2026-12-14T23:30:00.000Z", W)).toBe("2026-12-15T09:00:00.000Z");
  });
  it("a deadline at 02:00 London (summer) moves to 09:00 that morning", () => {
    // 01:00Z is 02:00 BST; 09:00 BST is 08:00Z.
    expect(nightSafeDeadline("2026-07-10T01:00:00.000Z", W)).toBe("2026-07-10T08:00:00.000Z");
  });
  it("deadlines outside the night are unchanged (21:59 and exactly 07:00)", () => {
    expect(nightSafeDeadline("2026-12-14T21:59:00.000Z", W)).toBe("2026-12-14T21:59:00.000Z");
    expect(nightSafeDeadline("2026-12-15T07:00:00.000Z", W)).toBe("2026-12-15T07:00:00.000Z");
  });
  it("across the March clock change (night in GMT, morning in BST)", () => {
    // Sat 28 Mar 2026 23:30 GMT → Sun 29 Mar 09:00 BST = 08:00Z.
    expect(nightSafeDeadline("2026-03-28T23:30:00.000Z", W)).toBe("2026-03-29T08:00:00.000Z");
  });
  it("across the October clock change (night in BST, morning in GMT)", () => {
    // Sat 24 Oct 2026 23:30 BST = 22:30Z → Sun 25 Oct 09:00 GMT = 09:00Z.
    expect(nightSafeDeadline("2026-10-24T22:30:00.000Z", W)).toBe("2026-10-25T09:00:00.000Z");
  });
  it("a decision whose deadline passed at 03:00 is not defaulted until 09:00", async () => {
    const x = await storage.decisions.open({
      type: "ticket",
      source_ref: "test:night",
      summary: "Night",
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        { key: "approve", label: "Approve", effect: "" },
        { key: "send_back", label: "Send back", effect: "" },
      ],
      recommended: "approve",
      safe_default: "send_back",
      deadline: "2026-12-15T03:00:00.000Z",
      context: {},
      synthetic: false,
    });
    setClock(new Date("2026-12-15T05:00:00.000Z"));
    expect(await expireDecisions(decisions())).toBe(0);
    expect((await storage.decisions.get(x.id))?.status).toBe("open");
    setClock(new Date("2026-12-15T09:00:00.000Z"));
    expect(await expireDecisions(decisions())).toBe(1);
    expect((await storage.decisions.get(x.id))?.status).toBe("defaulted");
  });
});

describe("T1: what Telegram may decide (the policy)", () => {
  it("every decision type in decisions.json is classified, with valid classes", () => {
    for (const type of Object.keys(dcfg.deadline_hours))
      expect(cfg.policy[type], type).toBeDefined();
    for (const opts of Object.values(cfg.policy))
      for (const c of Object.values(opts)) expect(TELEGRAM_CLASSES).toContain(c);
  });
  it("an unclassified option is dashboard-only, unless it is the safe default", () => {
    expect(telegramClassOf("brand_new_type", "go", "stop", cfg)).toBe("dashboard");
    expect(telegramClassOf("brand_new_type", "stop", "stop", cfg)).toBe("no");
  });
  it("going live, tiers, autonomy and every budget raise are dashboard-only", () => {
    for (const [t, o] of [
      ["spend_tier", "raise"],
      ["autonomy", "promote"],
      ["autonomy_promotion", "approve"],
      ["promotion", "promote"],
      ["ticket_budget", "top_up"],
      ["idea_budget", "approve_budget"],
      ["pool_topup", "record"],
      ["budget_split", "apply"],
      ["top_up_or_pause", "keep_running"],
      ["breaker", "resume"],
      ["opportunity_contract", "sign"],
    ] as const)
      expect(telegramClassOf(t, o, null, cfg), `${t}/${o}`).toBe("dashboard");
  });
  it("saying no is allowed at any amount", async () => {
    const x = row({
      type: "ticket_budget",
      options: ["top_up", "keep_blocked", "cancel"],
      money_at_stake_gbp: 5000,
    });
    expect((await telegramMayDecide(storage, x, "keep_blocked", cfg)).ok).toBe(true);
    expect((await telegramMayDecide(storage, x, "cancel", cfg)).ok).toBe(true);
  });
  it("a top-up is refused even under £50", async () => {
    const x = row({
      type: "ticket_budget",
      options: ["top_up", "keep_blocked"],
      money_at_stake_gbp: 5,
    });
    const v = await telegramMayDecide(storage, x, "top_up", cfg);
    expect(v.ok).toBe(false);
  });
  it("spend-only approvals are allowed up to £50 and refused above", async () => {
    const ok = row({
      type: "icp_research",
      options: ["research", "cancel"],
      money_at_stake_gbp: 50,
    });
    const over = row({
      type: "icp_research",
      options: ["research", "cancel"],
      money_at_stake_gbp: 50.01,
    });
    expect((await telegramMayDecide(storage, ok, "research", cfg)).ok).toBe(true);
    const v = await telegramMayDecide(storage, over, "research", cfg);
    expect(v.ok).toBe(false);
    expect(!v.ok && v.reason).toMatch(/above the £50.00/);
  });
  it("a ticket approval counts the ticket's cap, not only the money at stake", async () => {
    const { decision } = await ticketAwaiting(80);
    const x = { ...decision, money_at_stake_gbp: 1 };
    expect((await telegramMayDecide(storage, x, "approve", cfg)).ok).toBe(false);
    const small = await ticketAwaiting(20);
    expect((await telegramMayDecide(storage, small.decision, "approve", cfg)).ok).toBe(true);
  });
  it("review fix 7: a graph plan counts its own budget, not the estimate on the card", async () => {
    const plan = async (id: string, budget: number, worst: number | null) => {
      await storage.graphSpecs.add({
        graph_id: id,
        version: 1,
        parent_version: null,
        task_id: `task_${id}`,
        opportunity_id: null,
        hypothesis_id: null,
        spec: { budgetGbp: budget },
        content_hash: null,
        registry_version: null,
        compiled: null,
        lane: "open",
        worst_case_cost_gbp: worst,
        autonomy: "L0",
        shape_fingerprint: null,
        status: "ready",
        attempt: 1,
        synthetic: false,
        created_by: "planner",
      });
      return row({
        type: "graph_plan",
        options: ["approve", "edit", "reject"],
        money_at_stake_gbp: 2, // the plan's estimated value: small
        source_ref: `graph:${id}@1`,
        context: { graph_id: id, version: 1 },
      });
    };
    const big = await plan("g_big", 80, 10);
    const v = await telegramMayDecide(storage, big, "approve", cfg);
    expect(v.ok).toBe(false);
    expect(!v.ok && v.reason).toMatch(/£80.00 is above the £50.00/);
    const worst = await plan("g_worst", 10, 60);
    expect((await telegramMayDecide(storage, worst, "approve", cfg)).ok).toBe(false);
    const small = await plan("g_small", 30, 25);
    const ok = await telegramMayDecide(storage, small, "approve", cfg);
    expect(ok).toMatchObject({ ok: true, amount_gbp: 30 });
    // a plan that can't be found is dashboard-only; rejecting is always fine
    const gone = row({
      type: "graph_plan",
      options: ["approve", "edit", "reject"],
      money_at_stake_gbp: 1,
      source_ref: "graph:nope@1",
    });
    expect((await telegramMayDecide(storage, gone, "approve", cfg)).ok).toBe(false);
    expect((await telegramMayDecide(storage, big, "reject", cfg)).ok).toBe(true);
  });
  it("the first launch of a campaign is dashboard-only", async () => {
    const s = outboundStub({ sent: [], campaigns: [{ id: "cmp_aaaa", n: 10 }] });
    const x = row({
      type: "outbound_plan",
      options: ["approve", "reject"],
      money_at_stake_gbp: 5,
      context: { plan_id: "p1" },
    });
    const v = await telegramMayDecide(s, x, "approve", cfg);
    expect(v.ok).toBe(false);
    expect(!v.ok && v.reason).toMatch(/first launch/);
    expect((await telegramMayDecide(s, x, "reject", cfg)).ok).toBe(true);
  });
  it("a later batch of a live campaign is allowed up to £50 and 100 contacts", async () => {
    const live = (n: number) =>
      outboundStub({ sent: ["opp_cmp_aaaa"], campaigns: [{ id: "cmp_aaaa", n }] });
    const x = (gbp: number) =>
      row({
        type: "outbound_plan",
        options: ["approve", "reject"],
        money_at_stake_gbp: gbp,
        context: { plan_id: "p1" },
      });
    expect((await telegramMayDecide(live(100), x(50), "approve", cfg)).ok).toBe(true);
    expect((await telegramMayDecide(live(101), x(10), "approve", cfg)).ok).toBe(false);
    expect((await telegramMayDecide(live(100), x(50.5), "approve", cfg)).ok).toBe(false);
  });
  it("a plan mixing a live campaign with a new one is a first launch", async () => {
    const s = outboundStub({
      sent: ["opp_cmp_aaaa"],
      campaigns: [
        { id: "cmp_aaaa", n: 10 },
        { id: "cmp_bbbb", n: 10 },
      ],
    });
    const x = row({
      type: "outbound_plan",
      options: ["approve", "reject"],
      money_at_stake_gbp: 5,
      context: { plan_id: "p1" },
    });
    expect((await telegramMayDecide(s, x, "approve", cfg)).ok).toBe(false);
  });
  it("a draft in a live campaign may be approved; a one-off draft may not", async () => {
    const s = outboundStub({ sent: ["opp_live"], campaigns: [] });
    const inLive = row({
      type: "opportunity_draft",
      options: ["approve", "reject"],
      money_at_stake_gbp: 3,
      context: { opportunity: { opportunity_id: "opp_live" } },
    });
    const notLive = {
      ...inLive,
      context: { opportunity: { opportunity_id: "opp_new" } },
    } as DecisionRow;
    const oneOff = row({ type: "draft", options: ["approve", "reject"], money_at_stake_gbp: 3 });
    expect((await telegramMayDecide(s, inLive, "approve", cfg)).ok).toBe(true);
    expect((await telegramMayDecide(s, notLive, "approve", cfg)).ok).toBe(false);
    expect((await telegramMayDecide(s, oneOff, "approve", cfg)).ok).toBe(false);
    expect((await telegramMayDecide(s, oneOff, "reject", cfg)).ok).toBe(true);
  });
  it("decide() refuses a Telegram answer the policy refuses, and the dashboard can still decide it", async () => {
    const { decision } = await ticketAwaiting(80);
    await expect(
      decide(decisions(), decision.id, "approve", "archie", {}, { channel: "telegram" }),
    ).rejects.toThrow(/telegram_refused/);
    expect((await storage.decisions.get(decision.id))?.status).toBe("open");
    expect(await storage.ownerApprovals.list(10)).toEqual([]);
    const done = await decide(
      decisions(),
      decision.id,
      "approve",
      "archie",
      {},
      { channel: "dashboard" },
    );
    expect(done.status).toBe("decided");
  });
  it("decide() refuses edits from Telegram", async () => {
    const { decision } = await ticketAwaiting(10);
    await expect(
      decide(
        decisions(),
        decision.id,
        "approve",
        "archie",
        { edited_text: "x" },
        { channel: "telegram" },
      ),
    ).rejects.toThrow(/edits/);
  });
});

/** Sends the cards, then returns the code on the button labelled `label` of the decision's card. */
async function buttonFor(decisionId: string, label: string) {
  await telegramTick({ ...deps(), infra, sleep: async () => {} });
  const card =
    api.sent.find((m) => m.text.includes("ticket") && m.buttons?.flat().length) ?? api.sent[0];
  const codes = await storage.telegram.codes.forDecision(decisionId);
  const btn = card?.buttons?.flat().find((b) => b.text === label) as
    | { callback_data: string }
    | undefined;
  return { card, codes, code: btn?.callback_data ?? null };
}

describe("the webhook: who may press what", () => {
  it("approving a ticket from Telegram goes through the one decisions path", async () => {
    const { ticket, decision } = await ticketAwaiting(20);
    const { card, code } = await buttonFor(decision.id, "Approve");
    expect(code).toMatch(/^d:[A-Za-z0-9_-]{22}$/);
    expect(await handleTelegramUpdate(deps(), press(code as string))).toBe("decided:approve");
    const x = await storage.decisions.get(decision.id);
    expect(x?.status).toBe("decided");
    expect(x?.channel).toBe("telegram");
    expect(x?.approval_id).toBeTruthy();
    expect((await storage.tickets.get(ticket.ticket_id))?.status).toBe("approved");
    // The card's buttons are replaced by one line saying what happened.
    const edit = api.edits.find((e) => e.message_id === card?.message_id);
    expect(edit?.buttons?.flat()[0]?.text).toMatch(/Decided by archie \(telegram\) on telegram/);
    // Every press is answered.
    expect(api.answers.at(-1)?.text).toMatch(/Done/);
  });

  it("a second tap, a replayed update and a reused code do nothing", async () => {
    const { decision } = await ticketAwaiting(20);
    const { code } = await buttonFor(decision.id, "Approve");
    const u = press(code as string);
    expect(await handleTelegramUpdate(deps(), u)).toBe("decided:approve");
    expect(await handleTelegramUpdate(deps(), u)).toBe("duplicate");
    expect(await handleTelegramUpdate(deps(), press(code as string))).toBe("refused:code");
    expect((await storage.ownerApprovals.list(10)).length).toBe(1);
  });

  it("an unknown or expired code is refused, and the press is still answered", async () => {
    const { decision } = await ticketAwaiting(20);
    const { code } = await buttonFor(decision.id, "Approve");
    expect(await handleTelegramUpdate(deps(), press("d:nonsense"))).toBe("refused:code");
    setClock(new Date(clock.getTime() + 8 * 86_400_000));
    expect(await handleTelegramUpdate(deps(), press(code as string))).toBe("refused:code");
    expect(api.answers.length).toBe(2);
    expect((await storage.decisions.get(decision.id))?.status).not.toBe("decided");
  });

  it("a decision already decided on the dashboard can't be decided again", async () => {
    const { decision } = await ticketAwaiting(20);
    const { code } = await buttonFor(decision.id, "Approve");
    await decide(decisions(), decision.id, "send_back", "archie", {}, { channel: "dashboard" });
    expect(await handleTelegramUpdate(deps(), press(code as string))).toBe("refused:closed");
    expect((await storage.decisions.get(decision.id))?.chosen_option).toBe("send_back");
  });

  it("strangers, other chats and group chats are ignored, never answered", async () => {
    const { decision } = await ticketAwaiting(20);
    const { code } = await buttonFor(decision.id, "Approve");
    const answered = api.answers.length;
    const sent = api.sent.length;
    expect(await handleTelegramUpdate(deps(), press(code as string, 999))).toBe("ignored:stranger");
    expect(
      await handleTelegramUpdate(
        deps(),
        press(code as string, Number(USER), { id: 42, type: "private" }),
      ),
    ).toBe("ignored:stranger");
    expect(
      await handleTelegramUpdate(
        deps(),
        press(code as string, Number(USER), { id: Number(CHAT), type: "group" }),
      ),
    ).toBe("ignored:stranger");
    expect(await handleTelegramUpdate(deps(), text("/pause", { from: 999 }))).toBe(
      "ignored:stranger",
    );
    expect(api.answers.length).toBe(answered);
    expect(api.sent.length).toBe(sent);
    expect((await storage.decisions.get(decision.id))?.status).toBe("open");
    expect(await storage.controls.get(K.global)).not.toBe(true);
  });

  it("with no chat or user id configured, everything is refused", async () => {
    expect(await handleTelegramUpdate(deps({ chatId: null }), text("/pause"))).toBe(
      "ignored:stranger",
    );
    expect(await handleTelegramUpdate(deps({ userId: null }), text("/pause"))).toBe(
      "ignored:stranger",
    );
  });

  it("a card shows only the options Telegram may choose; the rest are dashboard-only", async () => {
    const { decision } = await ticketAwaiting(80);
    const { card } = await buttonFor(decision.id, "Approve");
    const labels = card?.buttons?.flat().map((b) => b.text) ?? [];
    expect(labels).not.toContain("Approve");
    expect(labels).toContain("Ask");
    expect(labels).toContain("Open on dashboard");
    expect(card?.text).toMatch(/Dashboard only: Approve/);
  });

  it("with Telegram switched off, nothing is sent and buttons don't decide", async () => {
    const { decision } = await ticketAwaiting(20);
    const { code } = await buttonFor(decision.id, "Approve");
    await storage.controls.set(K.telegram, false, "test");
    expect(await handleTelegramUpdate(deps(), press(code as string))).toBe("ignored:off");
    expect((await storage.decisions.get(decision.id))?.status).toBe("open");
    expect((await telegramTick({ ...deps(), infra })).skipped).toBe("off");
  });
});

describe("commands", () => {
  it("/pause turns the global kill switch on", async () => {
    await setKillSwitch(storage, "global", false, "test");
    expect(await handleTelegramUpdate(deps(), text("/pause"))).toBe("command:pause");
    expect(await storage.controls.get(K.global)).toBe(true);
  });
  it("/resume un-pauses the queue only: the kill switch and dry run are unchanged", async () => {
    await setKillSwitch(storage, "global", true, "test");
    await storage.controls.set(K.queuePaused, true, "test");
    expect(await handleTelegramUpdate(deps(), text("/resume"))).toBe("command:resume");
    expect(await storage.controls.get(K.queuePaused)).toBe(false);
    expect(await storage.controls.get(K.global)).toBe(true);
    expect(api.sent.at(-1)?.text).toMatch(/still OFF/);
  });
  it("/test opens one £0 test ticket whose card Telegram may approve", async () => {
    expect(await handleTelegramUpdate(deps(), text("/test"))).toBe("command:test");
    expect(await handleTelegramUpdate(deps(), text("/test"))).toBe("command:test");
    const open = await storage.decisions.list({ type: "ticket", status: "open" });
    expect(open.length).toBe(1);
    const x = open[0] as DecisionRow;
    expect(x.money_at_stake_gbp).toBe(0);
    expect((await telegramMayDecide(storage, x, "approve", cfg)).ok).toBe(true);
  });
  it("/status, /pending, /spend and /help answer without changing anything", async () => {
    for (const c of ["/status", "/pending", "/spend", "/help"])
      expect(await handleTelegramUpdate(deps(), text(c))).toMatch(/^(command|answered):/);
    expect(api.sent.length).toBe(4);
  });
});

describe("the sender: cards, alerts, digest, quiet hours, rate limits", () => {
  it("sends each new card once, however often the cron runs", async () => {
    await ticketAwaiting(20);
    await telegramTick({ ...deps(), infra, sleep: async () => {} });
    await telegramTick({ ...deps(), infra, sleep: async () => {} });
    expect(api.sent.filter((m) => m.buttons).length).toBe(1);
  });
  it("at night cards are silent, urgent alerts still make a sound", async () => {
    setClock(new Date("2026-12-14T23:30:00.000Z"));
    await ticketAwaiting(20);
    await storage.alerts.raise("spend_cap", "Global cap hit", {});
    await storage.alerts.raise("drift", "Something drifted", {});
    await telegramTick({ ...deps(), infra, now: () => clock, sleep: async () => {} });
    const urgent = api.sent.find((m) => m.text.includes("spend cap"));
    const drift = api.sent.find((m) => m.text.includes("drift"));
    const card = api.sent.find((m) => m.buttons);
    expect(urgent?.disable_notification).toBeUndefined();
    expect(drift?.disable_notification).toBe(true);
    expect(card?.disable_notification).toBe(true);
  });
  it("in the day, everything makes a sound", async () => {
    await ticketAwaiting(20);
    await telegramTick({ ...deps(), infra, sleep: async () => {} });
    expect(api.sent.every((m) => !m.disable_notification)).toBe(true);
  });
  it("the digest goes once per London date at 08:00, on both sides of the clock change", async () => {
    // Summer (BST): 08:00 London is 07:00Z.
    for (const [iso, sent] of [
      ["2026-03-30T06:55:00.000Z", false],
      ["2026-03-30T07:00:00.000Z", true],
      ["2026-03-30T07:05:00.000Z", false],
      // Winter (GMT): 08:00 London is 08:00Z.
      ["2026-11-02T07:55:00.000Z", false],
      ["2026-11-02T08:00:00.000Z", true],
      ["2026-11-02T08:05:00.000Z", false],
    ] as const) {
      setClock(new Date(iso));
      const r = await telegramTick({ ...deps(), infra, now: () => clock, sleep: async () => {} });
      expect(r.digest, iso).toBe(sent);
    }
    expect((await storage.telegram.messages.list({ kind: "digest" })).map((m) => m.ref)).toEqual([
      "2026-03-30",
      "2026-11-02",
    ]);
    expect(zonedDate(new Date("2026-03-30T23:30:00.000Z"), "Europe/London")).toBe("2026-03-31");
  });
  it("inbox events set aside yesterday appear in the digest only: count, event ids, last error", async () => {
    setClock(new Date("2026-12-15T08:00:00.000Z"));
    const at = "2026-12-14T12:00:00.000Z";
    for (const id of ["ev_a", "ev_b"]) {
      await storage.deptEvents.record({
        event_id: id,
        department: "outbound",
        source: "smartlead",
        source_id: id,
        kind: "reply_received",
        untrusted: true,
        at,
      });
      await storage.deptEvents.claim("outbound", `dr_${id}`, 1, at, at);
      await storage.deptRuns.start({
        run_id: `dr_${id}`,
        department: "outbound",
        event_ids: [id],
        spec_hash: "x",
        at,
      });
      await storage.deptRuns.finish(`dr_${id}`, "failed", at, "Error: provider timed out");
      await storage.deptEvents.release(`dr_${id}`, at);
      await storage.deptEvents.failExhausted("outbound", 1, at, at);
    }
    await telegramTick({ ...deps(), infra, now: () => clock, sleep: async () => {} });
    // One message (the digest), nothing per failure.
    expect(api.sent).toHaveLength(1);
    const digest = api.sent[0]?.text ?? "";
    expect(digest).toContain("Set aside in department inboxes: <b>2</b>");
    expect(digest).toContain("ev_a");
    expect(digest).toContain("ev_b");
    expect(digest).toContain("provider timed out");
  });
  it("at most one message a second and 20 a tick", async () => {
    for (let i = 0; i < 25; i++) await storage.alerts.raise("drift", `Alert ${i}`, {});
    const waits: number[] = [];
    const r = await telegramTick({
      ...deps(),
      infra,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(api.sent.length).toBe(20);
    expect(r.stopped).toBe("per_tick");
    expect(waits.length).toBe(19);
    expect(waits.every((w) => w >= 1000)).toBe(true);
  });
  it("a 429 stops the tick and waits Telegram's retry_after", async () => {
    await storage.alerts.raise("drift", "one", {});
    await storage.alerts.raise("drift", "two", {});
    api.failNext.push(new TelegramError("sendMessage", "rate_limited", "429", 429, 30));
    const r = await telegramTick({ ...deps(), infra, sleep: async () => {} });
    expect(r.stopped).toBe("rate_limited");
    expect(api.sent.length).toBe(0);
    setClock(new Date(clock.getTime() + 10_000));
    expect((await telegramTick({ ...deps(), infra, sleep: async () => {} })).skipped).toBe(
      "backoff",
    );
    setClock(new Date(clock.getTime() + 25_000));
    await telegramTick({ ...deps(), infra, sleep: async () => {} });
    expect(api.sent.length).toBe(2);
  });
  it("a card decided on the dashboard loses its buttons on the next tick", async () => {
    const { decision } = await ticketAwaiting(20);
    await telegramTick({ ...deps(), infra, sleep: async () => {} });
    await decide(decisions(), decision.id, "approve", "archie", {}, { channel: "dashboard" });
    const r = await telegramTick({ ...deps(), infra, sleep: async () => {} });
    expect(r.closed).toBe(1);
    expect(api.edits.length).toBe(1);
    expect((await storage.telegram.codes.forDecision(decision.id)).every((c) => c.used_at)).toBe(
      true,
    );
  });
});

describe("formatting and personal details", () => {
  it("escapes HTML and removes emails and phone numbers", () => {
    expect(esc("<b>&</b>")).toBe("&lt;b&gt;&amp;&lt;/b&gt;");
    const s = redact(
      "Call jane.doe@acme.co.uk or +44 7700 900123 or 0161 496 0000; £1234.56 in 2026",
    );
    expect(s).not.toMatch(/@|7700|496 0000/);
    expect(s).toContain("£1234.56");
    expect(s).toContain("2026");
  });
  it("a card never carries an email address, and stays under Telegram's limit", () => {
    const x = row({
      type: "ticket",
      options: ["approve", "send_back"],
      summary: `Reply from bob@example.com <script> ${"long ".repeat(2000)}`,
    });
    const t = decisionText(x, {
      deadline: x.deadline,
      dashboard: "https://e.x",
      cfg,
      telegramOptions: ["send_back"],
    });
    expect(t).not.toContain("bob@example.com");
    expect(t).not.toContain("<script>");
    expect(t.length).toBeLessThanOrEqual(cfg.send.max_chars);
    expect(t.length).toBeLessThan(4096);
  });
  it("cutting never leaves a tag open", () => {
    const t = cut(`<b>${"x".repeat(5000)}</b>`, 300, null);
    expect(t.length).toBeLessThanOrEqual(300);
    expect(t).toContain("</b>");
  });
});

describe("the Bot API port", () => {
  const TOKEN = "123456789:AAH_planted-token-value-0123456789abcd";
  it("never puts the token in an error, even when Telegram's text includes it", async () => {
    const tg = new HttpTelegramApi({
      token: TOKEN,
      timeoutMs: 1000,
      retries: 0,
      fetch: (async (url: string) =>
        new Response(
          JSON.stringify({ ok: false, error_code: 400, description: `bad request at ${url}` }),
          {
            status: 400,
          },
        )) as unknown as typeof fetch,
    });
    const e = (await tg
      .sendMessage({ chat_id: 1, text: "x" })
      .catch((x: unknown) => x)) as TelegramError;
    expect(e).toBeInstanceOf(TelegramError);
    expect(e.reason).toBe("refused");
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).not.toContain("AAH_planted");
    expect(scrubTelegramToken(`x ${TOKEN} y`, null)).not.toContain(TOKEN);
  });
  it("retries a server error with backoff and sits out a short 429", async () => {
    const replies = [
      new Response("oops", { status: 502 }),
      new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 2 } }), {
        status: 429,
      }),
      new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { status: 200 }),
    ];
    const waits: number[] = [];
    const tg = new HttpTelegramApi({
      token: TOKEN,
      timeoutMs: 1000,
      retries: 3,
      fetch: (async () => replies.shift()) as unknown as typeof fetch,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect((await tg.sendMessage({ chat_id: 1, text: "x" })).message_id).toBe(7);
    expect(waits).toContain(2000);
  });
  it("a long 429 goes back to the caller (which stops the tick)", async () => {
    const tg = new HttpTelegramApi({
      token: TOKEN,
      timeoutMs: 1000,
      retries: 3,
      fetch: (async () =>
        new Response(
          JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 60 } }),
          {
            status: 429,
          },
        )) as unknown as typeof fetch,
      sleep: async () => {},
    });
    const e = (await tg
      .sendMessage({ chat_id: 1, text: "x" })
      .catch((x: unknown) => x)) as TelegramError;
    expect(e.reason).toBe("rate_limited");
    expect(e.retryAfterS).toBe(60);
  });
  it("a planted token never reaches the database through a failed send", async () => {
    const tg = new HttpTelegramApi({
      token: TOKEN,
      timeoutMs: 1000,
      retries: 0,
      fetch: (async (url: string) =>
        new Response(
          JSON.stringify({ ok: false, error_code: 400, description: `can't parse ${url}` }),
          {
            status: 400,
          },
        )) as unknown as typeof fetch,
    });
    await storage.alerts.raise("drift", "x", {});
    await telegramTick({ ...deps({ api: tg }), infra, sleep: async () => {} });
    const failed = await storage.telegram.messages.list({ status: "failed" });
    expect(failed.length).toBe(1);
    const dump = JSON.stringify([
      failed,
      await storage.alerts.list({ limit: 100 }),
      await storage.controls.get("telegram:wait_until"),
    ]);
    expect(dump).not.toContain("AAH_planted");
  });
});

describe("Ask", () => {
  async function askAbout(cap: number) {
    const { ticket, decision } = await ticketAwaiting(cap);
    await buttonFor(decision.id, "Approve");
    const ask = (await storage.telegram.codes.forDecision(decision.id)).find(
      (c) => c.option === "__ask",
    );
    expect(await handleTelegramUpdate(deps(), press(ask?.code as string))).toBe("ask:prompted");
    const prompt = api.sent.at(-1) as { message_id: number; force_reply_placeholder?: string };
    expect(prompt.force_reply_placeholder).toBe("Your question");
    expect(
      await handleTelegramUpdate(
        deps(),
        text("What will this cost?", { reply: prompt.message_id }),
      ),
    ).toBe("ask:asked");
    return { ticket, prompt };
  }
  it("a reply becomes a question on the ticket and gets a metered answer, stamped with ticket and agent", async () => {
    const { ticket, prompt } = await askAbout(20);
    // The raw client: the spend gateway inside answerAsk holds, meters and settles it.
    const model = new FakeModel({ telegram_ask: () => "About £2 a day, within the cap." });
    const r = await answerAsk(
      {
        storage,
        api,
        chatId: CHAT,
        infra,
        model,
        budget: new LocalBudgetPort(new BudgetBook(new MapKv())),
        now: () => clock,
      },
      prompt.message_id,
    );
    expect(r).toBe("answered");
    const events = await storage.tickets.events(ticket.ticket_id);
    expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(["question", "answer"]));
    expect(api.sent.at(-1)?.text).toContain("About £2 a day");
    const cost = (await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).find(
      (c) => c.step_id === "telegram_ask",
    );
    expect(cost?.ticket_id).toBe(ticket.ticket_id);
    expect(cost?.agent).toBe("researcher");
  });
  it("with no room in the ticket's budget: 'can't answer: budget', nothing is spent, queue runs on", async () => {
    const { prompt } = await askAbout(0.000001);
    const model = new FakeModel({ telegram_ask: () => "never" });
    const r = await answerAsk(
      {
        storage,
        api,
        chatId: CHAT,
        infra,
        model,
        budget: new LocalBudgetPort(new BudgetBook(new MapKv())),
        now: () => clock,
      },
      prompt.message_id,
    );
    expect(r).toBe("refused");
    expect(model.calls).toHaveLength(0);
    expect(api.sent.at(-1)?.text).toMatch(/Can't answer: budget/);
    expect(await storage.controls.get(K.budgetPaused)).not.toBe(true);
  });
  it("with no room in the global cap: 'can't answer: budget', nothing is spent, and the full shared cap pauses the queue (guardrail 6)", async () => {
    const { prompt } = await askAbout(20);
    const model = new FakeModel({ telegram_ask: () => "never" });
    const full = new LocalBudgetPort(new BudgetBook(new MapKv()));
    const r = await answerAsk(
      {
        storage,
        api,
        chatId: CHAT,
        infra: { ...infra, caps: { ...infra.caps, global_per_day_gbp: 0 } },
        model,
        budget: full,
        now: () => clock,
      },
      prompt.message_id,
    );
    expect(r).toBe("refused");
    expect(api.sent.at(-1)?.text).toMatch(/Can't answer: budget/);
    expect((await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).length).toBe(
      0,
    );
    expect(model.calls).toHaveLength(0);
    expect(await storage.controls.get(K.budgetPaused)).toBe(true);
  });
});

describe("follow-up 3: a rolling 24-hour cap on what Telegram approves (£100, assumed)", () => {
  const tg = (id: string, option = "approve") =>
    decide(decisions(), id, option, "archie (telegram)", {}, { channel: "telegram" });

  it("the cap is config, £100 over 24 hours, and labelled assumed (rule 23)", () => {
    expect(cfg.rolling_24h).toEqual({ max_gbp: 100, window_hours: 24, assumed: true });
  });

  it("approvals add up; the one that would pass £100 goes to the dashboard, and saying no still works", async () => {
    const a = await ticketAwaiting(40);
    const b = await ticketAwaiting(45);
    const c = await ticketAwaiting(30);
    await tg(a.decision.id);
    await tg(b.decision.id); // £85 so far
    const v = await telegramMayDecide(storage, c.decision, "approve", cfg, clock);
    expect(v).toMatchObject({ ok: false });
    expect(v.ok ? "" : v.reason).toMatch(
      /£85\.00 in the last 24 hours.*£100\.00 total \(assumed\)/,
    );
    await expect(tg(c.decision.id)).rejects.toThrow(/telegram_refused/);
    expect((await storage.decisions.get(c.decision.id))?.status).toBe("open");
    // Saying no is never capped and adds nothing.
    await tg(c.decision.id, "send_back");
    expect((await storage.decisions.get(c.decision.id))?.chosen_option).toBe("send_back");
    expect(await storage.telegram.approvals.totalSince("2000-01-01T00:00:00.000Z")).toBe(85);
  });

  it("the dashboard is never capped by it", async () => {
    const a = await ticketAwaiting(50);
    const b = await ticketAwaiting(50, "b");
    const c = await ticketAwaiting(10);
    await tg(a.decision.id);
    await tg(b.decision.id); // £100: the cap exactly (allowed)
    await expect(tg(c.decision.id)).rejects.toThrow(/telegram_refused/);
    await decide(decisions(), c.decision.id, "approve", "archie", {}, { channel: "dashboard" });
    expect((await storage.decisions.get(c.decision.id))?.status).toBe("decided");
  });

  it("it is rolling: an approval drops out after 24 hours, not at midnight", async () => {
    const a = await ticketAwaiting(50);
    const b = await ticketAwaiting(50, "b");
    await tg(a.decision.id);
    setClock(new Date(clock.getTime() + 2 * 3_600_000)); // 09:30Z
    await tg(b.decision.id);
    const c = await ticketAwaiting(20);
    // Next day 07:29Z: the first is still inside the window.
    setClock(new Date("2026-12-15T07:29:00.000Z"));
    await expect(tg(c.decision.id)).rejects.toThrow(/telegram_refused/);
    // 07:31Z: the first (07:30Z yesterday) has dropped out; £50 used, £20 fits.
    setClock(new Date("2026-12-15T07:31:00.000Z"));
    await tg(c.decision.id);
    expect((await storage.decisions.get(c.decision.id))?.status).toBe("decided");
  });

  it("two approvals at the same moment can't both squeeze under the cap (one statement, compare-and-set)", async () => {
    const at = clock.toISOString();
    const since = new Date(clock.getTime() - 86_400_000).toISOString();
    const hold = (id: string) =>
      storage.telegram.approvals.reserve({
        decision_id: id,
        option: "approve",
        class: "spend",
        amount_gbp: 60,
        at,
        since,
        max_gbp: 100,
      });
    const results = await Promise.all([hold("dec_a"), hold("dec_b"), hold("dec_c")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await storage.telegram.approvals.totalSince(since)).toBe(60);
  });

  it("an approval that loses the race to another decider doesn't count against the cap", async () => {
    const a = await ticketAwaiting(40);
    // Someone else decides it between the policy check and the close: simulate by closing first.
    const real = storage.decisions.close.bind(storage.decisions);
    storage.decisions.close = (async () => false) as typeof storage.decisions.close;
    await expect(tg(a.decision.id)).rejects.toThrow(/already_decided/);
    storage.decisions.close = real;
    expect(await storage.telegram.approvals.totalSince("2000-01-01T00:00:00.000Z")).toBe(0);
  });

  it("a button pressed after the cap is reached is refused with the reason; the card offers no approve after it", async () => {
    const a = await ticketAwaiting(50);
    const b = await ticketAwaiting(50, "b");
    await tg(a.decision.id);
    await tg(b.decision.id);
    const c = await ticketAwaiting(5);
    await telegramTick({ ...deps(), infra, sleep: async () => {} });
    // The card for c is sent without an Approve button (no code is made for it) ...
    const codes = await storage.telegram.codes.forDecision(c.decision.id);
    expect(codes.map((k) => k.option)).not.toContain("approve");
    expect(codes.map((k) => k.option)).toEqual(expect.arrayContaining(["send_back", "cancel"]));
    // ... and a button made before the cap was hit is refused at press time, with the reason.
    const { code } = await (async () => {
      const k = newCode("d");
      await storage.telegram.codes.add([
        {
          code: k,
          decision_id: c.decision.id,
          option: "approve",
          created_at: clock.toISOString(),
          expires_at: new Date(clock.getTime() + 86_400_000).toISOString(),
        },
      ]);
      return { code: k };
    })();
    expect(await handleTelegramUpdate(deps(), press(code))).toBe("refused:policy");
    expect(api.answers.at(-1)?.text).toMatch(/£100\.00 total/);
    expect((await storage.decisions.get(c.decision.id))?.status).toBe("open");
  });

  it("/spend shows the rolling total", async () => {
    const a = await ticketAwaiting(30);
    await tg(a.decision.id);
    await handleTelegramUpdate(deps(), text("/spend"));
    expect(api.sent.at(-1)?.text).toMatch(
      /Approved from Telegram, last 24h: £30\.00 of £100\.00 \(assumed\)/,
    );
  });
});
