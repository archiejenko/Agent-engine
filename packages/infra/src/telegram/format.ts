import type { TelegramConfig } from "@ae/config";
import type { DecisionRow } from "@ae/storage";
import type { Digest } from "../digest.ts";

/**
 * Core build Phase 3: every message text Telegram shows, built in one place.
 *
 * - All dynamic text goes through `esc` (HTML parse mode: <, > and & must be escaped, per the Bot API
 *   docs). Only <b>, <i>, <a> and <code> tags are ever used, and only by this file.
 * - Personal details stay off the phone: email addresses and phone numbers are removed from anything we
 *   didn't write ourselves (decision summaries can quote a company's contact line).
 * - Messages are cut at `send.max_chars` (3,500; Telegram's limit is 4,096), with a dashboard link.
 */

export const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// UK and international phone shapes: +44 7700 900123, 07700 900123, (0161) 496 0000, +1 212-555-0100.
const PHONE = /(?:\+\d{1,3}[\s-]?)?(?:\(?\d{2,5}\)?[\s-]?)\d{3,4}[\s-]?\d{3,4}\b/g;

/** Removes email addresses and phone numbers (they never go to Telegram). */
export const redact = (s: string) =>
  s.replace(EMAIL, "[email removed]").replace(PHONE, (m) =>
    // Money and plain counts (e.g. "£1234.56", "2026") aren't phone numbers: only 9+ digits are.
    m.replace(/\D/g, "").length >= 9 ? "[phone removed]" : m,
  );

/** Our own text → safe HTML: redact, then escape. */
export const safe = (s: string) => esc(redact(s));

