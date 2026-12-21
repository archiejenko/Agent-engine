import { type AgentsConfig, loadAgentsConfig } from "@ae/config";
import type { Storage, TicketRow } from "@ae/storage";
import { missions } from "./cockpit.ts";

/**
 * Core build Phase 4 (core-build-plan.md §4.4): the numbers behind the Analytics page. Everything is
 * computed here, in code, from rows (CLAUDE.md rule 4), and every figure names the rows it came from
 * (`trace`), so a test (and Archie) can add them up again.
 *
 * - Spend counts what the caps count: live, not dry run, not synthetic. Days are UTC, as the caps are.
 * - Rates are over every send (dry run included, since nothing real goes out before Gate A); each panel
 *   says how many of its sends were real.
 * - Opens are not tracked (Archie's decision I3), so there is no open rate.
 * - Manual revenue is shown in the P&L, labelled "manual", and read nowhere else (rule 12).
 */

const r2 = (x: number) => Math.round(x * 100) / 100;
const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
/** A rate, or null when there is nothing to divide by (never a made-up 0%). */
const rate = (n: number, d: number) => (d > 0 ? r4(n / d) : null);
const DAY = 86_400_000;

/** Where a figure came from: a table and the ids of the rows added up (or a short description). */
export interface Trace {
  table: string;
  ids: string[];
  note?: string;
}

export interface SpendLine {
  key: string;
  gbp: number;
  events: number;
  trace: Trace;
}

export interface SpendWindow {
  window: "today" | "7d" | "30d";
  since: string;
  total_gbp: number;
  by_agent: SpendLine[];
  by_provider: SpendLine[];
  by_ticket: SpendLine[];
}

export interface AgentBudget {
  agent: string;
  title: string;
  daily_cap_gbp: number;
  spent_today_gbp: number;
  left_today_gbp: number;
  assumed: boolean;
}

export interface TicketBudget {
  ticket_id: string;
  title: string;
  type: string;
  status: string;
  budget_cap_gbp: number;
  spent_gbp: number;
  left_gbp: number;
}

export interface IcpRates {
  segment_id: string;
  name: string;
  market: string;
  label: string;
  ticket_id: string | null;
  ticket_status: string | null;
  businesses: number;
  verified: number;
  sent: number;
  sent_real: number;
  bounced: number;
  replied: number;
  positive: number;
  bounce_rate: number | null;
  reply_rate: number | null;
  positive_rate: number | null;
  open_rate: "not tracked";
  trace: { businesses: Trace; touches: Trace; replies: Trace };
}

export interface UnitCosts {
  /** Cumulative real spend up to that step ÷ the count at that step (null when the count is 0). */
  per_verified_lead_gbp: number | null;
  per_reply_gbp: number | null;
  per_positive_reply_gbp: number | null;
  verified: number;
  replies: number;
  positive: number;
  spend_to_verified_gbp: number;
  spend_to_reply_gbp: number;
  spend_to_positive_gbp: number;
}

export interface CampaignUnitCosts extends UnitCosts {
  opportunity_id: string;
  campaign_id: string | null;
  origin: string | null;
  ticket_id: string | null;
  trace: Trace;
}

export interface RevenueVsSpend {
  since: string;
  real_revenue_gbp: number;
  manual_revenue_gbp: number;
  spend_gbp: number;
  /** (real + manual) − spend. */
  net_gbp: number;
  trace: { real: Trace; manual: Trace; spend: Trace };
}

export interface OutboundAnalytics {
  as_of: string;
  synthetic_included: boolean;
  spend: SpendWindow[];
  agent_budgets: AgentBudget[];
  ticket_budgets: TicketBudget[];
  icps: IcpRates[];
  campaigns: CampaignUnitCosts[];
  overall: UnitCosts;
  revenue: RevenueVsSpend;
  notes: string[];
}

/**
 * UI Phase 1: money in since `since` (real ledger revenue plus Archie's manual entries, kept apart).
 * The Hub's "30-day revenue" reads this, so manual revenue is still read only by analytics (rule 12).
 */
export async function revenueSince(
  storage: Storage,
  since: string,
): Promise<{ real_gbp: number; manual_gbp: number; manual_entries: number }> {
  const real = await storage.outboundAnalytics.realRevenueSince(since);
  const manual = await storage.manualRevenue.list({ since: since.slice(0, 10) });
  return {
    real_gbp: r2(real.reduce((s, r) => s + r.amount_gbp, 0)),
    manual_gbp: r2(manual.reduce((s, r) => s + r.amount_gbp, 0)),
    manual_entries: manual.length,
  };
}

