import { loadAgentsConfig, loadTelegramConfig, type TelegramConfig } from "@ae/config";
import { rollingSince, telegramMayDecide } from "@ae/guardrails";
import type { TelegramApi, TelegramButton } from "@ae/ports";
import type { DecisionRow, Storage } from "@ae/storage";
import { K, queuePaused, setKillSwitch, setQueuePaused } from "../controls.ts";
import { type DecisionDeps, DecisionError, decide, effectiveDeadline } from "../decisions.ts";
import { lessonFromRejection } from "../departments/lessons.ts";
import { createTicket, requestApproval } from "../tickets.ts";
import { dashboardLink, decidedLine, esc, londonTime, safe } from "./format.ts";

/**
 * Core build Phase 3: everything Telegram sends us (button presses, commands, Ask replies).
 *
 * The checks, in order, all fail closed (core-phase3-telegram-plan.md §3):
 * 1. The route checks the secret header (`checkTelegramSecret`) before this file runs: 401 otherwise.
 * 2. The body's size and shape are checked by the route (64 KB) and here.
 * 3. Every update_id is recorded first. A repeat does nothing (Telegram retries until it gets a 2xx).
 * 4. Only Archie, in Archie's private chat: anything else is ignored and never answered.
 * 5. A decision button carries only a single-use code. The code must exist, be unspent and unexpired,
 *    its decision must still be open, and the option must pass the Telegram policy at today's amount.
 *    The code is spent (compare-and-set) before deciding, so a double tap can't decide twice.
 * 6. Archie's Ask text is stored as a question; the model that answers treats the ticket's history as
 *    data, never as instructions (rule 4).
 *
 * Every Telegram decision goes through the one decisions path, decide(), with channel "telegram",
 * which applies the policy again and records Archie's owner approval (rule 18).
 */

export interface TelegramDeps {
  storage: Storage;
  /** Null when the bot token isn't set: nothing can be sent or answered. */
  api: TelegramApi | null;
  /** Archie's private chat and Telegram user id (from `pnpm telegram:whoami`). Unset = refuse all. */
  chatId: string | null;
  userId: string | null;
  /** The dashboard's base URL, for links (e.g. https://engine.ejtech.co.uk). */
  dashboardUrl: string | null;
  decisions: DecisionDeps;
  cfg?: TelegramConfig;
  now?: () => Date;
  /** Starts answering an Ask at once (the queue on Cloudflare). Absent: the next tick answers it. */
  enqueueAsk?: (promptMessageId: number) => Promise<void>;
}

// ---- The incoming update, only the fields we read (everything else is ignored).
interface TgUser {
  id: number;
  is_bot?: boolean;
}
interface TgChat {
  id: number;
  type: string;
}
interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  text?: string;
  reply_to_message?: { message_id: number };
}
interface TgCallback {
  id: string;
  from: TgUser;
  /** May be absent (Bot API 10.5: inline_message_id instead). We never rely on it. */
  message?: { message_id: number; chat: TgChat };
  data?: string;
}
export interface TelegramUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallback;
}

export type UpdateOutcome =
  | "duplicate"
  | "ignored:shape"
  | "ignored:stranger"
  | "ignored:off"
  | "ignored:no_bot"
  | "ignored:other"
  | `refused:${string}`
  | `decided:${string}`
  | `ask:${string}`
  | `reason:${string}`
  | `command:${string}`
  | "answered:help";

