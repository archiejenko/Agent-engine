import {
  type InfraConfig,
  inNight,
  loadAgentsConfig,
  loadTelegramConfig,
  type TelegramConfig,
  zonedDate,
  zonedParts,
} from "@ae/config";
import { departmentForLessons } from "@ae/config/departments";
import { telegramMayDecide } from "@ae/guardrails";
import { type TelegramApi, type TelegramButton, TelegramError } from "@ae/ports";
import type { DecisionRow } from "@ae/storage";
import { effectiveDeadline } from "../decisions.ts";
import { bundledDepartments } from "../departments/registry.ts";
import { buildDigest } from "../digest.ts";
import { scrubError } from "../tickets.ts";
import { alertText, dashboardLink, decisionText, digestText } from "./format.ts";
import {
  ASK_OPTION,
  closeCard,
  enabled,
  newCode,
  REASON_OPTION,
  type TelegramDeps,
} from "./webhook.ts";

/**
 * Core build Phase 3: what we send to Archie's phone, once per cron tick (every 5 minutes).
 *
 * In this order: urgent and other alerts, buttons removed from cards decided elsewhere, new decision
 * cards, and the 08:00 London digest (once per London date). Every message is recorded in
 * telegram_messages once per (kind, ref), so a tick that runs twice never sends twice.
 *
 * Rate limits (Bot API FAQ): at most one message a second and `send.per_tick` a tick. A 429 stops the
 * tick and nothing more is sent until Telegram's `retry_after` has passed.
 *
 * Quiet hours (decision T3): between 22:00 and 07:00 London, cards and the digest arrive without a
 * sound; urgent alerts and urgent decision types always make a sound.
 *
 * Telegram is not under the kill switch (decision T2): it has its own switch on Controls, off by default.
 */

export interface TickResult {
  skipped?: "no_bot" | "off" | "backoff";
  alerts: number;
  cards: number;
  closed: number;
  digest: boolean;
  stopped?: string;
}

const WAIT_KEY = "telegram:wait_until";

class Stop extends Error {}