/** Cuts a message to the limit at a line break where possible, adding a link to the rest. */
export function cut(html: string, max: number, moreUrl: string | null): string {
  if (html.length <= max) return html;
  const tail = moreUrl ? `\n… <a href="${esc(moreUrl)}">more on the dashboard</a>` : "\n…";
  // Room for the tail and for closing any tag the cut leaves open (at most </code></b></i>).
  let body = html.slice(0, max - tail.length - 16);
  const nl = body.lastIndexOf("\n");
  if (nl > max / 2) body = body.slice(0, nl);
  // Never leave half a tag or half an entity behind.
  body = body.replace(/<[^>]*$/, "").replace(/&[a-z#0-9]*$/i, "");
  // Close any <b>/<i>/<code> left open by the cut.
  for (const t of ["b", "i", "code"]) {
    const open = (body.match(new RegExp(`<${t}>`, "g")) ?? []).length;
    const close = (body.match(new RegExp(`</${t}>`, "g")) ?? []).length;
    if (open > close) body += `</${t}>`.repeat(open - close);
  }
  return body + tail;
}

const gbp = (n: number) => `£${n.toFixed(2)}`;

/** "Tue 15 Dec 09:00" in London time. */
export function londonTime(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(new Date(iso))
    .replace(",", "");
}

export const dashboardLink = (base: string | null, path: string) =>
  base ? `${base.replace(/\/$/, "")}${path}` : null;

/** One decision card. The buttons are added by the sender (they carry single-use codes). */
export function decisionText(
  x: DecisionRow,
  o: { deadline: string; dashboard: string | null; cfg: TelegramConfig; telegramOptions: string[] },
): string {
  const money =
    x.money_kind === "none"
      ? "no money at stake"
      : `${gbp(x.money_at_stake_gbp)} at stake (${esc(x.money_kind)})`;
  const rec = x.options.find((p) => p.key === x.recommended);
  const def = x.options.find((p) => p.key === x.safe_default);
  const lines = [
    `<b>${safe(x.type.replace(/_/g, " "))}</b>${x.synthetic ? " <i>(simulated)</i>" : ""}`,
    safe(x.summary),
    "",
    money,
    rec ? `Recommended: <b>${safe(rec.label)}</b> (${safe(rec.effect)})` : "",
    def
      ? `If you do nothing by ${esc(londonTime(o.deadline))}: <b>${safe(def.label)}</b> (spends and sends nothing)`
      : "",
  ].filter((l, i) => l !== "" || i === 2);
  const notHere = x.options.filter((p) => !o.telegramOptions.includes(p.key));
  if (notHere.length > 0)
    lines.push("", `<i>Dashboard only: ${notHere.map((p) => safe(p.label)).join(", ")}</i>`);
  return cut(lines.join("\n"), o.cfg.send.max_chars, o.dashboard);
}

/** The card after it's decided: the same text, plus who decided, how and when. Buttons are removed. */
export function decidedLine(x: DecisionRow): string {
  const chose = x.options.find((p) => p.key === x.chosen_option)?.label ?? x.chosen_option ?? "?";
  const how =
    x.status === "defaulted"
      ? "Defaulted (no answer by the deadline)"
      : `Decided by ${safe(x.decided_by ?? "?")} on ${safe(x.channel ?? "dashboard")}`;
  return `${how}: <b>${safe(chose)}</b>${x.decided_at ? ` · ${esc(londonTime(x.decided_at))}` : ""}`;
}

export function alertText(
  a: { kind: string; message: string; created_at: string },
  o: { urgent: boolean; dashboard: string | null; cfg: TelegramConfig },
): string {
  return cut(
    `${o.urgent ? "🚨 " : ""}<b>Alert: ${safe(a.kind.replace(/_/g, " "))}</b>\n${safe(a.message)}\n<i>${esc(londonTime(a.created_at))}</i>`,
    o.cfg.send.max_chars,
    o.dashboard,
  );
}

/** The 08:00 digest, from the digest the engine already builds (yesterday, UTC day). */
export function digestText(
  d: Digest,
  o: {
    agents: { agent: string; spent_gbp: number }[];
    blockedTickets: number;
    /**
     * Departments plan (Archie, 2026-12-15): inbox events set aside after every attempt failed, in the
     * digest's day. They send no message of their own. Event ids and run errors only: no names or emails.
     */
    setAside?: { event_id: string; department: string; error: string | null }[];
    dashboard: string | null;
    cfg: TelegramConfig;
  },
): string {
  const aside = o.setAside ?? [];
  const happened = Object.entries(d.happened)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, v]) => `${safe(k.replace(/_/g, " "))}: ${v}`)
    .join(", ");
  const lines = [
    `<b>Morning digest</b> (${esc(d.day)}${d.label === "real" ? "" : `, ${esc(d.label)}`})`,
    `Spent ${gbp(d.spent_gbp)} · earned ${gbp(d.earned_gbp)}`,
    o.agents.length > 0
      ? `By agent: ${o.agents.map((a) => `${safe(a.agent)} ${gbp(a.spent_gbp)}`).join(", ")}`
      : "By agent: nothing spent",
    `Happened: ${happened || "nothing recorded"}`,
    `Waiting for you: <b>${d.waiting.open}</b> decision${d.waiting.open === 1 ? "" : "s"}; ${o.blockedTickets} ticket${o.blockedTickets === 1 ? "" : "s"} blocked on budget`,
    ...d.waiting.top.slice(0, 5).map((t) => `• ${safe(t.summary)} (${gbp(t.money_at_stake_gbp)})`),
    d.defaulted.length > 0
      ? `Defaulted yesterday: ${d.defaulted.length} (safe defaults; never counted as your approval)`
      : "",
    `Decided yesterday: ${d.decided}`,
    aside.length > 0
      ? `Set aside in department inboxes: <b>${aside.length}</b> (failed every attempt)`
      : "",
    ...aside
      .slice(0, 5)
      .map(
        (a) =>
          `• ${safe(a.department)} ${esc(a.event_id)}: ${safe((a.error ?? "no error recorded").slice(0, 120))}`,
      ),
    aside.length > 5 ? `• and ${aside.length - 5} more on the dashboard` : "",
  ].filter((l) => l !== "");
  return cut(lines.join("\n"), o.cfg.send.max_chars, o.dashboard);
}