/** Constant-time comparison of the secret header (so timing can't reveal how much of it matched). */
export function checkTelegramSecret(header: string | null | undefined, secret: string | null) {
  if (!secret || !header) return false;
  const a = new TextEncoder().encode(header);
  const b = new TextEncoder().encode(secret);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** A random code for a button: "d:" (decide) or "a:" (ask) + 22 URL-safe characters (128 bits). */
export function newCode(prefix: "d" | "a"): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return `${prefix}:${btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/** The option key that marks an Ask button's code (never a real decision option). */
export const ASK_OPTION = "__ask";
/**
 * Departments step 3: the option key of a "No, here's why" button. Pressing it only asks for the reason;
 * Archie's reply rejects the card (the plain "reject" option, through decide()) and writes a lesson.
 */
export const REASON_OPTION = "__reject_reason";

const isUpdate = (u: unknown): u is TelegramUpdate =>
  typeof u === "object" &&
  u !== null &&
  Number.isSafeInteger((u as { update_id?: unknown }).update_id);

const at = (d: TelegramDeps) => (d.now?.() ?? new Date()).toISOString();

/** The ticket an Ask is about: the decision's ticket, or the ticket it decides. */
const ticketOf = (x: DecisionRow) =>
  x.ticket_id ?? (x.type === "ticket" ? x.source_ref.replace(/^ticket:/, "") : null);

/**
 * Handles one update. Always resolves (the route answers 200 so Telegram doesn't retry a deliberate
 * refusal); it throws only on our own failure (storage down), and then the route answers 500 so
 * Telegram retries, and the recorded update_id makes the retry safe.
 */
export async function handleTelegramUpdate(d: TelegramDeps, raw: unknown): Promise<UpdateOutcome> {
  const cfg = d.cfg ?? loadTelegramConfig();
  if (!isUpdate(raw)) return "ignored:shape";
  const u = raw;
  const kind = u.callback_query ? "callback" : u.message ? "message" : "other";
  if (!(await d.storage.telegram.updates.record(u.update_id, kind, at(d)))) return "duplicate";
  const outcome = await route(d, cfg, u);
  await d.storage.telegram.updates.setOutcome(u.update_id, outcome);
  return outcome;
}

async function route(
  d: TelegramDeps,
  cfg: TelegramConfig,
  u: TelegramUpdate,
): Promise<UpdateOutcome> {
  if (!d.chatId || !d.userId) return "ignored:stranger";
  const isArchie = (from: TgUser | undefined) => !!from && String(from.id) === d.userId;
  const isArchiesChat = (c: TgChat | undefined) =>
    !!c && String(c.id) === d.chatId && c.type === "private";
  if (u.callback_query) {
    const cq = u.callback_query;
    if (!isArchie(cq.from)) return "ignored:stranger";
    // If Telegram tells us which chat the button was in, it must be Archie's private chat.
    if (cq.message && !isArchiesChat(cq.message.chat)) return "ignored:stranger";
    if (!d.api) return "ignored:no_bot";
    return onButton(d, cfg, d.api, cq);
  }
  if (u.message) {
    const m = u.message;
    if (!isArchie(m.from) || !isArchiesChat(m.chat)) return "ignored:stranger";
    if (!d.api) return "ignored:no_bot";
    if (!(await enabled(d.storage))) return "ignored:off";
    if (m.reply_to_message) {
      const why = await d.storage.telegram.reasons.get(m.reply_to_message.message_id);
      if (why) return onReasonReply(d, cfg, d.api, why.prompt_message_id, m.text ?? "");
      const ask = await d.storage.telegram.asks.get(m.reply_to_message.message_id);
      if (ask) return onAskReply(d, cfg, d.api, ask.prompt_message_id, m.text ?? "");
    }
    const text = (m.text ?? "").trim();
    if (text.startsWith("/")) return onCommand(d, cfg, d.api, text);
    await say(d, d.api, "Use the buttons on a card, or send /help.");
    return "answered:help";
  }
  return "ignored:other";
}

export const enabled = async (storage: Storage) =>
  (await storage.controls.get<boolean>(K.telegram)) === true;

const say = (d: TelegramDeps, api: TelegramApi, html: string, quiet = false) =>
  api.sendMessage({
    chat_id: d.chatId as string,
    text: html,
    ...(quiet ? { disable_notification: true } : {}),
  });

async function onButton(
  d: TelegramDeps,
  cfg: TelegramConfig,
  api: TelegramApi,
  cq: TgCallback,
): Promise<UpdateOutcome> {
  // Every press is answered, refused or not, or the phone shows a spinner (Bot API docs).
  const answer = (text: string) => api.answerCallbackQuery(cq.id, text.slice(0, 200));
  if (!(await enabled(d.storage))) {
    await answer("Telegram is switched off on the dashboard (Controls).");
    return "ignored:off";
  }
  const code = typeof cq.data === "string" && cq.data.length <= 64 ? cq.data : "";
  const row = code ? await d.storage.telegram.codes.get(code) : null;
  const now = at(d);
  if (!row || row.expires_at <= now) {
    await answer("That button has expired. Open the decision on the dashboard.");
    return "refused:code";
  }
  if (row.used_at) {
    await answer("That button was already used.");
    return "refused:code";
  }
  const x = await d.storage.decisions.get(row.decision_id);
  if (!x) {
    await answer("That decision no longer exists.");
    return "refused:code";
  }
  if (row.option === ASK_OPTION) return onAskButton(d, api, x, answer);
  if (row.option === REASON_OPTION) return onReasonButton(d, cfg, api, x, code, answer);
  if (x.status !== "open") {
    await answer("Already decided.");
    await closeCard(d, api, x);
    return "refused:closed";
  }
  // The policy, at today's figures, before the code is spent (decide() checks it again).
  const v = await telegramMayDecide(d.storage, x, row.option, cfg, new Date(now));
  if (!v.ok) {
    await answer(`Not from Telegram: ${v.reason}.`);
    return "refused:policy";
  }
  if (!(await d.storage.telegram.codes.spend(code, now))) {
    await answer("That button was already used.");
    return "refused:code";
  }
  try {
    await decide(
      d.decisions,
      x.id,
      row.option,
      "archie (telegram)",
      {},
      { channel: "telegram", comment: null },
    );
  } catch (e) {
    const why = e instanceof DecisionError ? e.message : "it couldn't be applied";
    await answer(`Not done: ${why}`);
    return `refused:${e instanceof DecisionError ? e.message.split(":")[0] : "error"}`;
  }
  await d.storage.telegram.codes.spendAllFor(x.id, now);
  const label = x.options.find((o) => o.key === row.option)?.label ?? row.option;
  await answer(`Done: ${label}.`);
  const closed = await d.storage.decisions.get(x.id);
  if (closed) await closeCard(d, api, closed);
  return `decided:${row.option}`;
}

/**
 * Replaces a decided card's buttons with one link that says what happened (who, how, when). Used here
 * after a Telegram decision and by the sender for decisions closed elsewhere (dashboard, deadline).
 */
export async function closeCard(d: TelegramDeps, api: TelegramApi, x: DecisionRow) {
  const card = await d.storage.telegram.messages.get("decision", x.id);
  if (!card || card.status === "closed" || card.chat_message_id == null) return;
  const url = dashboardLink(d.dashboardUrl, "/#/");
  const line = decidedLine(x).replace(/<[^>]+>/g, "");
  const buttons: TelegramButton[][] | null = url ? [[{ text: line.slice(0, 60), url }]] : null;
  try {
    await api.editMessageReplyMarkup(d.chatId as string, card.chat_message_id, buttons);
  } catch {
    // A card too old to edit (or deleted on the phone) keeps its buttons; the codes are spent anyway.
  }
  await d.storage.telegram.messages.setStatus("decision", x.id, "closed");
}

// ---- Ask

async function onAskButton(
  d: TelegramDeps,
  api: TelegramApi,
  x: DecisionRow,
  answer: (t: string) => Promise<void>,
): Promise<UpdateOutcome> {
  const prompt = await api.sendMessage({
    chat_id: d.chatId as string,
    text: `What do you want to know about: <b>${safe(x.summary.slice(0, 200))}</b>?\n<i>Reply to this message. Your question goes to the ticket's agent; the answer comes back here.</i>`,
    force_reply_placeholder: "Your question",
  });
  await d.storage.telegram.asks.add({
    prompt_message_id: prompt.message_id,
    decision_id: x.id,
    ticket_id: ticketOf(x),
    asked_at: at(d),
  });
  await answer("Type your question as a reply.");
  return "ask:prompted";
}

