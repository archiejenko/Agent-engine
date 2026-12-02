import type { DecisionsConfig } from "@ae/config";
import type { DecisionRow, Storage } from "@ae/storage";

/**
 * v4 Phase 4, Archie's addition 3 (2026-12-02): Smartlead sends no spam-complaint event, so once a week
 * each sending domain gets a card asking Archie for its Google Postmaster Tools spam rate.
 * - Under 0.1%, or "no data yet" (too little Gmail volume to measure): nothing changes.
 * - 0.1% or more pauses every inbox on that domain, with a breaker card to resume it.
 * - No answer by the deadline also pauses (rule 19: a safe default sends nothing).
 */
export const POSTMASTER_LINE = 0.001;
export const POSTMASTER_TYPE = "postmaster_spam_rate";

/** ISO week, e.g. "2026-W49" (Monday-based; the week of the Thursday). */
export function isoWeek(at: Date): string {
  const d = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** One card per sending domain per ISO week (never two, whatever was answered). */
export async function openPostmasterCards(storage: Storage, dcfg: DecisionsConfig, now: Date) {
  const week = isoWeek(now);
  const domains = [...new Set((await storage.guardrails.inboxes.list()).map((i) => i.domain))];
  const asked = new Set(
    (await storage.decisions.list({ type: POSTMASTER_TYPE, limit: 1000 })).map((d) => d.source_ref),
  );
  const hours = dcfg.deadline_hours[POSTMASTER_TYPE] ?? 72;
  let opened = 0;
  for (const domain of domains.sort()) {
    const ref = `postmaster:${domain}:${week}`;
    if (asked.has(ref)) continue;
    await storage.decisions.open({
      type: POSTMASTER_TYPE,
      source_ref: ref,
      summary: `Weekly check (${week}): what spam rate does Google Postmaster Tools show for ${domain}? At 0.1% or more, every inbox on ${domain} is paused. No answer by the deadline pauses them too.`,
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        { key: "under", label: "Under 0.1%", effect: "Nothing changes; sending carries on." },
        {
          key: "no_data",
          label: "No data yet",
          effect:
            "Postmaster shows nothing (too little Gmail volume to measure). Sending carries on; asked again next week.",
        },
        {
          key: "pause",
          label: "0.1% or more",
          effect: `Every inbox on ${domain} is paused until you resume it (a breaker card).`,
        },
      ],
      recommended: "pause",
      safe_default: "pause",
      deadline: new Date(now.getTime() + hours * 3_600_000).toISOString(),
      context: { domain, week, line: POSTMASTER_LINE },
      synthetic: false,
    });
    opened++;
  }
  return opened;
}

/** Applies the answer. Pausing writes a breaker trip and card, so it resumes the same way as any other. */
export async function applyPostmasterAnswer(
  storage: Storage,
  x: DecisionRow,
  option: string,
  defaulted: boolean,
  now: Date,
) {
  if (option !== "pause") return;
  const { domain, week } = x.context as { domain: string; week: string };
  const paused: string[] = [];
  for (const i of await storage.guardrails.inboxes.list())
    if (i.domain === domain) {
      await storage.guardrails.inboxes.setHealth(i.inbox_id, "paused", 0);
      paused.push(`inbox ${i.inbox_id}`);
    }
  const trip_id = `postmaster-${domain}-${week}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  const at = now.toISOString();
  const card = await storage.decisions.open({
    type: "breaker",
    source_ref: `breaker:${trip_id}`,
    summary: `Postmaster spam rate for ${domain} ${
      defaulted ? "wasn't answered" : "is 0.1% or more"
    } (${week}): paused ${paused.join(", ") || domain}. It stays paused until you resume it.`,
    money_at_stake_gbp: 0,
    money_kind: "none",
    options: [
      {
        key: "stay_paused",
        label: "Keep it paused",
        effect: "Nothing sends from this domain. You can look into it first.",
      },
      {
        key: "resume",
        label: "Resume",
        effect: "Sending starts again under the same limits and checks.",
      },
    ],
    recommended: "stay_paused",
    safe_default: "stay_paused",
    deadline: new Date(now.getTime() + 72 * 3_600_000).toISOString(),
    context: { kind: "complaint_rate", source: "postmaster", domain, week, defaulted, paused },
    synthetic: x.synthetic,
  });
  await storage.guardrails.breakers.trip({
    trip_id,
    kind: "complaint_rate",
    opportunity_id: null,
    inbox_id: null,
    source_id: null,
    domain,
    evidence: { source: "postmaster", week, answer: defaulted ? "no answer" : "0.1% or more" },
    decision_id: card.id,
    synthetic: x.synthetic,
    at,
  });
}
