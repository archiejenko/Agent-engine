import type { GateCriterion } from "@ae/agent-runner";
import {
  loadDecisionsConfig,
  loadInfraConfig,
  loadTelegramConfig,
  nightSafeDeadline,
} from "@ae/config";
import { telegramClassOf, telegramMayDecide } from "@ae/guardrails";
import {
  answerAsk,
  BudgetBook,
  createTicket,
  type DecisionDeps,
  decisionText,
  expireDecisions,
  K,
  LocalBudgetPort,
  MapKv,
  requestApproval,
  setKillSwitch,
  telegramTick,
} from "@ae/infra";
import { FakeModel, FakeTelegramApi, HttpTelegramApi, TelegramError } from "@ae/ports";
import type { DecisionRow, Storage } from "@ae/storage";
import { migrate, rollback } from "@ae/storage";
import {
  loadDownMigrations,
  loadMigrations,
  migrationsDirFor,
  migrationsDownDirFor,
} from "@ae/storage/migrations-fs";
import { openSqliteStorage, sqliteDriver } from "@ae/storage/sqlite";
import { createApp } from "../app.ts";

/**
 * Core build Phase 3 gate: Telegram approvals (brain/build-reports/core-phase3-telegram-plan.md, with
 * Archie's decisions T1-T3 of 2026-12-13). Everything runs against the FAKE Telegram client and scratch
 * SQLite databases, through the real webhook route (secret header and all). Nothing reaches Telegram.
 * `pnpm gate:core --phase 3` → docs/gates/core-phase3.md.
 */