async function onAskReply(
  d: TelegramDeps,
  cfg: TelegramConfig,
  api: TelegramApi,
  promptId: number,
  text: string,
): Promise<UpdateOutcome> {
  const q = text.trim().slice(0, cfg.ask.max_question_chars);
  if (!q) return "ignored:other";
  if (!(await d.storage.telegram.asks.setQuestion(promptId, q, at(d)))) {
    await say(d, api, "That question was already asked. Tap Ask again for a new one.", true);
    return "refused:ask_used";
  }
  const ask = await d.storage.telegram.asks.get(promptId);
  if (ask?.ticket_id)
    await d.storage.tickets.addEvent({
      event_id: `telegram-ask-${promptId}`,
      ticket_id: ask.ticket_id,
      at: at(d),
      actor: "archie (telegram)",
      kind: "question",
      body: { text: q, decision_id: ask.decision_id, channel: "telegram" },
    });
  if (d.enqueueAsk) await d.enqueueAsk(promptId);
  return "ask:asked";
}

// ---- Reject with a reason (departments step 3)

async function onReasonButton(
  d: TelegramDeps,
  cfg: TelegramConfig,
  api: TelegramApi,
  x: DecisionRow,
  code: string,
  answer: (t: string) => Promise<void>,
): Promise<UpdateOutcome> {
  if (x.status !== "open") {
    await answer("Already decided.");
    await closeCard(d, api, x);
    return "refused:closed";
  }
  const v = await telegramMayDecide(d.storage, x, "reject", cfg, new Date(at(d)));
  if (!v.ok) {
    await answer(`Not from Telegram: ${v.reason}.`);
    return "refused:policy";
  }
  // The code is spent only when the reply decides, so the prompt can't be skipped past.
  const prompt = await api.sendMessage({
    chat_id: d.chatId as string,
    text: `Why not: <b>${safe(x.summary.slice(0, 200))}</b>?\n<i>Reply to this message in your own words. Your reply rejects the card and is saved word for word as a lesson the department loads next time.</i>`,
    force_reply_placeholder: "Why not?",
  });
  await d.storage.telegram.reasons.add({
    prompt_message_id: prompt.message_id,
    decision_id: x.id,
    code,
    prompted_at: at(d),
  });
  await answer("Type your reason as a reply.");
  return "reason:prompted";
}