/** Midnight UTC of the day `now` is in. */
const dayStart = (now: Date) => `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;

async function spendWindow(
  storage: Storage,
  window: SpendWindow["window"],
  since: string,
  includeSynthetic: boolean,
): Promise<SpendWindow> {
  const lines = async (by: "agent" | "provider" | "ticket_id"): Promise<SpendLine[]> => {
    const out: SpendLine[] = [];
    for (const g of await storage.outboundAnalytics.spendBy({ by, since, includeSynthetic })) {
      const rows = await storage.outboundAnalytics.spendRows({
        by,
        key: g.key,
        since,
        includeSynthetic,
      });
      out.push({
        key: g.key ?? "(none)",
        gbp: r6(g.gbp),
        events: g.events,
        trace: { table: "cost_events", ids: rows.map((r) => r.event_id) },
      });
    }
    return out;
  };
  const by_agent = await lines("agent");
  return {
    window,
    since,
    total_gbp: r6(by_agent.reduce((s, l) => s + l.gbp, 0)),
    by_agent,
    by_provider: await lines("provider"),
    by_ticket: await lines("ticket_id"),
  };
}

/** Rates per ICP: the businesses its list found, and what happened to their emails. */
async function icpRates(storage: Storage, includeSynthetic: boolean): Promise<IcpRates[]> {
  const out: IcpRates[] = [];
  const segs = (await storage.icps.list()).filter(
    (s) => (s.label === "hypothesis" || s.label === "tested") && (includeSynthetic || !s.synthetic),
  );
  for (const s of segs) {
    const ids = await storage.vault.origins.withSource(`icp:${s.segment_id}`, {
      includeSynthetic,
    });
    let verified = 0;
    for (const id of ids)
      if ((await storage.contacts.forBusiness(id)).some((c) => c.verify_result === "valid"))
        verified++;
    const act = await storage.outboundAnalytics.activityForBusinesses(ids, { includeSynthetic });
    const sent = act.filter((a) => a.sent).length;
    const t = await storage.tickets.bySubject(`icp:${s.segment_id}`, "idea");
    const n = {
      bounced: act.filter((a) => a.bounced).length,
      replied: act.filter((a) => a.replied).length,
      positive: act.filter((a) => a.positive).length,
    };
    out.push({
      segment_id: s.segment_id,
      name: String((s.filters as { name?: string }).name ?? s.segment_id),
      market: s.market,
      label: s.label ?? "",
      ticket_id: t?.ticket_id ?? null,
      ticket_status: t?.status ?? null,
      businesses: ids.length,
      verified,
      sent,
      sent_real: act.filter((a) => a.sent_real).length,
      ...n,
      bounce_rate: rate(n.bounced, sent),
      reply_rate: rate(n.replied, sent),
      positive_rate: rate(n.positive, sent),
      open_rate: "not tracked",
      trace: {
        businesses: { table: "business_origins", ids, note: `source_id = icp:${s.segment_id}` },
        touches: { table: "touches", ids: act.flatMap((a) => a.touch_ids) },
        replies: { table: "replies", ids: act.flatMap((a) => a.reply_ids) },
      },
    });
  }
  return out;
}

const STEP_COST = (f: { step: string; count: number | null; cost_gbp: number }[], step: string) => {
  // Cumulative real spend up to and including `step` (the funnel's steps are in order).
  let c = 0;
  for (const r of f) {
    c += r.cost_gbp;
    if (r.step === step) return { spend: c, count: r.count ?? 0 };
  }
  return { spend: c, count: 0 };
};

function unitCosts(rows: { step: string; count: number | null; cost_gbp: number }[]): UnitCosts {
  const v = STEP_COST(rows, "valid");
  const rp = STEP_COST(rows, "replied");
  const p = STEP_COST(rows, "positive");
  return {
    per_verified_lead_gbp: v.count ? r6(v.spend / v.count) : null,
    per_reply_gbp: rp.count ? r6(rp.spend / rp.count) : null,
    per_positive_reply_gbp: p.count ? r6(p.spend / p.count) : null,
    verified: v.count,
    replies: rp.count,
    positive: p.count,
    spend_to_verified_gbp: r6(v.spend),
    spend_to_reply_gbp: r6(rp.spend),
    spend_to_positive_gbp: r6(p.spend),
  };
}

/** Every panel's numbers, as of `now`. Pure reads. */
export async function outboundAnalytics(
  storage: Storage,
  o: { now: Date; includeSynthetic?: boolean; agents?: AgentsConfig },
): Promise<OutboundAnalytics> {
  const syn = o.includeSynthetic === true;
  const today = dayStart(o.now);
  const spend = [
    await spendWindow(storage, "today", today, syn),
    await spendWindow(storage, "7d", new Date(o.now.getTime() - 7 * DAY).toISOString(), syn),
    await spendWindow(storage, "30d", new Date(o.now.getTime() - 30 * DAY).toISOString(), syn),
  ];

  // Budget left: each agent's daily cap (agents.json, assumed) minus today's spend.
  const agents = o.agents ?? loadAgentsConfig();
  const todayByAgent = new Map(spend[0]?.by_agent.map((l) => [l.key, l.gbp]));
  const agent_budgets = agents.agents.map((a) => {
    const spent = todayByAgent.get(a.id) ?? 0;
    return {
      agent: a.id,
      title: a.title,
      daily_cap_gbp: a.daily_cap_gbp,
      spent_today_gbp: r6(spent),
      left_today_gbp: r2(Math.max(0, a.daily_cap_gbp - spent)),
      assumed: agents.caps_are_assumed,
    };
  });

  // Ticket caps are lifetime caps: spend since the beginning.
  const lifetime = new Map(
    (
      await storage.outboundAnalytics.spendBy({
        by: "ticket_id",
        since: "0000",
        includeSynthetic: syn,
      })
    ).map((g) => [g.key, g.gbp]),
  );
  const open: TicketRow[] = await storage.tickets.list({
    status: ["approved", "in_progress", "blocked", "awaiting_approval"],
    includeSynthetic: syn,
    limit: 200,
  });
  const ticket_budgets = open
    .filter((t) => t.budget_cap_gbp > 0)
    .map((t) => {
      const spent = lifetime.get(t.ticket_id) ?? 0;
      return {
        ticket_id: t.ticket_id,
        title: t.title,
        type: t.type,
        status: t.status,
        budget_cap_gbp: t.budget_cap_gbp,
        spent_gbp: r6(spent),
        left_gbp: r2(Math.max(0, t.budget_cap_gbp - spent)),
      };
    });

  // Unit costs per campaign (the mission funnel's real costs) and overall.
  const campaigns: CampaignUnitCosts[] = [];
  const steps = new Map<string, { step: string; count: number; cost_gbp: number }>();
  for (const m of await missions(storage, { includeSynthetic: syn })) {
    const t = await storage.tickets.bySubject(`campaign:${m.opportunity_id}`, "campaign");
    campaigns.push({
      opportunity_id: m.opportunity_id,
      campaign_id: m.campaign_id,
      origin: m.origin,
      ticket_id: t?.ticket_id ?? null,
      ...unitCosts(m.funnel),
      trace: {
        table: "cost_events + campaign_allocations + contacts + touches + replies",
        ids: [m.opportunity_id],
        note: "the campaign's mission funnel (Missions page): real cost per step, cumulative",
      },
    });
    for (const f of m.funnel) {
      const s = steps.get(f.step) ?? { step: f.step, count: 0, cost_gbp: 0 };
      s.count += f.count ?? 0;
      s.cost_gbp += f.cost_gbp;
      steps.set(f.step, s);
    }
  }
  const overall = unitCosts([...steps.values()]);

  // Revenue vs spend over 30 days.
  const since30 = spend[2]?.since as string;
  const real = await storage.outboundAnalytics.realRevenueSince(since30);
  const manual = await storage.manualRevenue.list({ since: since30.slice(0, 10) });
  const realGbp = r2(real.reduce((s, r) => s + r.amount_gbp, 0));
  const manualGbp = r2(manual.reduce((s, r) => s + r.amount_gbp, 0));
  const spend30 = spend[2]?.total_gbp ?? 0;
  const revenue: RevenueVsSpend = {
    since: since30,
    real_revenue_gbp: realGbp,
    manual_revenue_gbp: manualGbp,
    spend_gbp: r2(spend30),
    net_gbp: r2(realGbp + manualGbp - spend30),
    trace: {
      real: { table: "revenue_events", ids: real.map((r) => r.event_id) },
      manual: { table: "manual_revenue", ids: manual.map((r) => r.entry_id) },
      spend: {
        table: "cost_events",
        ids: spend[2]?.by_agent.flatMap((l) => l.trace.ids) ?? [],
      },
    },
  };

  return {
    as_of: o.now.toISOString(),
    synthetic_included: syn,
    spend,
    agent_budgets,
    ticket_budgets,
    icps: await icpRates(storage, syn),
    campaigns,
    overall,
    revenue,
    notes: [
      "Spend is live money only (dry runs and simulated costs are left out). Days are UTC, as the caps are.",
      "Agent daily caps and ticket caps are assumed until Archie retunes them.",
      "Open rates aren't tracked (decision I3).",
      "Rates count dry-run sends too until Gate A; each ICP shows how many sends were real.",
      "Manual revenue is typed in by Archie, labelled manual, and never used for scoring or learning (rule 12).",
    ],
  };
}