export async function telegramTick(
  d: TelegramDeps & { infra: InfraConfig; sleep?: (ms: number) => Promise<void> },
): Promise<TickResult> {
  const cfg = d.cfg ?? loadTelegramConfig();
  const now = d.now?.() ?? new Date();
  const out: TickResult = { alerts: 0, cards: 0, closed: 0, digest: false };
  if (!d.api || !d.chatId) return { ...out, skipped: "no_bot" };
  if (!(await enabled(d.storage))) return { ...out, skipped: "off" };
  const waitUntil = await d.storage.controls.get<string>(WAIT_KEY);
  if (waitUntil && waitUntil > now.toISOString()) return { ...out, skipped: "backoff" };

  const api: TelegramApi = d.api;
  const chatId = d.chatId;
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const quiet = inNight(now, cfg.quiet_hours);
  let budget = cfg.send.per_tick;
  let first = true;

  /** One Bot API call within the tick's limits. A 429 or a bad token stops the whole tick. */
  const paced = async <T>(f: () => Promise<T>): Promise<T> => {
    if (budget <= 0) throw new Stop("per_tick");
    if (!first) await sleep(cfg.send.min_interval_ms);
    first = false;
    budget--;
    try {
      return await f();
    } catch (e) {
      if (e instanceof TelegramError && e.reason === "rate_limited") {
        const until = new Date(now.getTime() + (e.retryAfterS ?? 30) * 1000).toISOString();
        await d.storage.controls.set(WAIT_KEY, until, "telegram");
        throw new Stop("rate_limited");
      }
      if (e instanceof TelegramError && e.reason === "auth") throw new Stop("auth");
      throw e;
    }
  };

  /** Sends one recorded message. Refused (400) messages are recorded as failed and not retried. */
  const send = async (
    kind: string,
    ref: string,
    text: string,
    o: { loud: boolean; buttons?: TelegramButton[][] },
  ): Promise<number | null> => {
    try {
      const r = await paced(() =>
        api.sendMessage({
          chat_id: chatId,
          text,
          ...(o.loud ? {} : { disable_notification: true }),
          ...(o.buttons ? { buttons: o.buttons } : {}),
        }),
      );
      await d.storage.telegram.messages.put({
        kind,
        ref,
        chat_message_id: r.message_id,
        sent_at: now.toISOString(),
        status: "sent",
        error: null,
      });
      return r.message_id;
    } catch (e) {
      if (e instanceof Stop) throw e;
      if (e instanceof TelegramError && e.reason === "refused")
        await d.storage.telegram.messages.put({
          kind,
          ref,
          chat_message_id: null,
          sent_at: now.toISOString(),
          status: "failed",
          error: scrubError(e.message).slice(0, 500),
        });
      // Timeouts and server errors: nothing recorded, so the next tick tries again.
      return null;
    }
  };

  try {
    // 1. Alerts (recent ones only: switching Telegram on doesn't replay old history).
    const since = new Date(now.getTime() - cfg.send.alert_lookback_minutes * 60_000).toISOString();
    const alerts = (await d.storage.alerts.list({ limit: 100 }))
      .filter((a) => a.created_at >= since)
      .reverse();
    for (const a of alerts) {
      if (await d.storage.telegram.messages.get("alert", String(a.id))) continue;
      const urgent = cfg.urgent_alert_kinds.includes(a.kind);
      const text = alertText(a, {
        urgent,
        dashboard: dashboardLink(d.dashboardUrl, "/#/controls"),
        cfg,
      });
      if ((await send("alert", String(a.id), text, { loud: urgent || !quiet })) != null)
        out.alerts++;
    }

    // 2. Cards whose decision closed elsewhere (dashboard, deadline): remove their buttons.
    for (const m of await d.storage.telegram.messages.list({ kind: "decision", status: "sent" })) {
      const x = await d.storage.decisions.get(m.ref);
      if (x && x.status === "open") continue;
      if (x) {
        await paced(() => closeCard(d, api, x));
        await d.storage.telegram.codes.spendAllFor(x.id, now.toISOString());
      } else await d.storage.telegram.messages.setStatus("decision", m.ref, "closed");
      out.closed++;
    }

    // 3. New decision cards (real decisions only; simulated ones stay on the dashboard).
    const open = (await d.storage.decisions.list({ status: "open", limit: 500 }))
      .filter((x) => !x.synthetic)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    for (const x of open) {
      if (await d.storage.telegram.messages.get("decision", x.id)) continue;
      if (await sendCard(d, cfg, x, now, quiet, send)) out.cards++;
    }

    // 4. The digest: once per London date, from 08:00 London.
    const london = zonedParts(now, cfg.quiet_hours.time_zone);
    const date = zonedDate(now, cfg.quiet_hours.time_zone);
    if (
      london.hour >= cfg.digest_hour_london &&
      !(await d.storage.telegram.messages.get("digest", date))
    ) {
      // Yesterday as the engine counts days (UTC), the same day the dashboard digest shows.
      const day = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
      const dg = await buildDigest(d.storage, d.infra, { day });
      const from = `${day}T00:00:00.000Z`;
      const until = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
      const agents = [];
      for (const a of loadAgentsConfig().agents) {
        const spent = await d.storage.costEvents.spendFor({ agent: a.id, since: from, until });
        if (spent > 0) agents.push({ agent: a.id, spent_gbp: spent });
      }
      const blocked = (await d.storage.tickets.list({ status: ["blocked"], limit: 1000 })).length;
      const setAside = await d.storage.deptEvents.setAside(from, until);
      const text = digestText(dg, {
        agents,
        blockedTickets: blocked,
        setAside,
        dashboard: dashboardLink(d.dashboardUrl, "/#/"),
        cfg,
      });
      if ((await send("digest", date, text, { loud: !quiet })) != null) out.digest = true;
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    out.stopped = e.message;
  }
  return out;
}

/** One decision card: its text, a button per option Telegram may choose, Ask, and the dashboard. */
async function sendCard(
  d: TelegramDeps,
  cfg: TelegramConfig,
  x: DecisionRow,
  now: Date,
  quiet: boolean,
  send: (
    kind: string,
    ref: string,
    text: string,
    o: { loud: boolean; buttons?: TelegramButton[][] },
  ) => Promise<number | null>,
): Promise<boolean> {
  const allowed: string[] = [];
  for (const o of x.options)
    if ((await telegramMayDecide(d.storage, x, o.key, cfg, now)).ok) allowed.push(o.key);
  const expires = new Date(now.getTime() + cfg.code_ttl_days * 86_400_000).toISOString();
  // Departments step 3: on a card whose type a department learns from, "No, here's why" asks for Archie's
  // reason; Archie's reply rejects the card and becomes a lesson. Only where a plain "reject" is allowed here.
  const learns =
    allowed.includes("reject") && departmentForLessons(await bundledDepartments(), x.type) !== null;
  const codes = [
    ...allowed.map((option) => ({ code: newCode("d"), option })),
    ...(learns ? [{ code: newCode("d"), option: REASON_OPTION }] : []),
    { code: newCode("a"), option: ASK_OPTION },
  ];
  await d.storage.telegram.codes.add(
    codes.map((c) => ({
      code: c.code,
      decision_id: x.id,
      option: c.option,
      created_at: now.toISOString(),
      expires_at: expires,
    })),
  );
  const label = (key: string) =>
    key === REASON_OPTION ? "No, here's why" : (x.options.find((o) => o.key === key)?.label ?? key);
  const buttons: TelegramButton[][] = [];
  const decide = codes.filter((c) => c.option !== ASK_OPTION);
  for (let i = 0; i < decide.length; i += 2)
    buttons.push(
      decide
        .slice(i, i + 2)
        .map((c) => ({ text: label(c.option).slice(0, 40), callback_data: c.code })),
    );
  const ask = codes.find((c) => c.option === ASK_OPTION) as { code: string };
  const link = dashboardLink(d.dashboardUrl, "/#/");
  buttons.push([
    { text: "Ask", callback_data: ask.code },
    ...(link ? [{ text: "Open on dashboard", url: link }] : []),
  ]);
  const text = decisionText(x, {
    deadline: effectiveDeadline(d.decisions, x),
    dashboard: link,
    cfg,
    telegramOptions: allowed,
  });
  const loud = !quiet || cfg.urgent_decision_types.includes(x.type);
  const id = await send("decision", x.id, text, { loud, buttons });
  if (id == null) return false;
  await d.storage.telegram.codes.attachMessage(
    codes.map((c) => c.code),
    id,
  );
  return true;
}