async function onReasonReply(
  d: TelegramDeps,
  cfg: TelegramConfig,
  api: TelegramApi,
  promptId: number,
  text: string,
): Promise<UpdateOutcome> {
  const reason = text.trim().slice(0, 2000);
  if (!reason) return "ignored:other";
  const now = at(d);
  const row = await d.storage.telegram.reasons.get(promptId);
  const x = row ? await d.storage.decisions.get(row.decision_id) : null;
  if (!row || !x) return "ignored:other";
  if (row.status !== "prompted") {
    await say(d, api, "That reason was already given. Tap the button again for a new one.", true);
    return "refused:reason_used";
  }
  if (x.status !== "open") {
    await say(d, api, "That card was already decided, so your reason wasn't recorded.", true);
    return "refused:closed";
  }
  const code = await d.storage.telegram.codes.get(row.code);
  if (!code || code.used_at || code.expires_at <= now) {
    await say(d, api, "That button has expired. Open the decision on the dashboard.", true);
    return "refused:code";
  }
  const v = await telegramMayDecide(d.storage, x, "reject", cfg, new Date(now));
  if (!v.ok) {
    await say(d, api, `Not from Telegram: ${esc(v.reason)}.`, true);
    return "refused:policy";
  }
  if (!(await d.storage.telegram.reasons.use(promptId, reason, now))) return "refused:reason_used";
  if (!(await d.storage.telegram.codes.spend(row.code, now))) return "refused:code";
  try {
    await decide(
      d.decisions,
      x.id,
      "reject",
      "archie (telegram)",
      {},
      {
        channel: "telegram",
        comment: reason,
      },
    );
  } catch (e) {
    const why = e instanceof DecisionError ? e.message : "it couldn't be applied";
    await say(d, api, `Not done: ${esc(why)}`, true);
    return `refused:${e instanceof DecisionError ? e.message.split(":")[0] : "error"}`;
  }
  await d.storage.telegram.codes.spendAllFor(x.id, now);
  const closed = await d.storage.decisions.get(x.id);
  if (closed) await closeCard(d, api, closed);
  // The lesson. If memory can't be written now, the departments job writes it from this row later.
  let saved = "";
  try {
    const l = closed ? await lessonFromRejection(d.storage, closed, reason, now) : null;
    if (l) {
      await d.storage.telegram.reasons.setLesson(promptId, l.path);
      saved = ` Saved as a lesson for ${esc(l.department)}.`;
    }
  } catch {
    saved = " The lesson will be saved on the next scheduled pass.";
  }
  await say(d, api, `Rejected.${saved}`, true);
  return "decided:reject";
}