export async function runCorePhase3Gate(storage: Storage, _root: string) {
  const pass = (ok: boolean) => (ok ? "passed (synthetic)" : "failed") as GateCriterion["status"];
  const cfg = loadTelegramConfig();
  const dcfg = loadDecisionsConfig();
  const infra = loadInfraConfig();
  const SECRET = "gate_secret-123";
  const CHAT = "424242";
  let clock = new Date("2026-12-14T07:30:00.000Z");
  const decisions = (s: Storage): DecisionDeps => ({
    storage: s,
    cfg: infra,
    dcfg,
    now: () => clock,
  });
  const api = new FakeTelegramApi();
  await storage.controls.set(K.telegram, true, "gate");
  const app = createApp({
    runtime: "node",
    storage: () => storage,
    telegram: {
      secret: SECRET,
      api,
      chatId: CHAT,
      userId: CHAT,
      dashboardUrl: "https://engine.example",
      // The gate's fake clock: codes and deadlines it issues are checked by the same clock, not today's
      // date (they expired for real on 2026-12-21, 7 days after the gate clock's 2026-12-14).
      now: () => clock,
    },
  });
  let uid = 1;
  const post = async (update: unknown, secret: string | null = SECRET) =>
    (
      await app.request("/webhooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(secret !== null ? { "X-Telegram-Bot-Api-Secret-Token": secret } : {}),
        },
        body: JSON.stringify(update),
      })
    ).status;
  const press = (
    code: string,
    o: { from?: number; chat?: number; type?: string; id?: number } = {},
  ) => ({
    update_id: o.id ?? uid++,
    callback_query: {
      id: `cq${uid}`,
      from: { id: o.from ?? Number(CHAT) },
      message: { message_id: 1, chat: { id: o.chat ?? Number(CHAT), type: o.type ?? "private" } },
      data: code,
    },
  });
  const say = (text: string, reply?: number) => ({
    update_id: uid++,
    message: {
      message_id: uid,
      from: { id: Number(CHAT) },
      chat: { id: Number(CHAT), type: "private" },
      text,
      ...(reply ? { reply_to_message: { message_id: reply } } : {}),
    },
  });
  const outcome = async (id: number) => (await storage.telegram.updates.get(id))?.outcome ?? "none";
  async function campaignTicket(cap: number, subject: string) {
    const t = await createTicket(
      { storage },
      {
        type: "campaign",
        title: `Gate ${subject}`,
        summary: "gate",
        created_by: "archie",
        budget_cap_gbp: cap,
        subject_ref: subject,
      },
    );
    await requestApproval({ storage, now: () => clock }, t.ticket_id, { actor: "gate" });
    const x = (await storage.decisions.list({ type: "ticket", status: "open" })).find(
      (d) => d.source_ref === `ticket:${t.ticket_id}`,
    ) as DecisionRow;
    return { t, x };
  }
  const tick = () =>
    telegramTick({
      storage,
      api,
      chatId: CHAT,
      userId: CHAT,
      dashboardUrl: "https://engine.example",
      decisions: decisions(storage),
      infra,
      now: () => clock,
      sleep: async () => {},
    });
  const codeFor = async (id: string, option: string) =>
    (await storage.telegram.codes.forDecision(id)).find((c) => c.option === option)?.code ?? "";

  // 1. End to end: a test campaign ticket approved from a (fake) Telegram update, seen on the dashboard API.
  const { t: tk, x: dx } = await campaignTicket(20, "gate:telegram-e2e");
  await tick();
  const card = api.sent.find((m) => m.buttons?.flat().some((b) => b.text === "Approve"));
  const approveCode = await codeFor(dx.id, "approve");
  const e2eUpdate = press(approveCode);
  const e2eStatus = await post(e2eUpdate);
  const viaApi = (await (await app.request(`/api/tickets/${tk.ticket_id}`)).json()) as {
    ticket: { status: string };
    decision: { status: string; channel: string; approval_id: string | null };
  };
  const removed = api.edits.find((e) => e.message_id === card?.message_id);

  // 2. Webhook refusals: each does nothing.
  const { x: dy } = await campaignTicket(20, "gate:telegram-refusals");
  await tick();
  const yCode = await codeFor(dy.id, "approve");
  const refusals = {
    noSecret: await post(press(yCode), null),
    wrongSecret: await post(press(yCode), "wrong"),
  };
  const stranger = press(yCode, { from: 999 });
  const otherChat = press(yCode, { chat: 77 });
  const group = press(yCode, { type: "group" });
  const unknown = press("d:not-a-real-code-0000000");
  for (const u of [stranger, otherChat, group, unknown]) await post(u);
  const replayStatus = await post(e2eUpdate);
  const reused = press(approveCode);
  await post(reused);
  // An old card's code: issued 8 days before the gate clock, so past its 7-day life. (From the gate
  // clock, not Date.now(): the webhook now judges codes by the gate clock too.)
  const old = new Date(clock.getTime() - 8 * 86_400_000);
  await storage.telegram.codes.add([
    {
      code: "d:gate-expired-code-0000000",
      decision_id: dy.id,
      option: "approve",
      created_at: old.toISOString(),
      expires_at: new Date(old.getTime() + cfg.code_ttl_days * 86_400_000).toISOString(),
    },
  ]);
  const expired = press("d:gate-expired-code-0000000");
  await post(expired);
  const refusalOutcomes = [
    await outcome(stranger.update_id),
    await outcome(otherChat.update_id),
    await outcome(group.update_id),
    await outcome(unknown.update_id),
    await outcome(reused.update_id),
    await outcome(expired.update_id),
  ];
  const yAfter = await storage.decisions.get(dy.id);
  const approvals = await storage.ownerApprovals.list(100);

  // 3. The policy (T1).
  const row = (
    type: string,
    options: string[],
    gbp: number,
    context: Record<string, unknown> = {},
  ) =>
    ({
      id: "gate",
      type,
      source_ref: "gate:1",
      summary: "gate",
      money_at_stake_gbp: gbp,
      money_kind: "estimated",
      options: options.map((key) => ({ key, label: key, effect: key })),
      recommended: options[0],
      safe_default: options[options.length - 1],
      deadline: "2026-12-20T12:00:00.000Z",
      context,
      status: "open",
      synthetic: true,
      ticket_id: null,
    }) as unknown as DecisionRow;
  const stub = (sent: boolean, n: number) =>
    ({
      plans: { get: async () => ({ campaigns: [{ campaign_id: "cmp_gate", allocation: n }] }) },
      campaignAllocations: {
        forOpportunity: async () => [{ state: sent ? "sent" : "approved", synthetic: false }],
      },
      telegram: { approvals: { totalSince: async () => 0 } },
      tickets: { get: async () => null },
    }) as unknown as Storage;
  const plan = (gbp: number) => row("outbound_plan", ["approve", "reject"], gbp, { plan_id: "p" });
  const unclassified = Object.keys(dcfg.deadline_hours).filter((t) => !cfg.policy[t]);
  const policy = {
    spend50: (
      await telegramMayDecide(
        storage,
        row("icp_research", ["research", "cancel"], 50),
        "research",
        cfg,
      )
    ).ok,
    spend51: (
      await telegramMayDecide(
        storage,
        row("icp_research", ["research", "cancel"], 51),
        "research",
        cfg,
      )
    ).ok,
    noAt5000: (
      await telegramMayDecide(
        storage,
        row("ticket_budget", ["top_up", "keep_blocked"], 5000),
        "keep_blocked",
        cfg,
      )
    ).ok,
    topUp5: (
      await telegramMayDecide(
        storage,
        row("ticket_budget", ["top_up", "keep_blocked"], 5),
        "top_up",
        cfg,
      )
    ).ok,
    dashboardOnly: [
      ["spend_tier", "raise"],
      ["autonomy", "promote"],
      ["autonomy_promotion", "approve"],
      ["idea_budget", "approve_budget"],
      ["pool_topup", "record"],
      ["breaker", "resume"],
    ].every(([t, o]) => telegramClassOf(t as string, o as string, null, cfg) === "dashboard"),
    firstLaunch: (await telegramMayDecide(stub(false, 10), plan(5), "approve", cfg)).ok,
    laterBatch: (await telegramMayDecide(stub(true, 100), plan(50), "approve", cfg)).ok,
    laterBatch101: (await telegramMayDecide(stub(true, 101), plan(5), "approve", cfg)).ok,
    laterBatch51: (await telegramMayDecide(stub(true, 10), plan(51), "approve", cfg)).ok,
  };

  // 4. Ask: prompt → reply → question event → metered answer stamped with the ticket and agent.
  const { t: at, x: ax } = await campaignTicket(20, "gate:telegram-ask");
  await tick();
  await post(press(await codeFor(ax.id, "__ask")));
  const prompt = api.sent.at(-1) as { message_id: number };
  await post(say("What will this cost?", prompt.message_id));
  const asked = await answerAsk(
    {
      storage,
      api,
      chatId: CHAT,
      infra,
      // The raw client: answerAsk puts it behind the spend gateway (review fix 1+2).
      model: new FakeModel({ telegram_ask: () => "About £2 a day." }),
      budget: new LocalBudgetPort(new BudgetBook(new MapKv())),
      now: () => clock,
    },
    prompt.message_id,
  );
  const askEvents = (await storage.tickets.events(at.ticket_id)).map((e) => e.kind);
  const askCost = (await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).find(
    (c) => c.step_id === "telegram_ask",
  );

  // 5. Commands.
  await setKillSwitch(storage, "global", true, "gate");
  await storage.controls.set(K.queuePaused, true, "gate");
  await post(say("/resume"));
  const afterResume = {
    queue: await storage.controls.get(K.queuePaused),
    kill: await storage.controls.get(K.global),
  };
  await setKillSwitch(storage, "global", false, "gate");
  await post(say("/pause"));
  const afterPause = await storage.controls.get(K.global);

  // 6. Digest once per London date at 08:00, both sides of the clock change; quiet hours.
  const ds = await openSqliteStorage(":memory:");
  await ds.controls.set(K.telegram, true, "gate");
  const dapi = new FakeTelegramApi();
  const digestAt = async (iso: string) => {
    clock = new Date(iso);
    return (
      await telegramTick({
        storage: ds,
        api: dapi,
        chatId: CHAT,
        userId: CHAT,
        dashboardUrl: null,
        decisions: decisions(ds),
        infra,
        now: () => clock,
        sleep: async () => {},
      })
    ).digest;
  };
  const digests = [
    await digestAt("2026-03-30T06:55:00.000Z"),
    await digestAt("2026-03-30T07:00:00.000Z"),
    await digestAt("2026-03-30T07:05:00.000Z"),
    await digestAt("2026-11-02T07:55:00.000Z"),
    await digestAt("2026-11-02T08:00:00.000Z"),
    await digestAt("2026-11-02T08:05:00.000Z"),
  ];
  await ds.close();

  // 7. Rate limits: 1 a second, 20 a tick; a 429 stops the tick.
  const rs = await openSqliteStorage(":memory:");
  await rs.controls.set(K.telegram, true, "gate");
  for (let i = 0; i < 25; i++) await rs.alerts.raise("drift", `gate alert ${i}`, {});
  const rapi = new FakeTelegramApi();
  const waits: number[] = [];
  clock = new Date();
  const rateTick = await telegramTick({
    storage: rs,
    api: rapi,
    chatId: CHAT,
    userId: CHAT,
    dashboardUrl: null,
    decisions: decisions(rs),
    infra,
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  rapi.failNext.push(new TelegramError("sendMessage", "rate_limited", "429", 429, 30));
  const rate429 = await telegramTick({
    storage: rs,
    api: rapi,
    chatId: CHAT,
    userId: CHAT,
    dashboardUrl: null,
    decisions: decisions(rs),
    infra,
    now: () => clock,
    sleep: async () => {},
  });
  await rs.close();

  // 8. Formatting and the token.
  const planted = row("ticket", ["approve", "send_back"], 1);
  (planted as { summary: string }).summary =
    `Reply from jane@example.com <b>${"long ".repeat(2000)}`;
  const cardText = decisionText(planted, {
    deadline: planted.deadline,
    dashboard: null,
    cfg,
    telegramOptions: [],
  });
  const TOKEN = "123456789:AAH_gate-planted-token-000000000000";
  const ts = await openSqliteStorage(":memory:");
  await ts.controls.set(K.telegram, true, "gate");
  clock = new Date();
  await ts.alerts.raise("drift", "gate", {});
  const badBot = new HttpTelegramApi({
    token: TOKEN,
    timeoutMs: 1000,
    retries: 0,
    fetch: (async (url: string) =>
      new Response(JSON.stringify({ ok: false, error_code: 400, description: `bad ${url}` }), {
        status: 400,
      })) as unknown as typeof fetch,
  });
  await telegramTick({
    storage: ts,
    api: badBot,
    chatId: CHAT,
    userId: CHAT,
    dashboardUrl: null,
    decisions: decisions(ts),
    infra,
    now: () => clock,
    sleep: async () => {},
  });
  const dump = JSON.stringify(await ts.telegram.messages.list({}));
  await ts.close();

  // 9. Night deadlines (T3).
  const nights = [
    nightSafeDeadline("2026-12-14T23:30:00.000Z", dcfg.night_deadlines),
    nightSafeDeadline("2026-03-28T23:30:00.000Z", dcfg.night_deadlines),
    nightSafeDeadline("2026-10-24T22:30:00.000Z", dcfg.night_deadlines),
    nightSafeDeadline("2026-12-14T21:00:00.000Z", dcfg.night_deadlines),
  ];
  const ns = await openSqliteStorage(":memory:");
  const nd = await ns.decisions.open({
    type: "ticket",
    source_ref: "gate:night",
    summary: "night",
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
    synthetic: true,
  });
  clock = new Date("2026-12-15T05:00:00.000Z");
  const at5 = await expireDecisions(decisions(ns));
  clock = new Date("2026-12-15T09:00:00.000Z");
  const at9 = await expireDecisions(decisions(ns));
  const ndAfter = await ns.decisions.get(nd.id);
  await ns.close();

  // 10. Migration 0050 up, down, up.
  const n = "0050_telegram.sql";
  const ups = loadMigrations(migrationsDirFor("core")).filter((m) => m.name <= n);
  const db = sqliteDriver(":memory:");
  await migrate(db, ups);
  const snap = async () =>
    JSON.stringify(
      await db.all(
        "SELECT type, name, sql FROM sqlite_master WHERE name <> 'sqlite_sequence' ORDER BY type, name",
      ),
    );
  const up = await snap();
  await rollback(
    db,
    ups.find((m) => m.name === n) as never,
    loadDownMigrations(migrationsDownDirFor("core")).get(n) as string,
  );
  const down = await snap();
  const reapplied = await migrate(db, ups);
  const upAgain = await snap();

  const criteria: GateCriterion[] = [
    {
      criterion:
        "End to end: approving a test campaign ticket from a Telegram update marks it approved on the dashboard API, through the one decisions path, and removes the card's buttons",
      status: pass(
        e2eStatus === 200 &&
          viaApi.ticket.status === "approved" &&
          viaApi.decision.status === "decided" &&
          viaApi.decision.channel === "telegram" &&
          !!viaApi.decision.approval_id &&
          !!removed,
      ),
      evidence: `webhook ${e2eStatus}; GET /api/tickets/:id → ticket ${viaApi.ticket.status}, decision ${viaApi.decision.status} via ${viaApi.decision.channel}, owner approval ${viaApi.decision.approval_id ? "recorded" : "missing"}; buttons replaced: ${removed?.buttons?.flat()[0]?.text ?? "no"}`,
    },
    {
      criterion:
        "Webhook refusals change nothing: missing or wrong secret (401), a stranger, another chat, a group chat, a replayed update, an unknown, reused or expired code",
      status: pass(
        refusals.noSecret === 401 &&
          refusals.wrongSecret === 401 &&
          replayStatus === 200 &&
          refusalOutcomes.slice(0, 3).every((o) => o === "ignored:stranger") &&
          refusalOutcomes.slice(3).every((o) => o === "refused:code") &&
          yAfter?.status === "open" &&
          approvals.length === 1,
      ),
      evidence: `secret: ${refusals.noSecret}/${refusals.wrongSecret}; outcomes: ${refusalOutcomes.join(", ")}; replay answered ${replayStatus} as a duplicate; the other decision is still ${yAfter?.status}; owner approvals in total: ${approvals.length}`,
    },
    {
      criterion:
        "T1 policy: every decision type classified; no is always allowed; spends up to £50; first launches, top-ups (even £5), tiers and autonomy dashboard-only; later batches of a live campaign up to £50 and 100 contacts",
      status: pass(
        unclassified.length === 0 &&
          policy.spend50 &&
          !policy.spend51 &&
          policy.noAt5000 &&
          !policy.topUp5 &&
          policy.dashboardOnly &&
          !policy.firstLaunch &&
          policy.laterBatch &&
          !policy.laterBatch101 &&
          !policy.laterBatch51,
      ),
      evidence: `unclassified types: ${unclassified.length}; £50 spend ${policy.spend50}, £51 ${policy.spend51}; "keep blocked" at £5000 ${policy.noAt5000}; £5 top-up ${policy.topUp5}; tiers/autonomy/budgets dashboard-only ${policy.dashboardOnly}; first launch ${policy.firstLaunch}; later batch 100 contacts £50 ${policy.laterBatch}, 101 contacts ${policy.laterBatch101}, £51 ${policy.laterBatch51}`,
    },
    {
      criterion:
        "Ask: prompt → reply → question on the ticket → one metered answer, stamped with the ticket and agent",
      status: pass(
        asked === "answered" &&
          askEvents.includes("question") &&
          askEvents.includes("answer") &&
          askCost?.ticket_id === at.ticket_id &&
          askCost.agent === "researcher",
      ),
      evidence: `answer: ${asked}; ticket events ${askEvents.join(", ")}; cost row ticket ${askCost?.ticket_id === at.ticket_id ? "matches" : "missing"}, agent ${askCost?.agent}, £${askCost?.amount_gbp.toFixed(4)}`,
    },
    {
      criterion:
        "/pause turns the kill switch on; /resume un-pauses only the queue (sending and dry run unchanged)",
      status: pass(afterResume.queue === false && afterResume.kill === true && afterPause === true),
      evidence: `after /resume: queue paused ${afterResume.queue}, kill switch ${afterResume.kill}; after /pause: kill switch ${afterPause}`,
    },
    {
      criterion:
        "The digest goes once per London date at 08:00, on both sides of the clock change, with a cron every 5 minutes",
      status: pass(digests.join(",") === "false,true,false,false,true,false"),
      evidence: `BST 07:55/08:00/08:05 London and GMT 07:55/08:00/08:05 London → sent ${digests.join(", ")}`,
    },
    {
      criterion:
        "Rate limits: at most 1 message a second and 20 a tick; a 429 stops the tick and waits retry_after",
      status: pass(
        rapi.sent.length === 20 &&
          rateTick.stopped === "per_tick" &&
          waits.every((w) => w >= 1000) &&
          rate429.stopped === "rate_limited",
      ),
      evidence: `25 alerts → ${rateTick.alerts} sent this tick (${rateTick.stopped}), ${waits.length} waits of ≥ 1 s; next tick on a 429 → ${rate429.stopped}`,
    },
    {
      criterion:
        "Formatting: HTML escaped, under Telegram's 4,096 limit, no email addresses; the bot token never reaches a database row",
      status: pass(
        !cardText.includes("jane@example.com") &&
          !cardText.includes("<b>long") &&
          cardText.length <= cfg.send.max_chars &&
          !dump.includes("AAH_gate-planted"),
      ),
      evidence: `card ${cardText.length} characters (limit ${cfg.send.max_chars}); planted email removed: ${!cardText.includes("jane@example.com")}; planted token in stored errors: ${dump.includes("AAH_gate-planted")}`,
    },
    {
      criterion:
        "T3: a deadline that falls between 22:00 and 07:00 London moves to 09:00 London; nothing defaults in the night",
      status: pass(
        nights.join(",") ===
          "2026-12-15T09:00:00.000Z,2026-03-29T08:00:00.000Z,2026-10-25T09:00:00.000Z,2026-12-14T21:00:00.000Z" &&
          at5 === 0 &&
          at9 === 1 &&
          ndAfter?.status === "defaulted",
      ),
      evidence: `23:30 GMT → ${nights[0]}; 23:30 the night the clocks go forward → ${nights[1]}; 23:30 BST the night they go back → ${nights[2]}; 21:00 unchanged → ${nights[3]}; a 03:00 deadline: defaulted at 05:00 ${at5}, at 09:00 ${at9}`,
    },
    {
      criterion: "Migration 0050 runs up, down and up again",
      status: pass(up !== down && reapplied.length === 1 && upAgain === up),
      evidence: `up/down/up schema identical: ${upAgain === up}`,
    },
  ];
  return { criteria };
}