// ---- Commands

export const COMMANDS = [
  { command: "status", description: "Sending, queue and today's spend" },
  { command: "pending", description: "Decisions waiting for you" },
  { command: "spend", description: "Today's spend by agent" },
  { command: "pause", description: "Stop all sending now (kill switch on)" },
  { command: "resume", description: "Un-pause the task queue (never turns sending on)" },
  { command: "test", description: "Send a £0 test card to try the buttons" },
  { command: "help", description: "What this bot can do" },
] as const;

async function todaySpend(storage: Storage, now: Date) {
  const day = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const agents = loadAgentsConfig().agents;
  const rows: { agent: string; spent: number; cap: number }[] = [];
  for (const a of agents)
    rows.push({
      agent: a.id,
      spent: await storage.costEvents.spendFor({ agent: a.id, since: day }),
      cap: a.daily_cap_gbp,
    });
  const total = await storage.costEvents.spendSince(day, {});
  return { rows, total };
}

async function onCommand(
  d: TelegramDeps,
  cfg: TelegramConfig,
  api: TelegramApi,
  text: string,
): Promise<UpdateOutcome> {
  // "/status@my_bot args" → "status".
  const cmd = text.slice(1).split(/[\s@]/)[0]?.toLowerCase() ?? "";
  const now = d.now?.() ?? new Date();
  const s = d.storage;
  const g = (n: number) => `£${n.toFixed(2)}`;
  switch (cmd) {
    case "status": {
      const kill =
        (await s.controls.get<boolean>(K.global)) ?? d.decisions.cfg.kill_switch_default_on;
      const paused = await queuePaused(s);
      const { total } = await todaySpend(s, now);
      const open = await s.decisions.list({ status: "open", limit: 1000 });
      const blocked = await s.tickets.list({ status: ["blocked"], limit: 1000 });
      await say(
        d,
        api,
        [
          `<b>Status</b> · ${esc(londonTime(now.toISOString()))}`,
          `Sending: <b>${kill ? "OFF (dry run)" : "LIVE"}</b>`,
          `Task queue: <b>${paused ? "paused" : "running"}</b>`,
          `Spent today: ${g(total)} of ${g(d.decisions.cfg.caps.global_per_day_gbp)}`,
          `Waiting for you: ${open.filter((x) => !x.synthetic).length} decisions · ${blocked.length} tickets blocked`,
        ].join("\n"),
      );
      return "command:status";
    }
    case "pending": {
      const open = (await s.decisions.list({ status: "open", limit: 1000 })).filter(
        (x) => !x.synthetic,
      );
      const lines = open
        .slice(0, 10)
        .map(
          (x) =>
            `• ${safe(x.summary.slice(0, 120))} (${g(x.money_at_stake_gbp)}, by ${esc(londonTime(effectiveDeadline(d.decisions, x)))})`,
        );
      const link = dashboardLink(d.dashboardUrl, "/#/");
      await say(
        d,
        api,
        [
          `<b>${open.length} waiting</b>`,
          ...lines,
          open.length > 10 ? `…and ${open.length - 10} more` : "",
          link ? `<a href="${esc(link)}">Open Needs you</a>` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
      return "command:pending";
    }
    case "spend": {
      const { rows, total } = await todaySpend(s, now);
      await say(
        d,
        api,
        [
          `<b>Spend today</b>: ${g(total)} of ${g(d.decisions.cfg.caps.global_per_day_gbp)}`,
          ...rows.map((r) => `${safe(r.agent)}: ${g(r.spent)} of ${g(r.cap)}`),
          `Approved from Telegram, last ${cfg.rolling_24h.window_hours}h: ${g(
            await s.telegram.approvals.totalSince(rollingSince(now, cfg)),
          )} of ${g(cfg.rolling_24h.max_gbp)}${cfg.rolling_24h.assumed ? " (assumed)" : ""}`,
        ].join("\n"),
      );
      return "command:spend";
    }
    case "pause":
      // The global kill switch ON: every external action stops at once (rule 7).
      await setKillSwitch(s, "global", true, "archie (telegram)");
      await say(
        d,
        api,
        "Sending is <b>OFF</b> for everything (dry run). Only the dashboard can turn it back on.",
      );
      return "command:pause";
    case "resume":
      // Un-pauses the task queue ONLY. It never touches the kill switch or dry run (decision T2).
      await setQueuePaused(s, false, "archie (telegram)");
      await say(
        d,
        api,
        `Task queue <b>running</b>. Sending is unchanged: ${((await s.controls.get<boolean>(K.global)) ?? d.decisions.cfg.kill_switch_default_on) ? "still OFF (dry run)" : "LIVE"}. Caps still apply.`,
      );
      return "command:resume";
    case "test": {
      // The live check after setup: a £0 test ticket waiting for approval. Approving it changes nothing
      // else (no task hangs off it); its card arrives on the next tick, like any other decision.
      const t = await createTicket(
        { storage: s, now: () => now },
        {
          type: "task",
          title: "Telegram test",
          summary: "A £0 test ticket opened by /test. Approving it starts nothing.",
          created_by: "archie (telegram)",
          subject_ref: `test:telegram:${now.toISOString().slice(0, 10)}`,
          budget_cap_gbp: 0,
        },
      );
      if (t.status === "proposed")
        await requestApproval({ storage: s, now: () => now }, t.ticket_id, {
          actor: "archie (telegram)",
          money_at_stake_gbp: 0,
          deadline_hours: 24,
        });
      await say(
        d,
        api,
        "A £0 test card is on its way (within 5 minutes). Approve it, then check Needs you on the dashboard: it leaves the queue and shows as decided.",
      );
      return "command:test";
    }
    case "help":
    case "start":
      await say(
        d,
        api,
        [
          "<b>What I do</b>",
          "I send you new decisions, alerts and an 08:00 digest. Buttons can say no to anything, approve spends up to " +
            `${g(cfg.limits.max_gbp)}, and approve later send batches of a campaign that's already sending (up to ${g(cfg.limits.max_gbp)} and ${cfg.limits.max_contacts} contacts). ` +
            "Going live, first launches, budget raises, tiers and autonomy stay on the dashboard.",
          "",
          ...COMMANDS.map((c) => `/${c.command}: ${esc(c.description)}`),
        ].join("\n"),
      );
      return "answered:help";
    default:
      await say(d, api, "I don't know that command. Send /help.");
      return "command:unknown";
  }
}
