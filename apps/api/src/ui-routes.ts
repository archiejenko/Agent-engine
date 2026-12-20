import {
  type AgentsConfig,
  loadAgentsConfig,
  loadInfraConfig,
  loadMissionsConfig,
  loadOffersConfig,
} from "@ae/config";
import type { CampaignAllocation } from "@ae/contracts";
import { crmBusinessId, K } from "@ae/infra";
import { missions, outboundAnalytics, revenueSince } from "@ae/nodes";
import type { Storage, TouchRow } from "@ae/storage";
import type { Hono } from "hono";
import { z } from "zod";
import { agentOfAction, agentRows, type HubAgent } from "./hub.ts";
import { ticketName, withNames } from "./needs-you.ts";
import { runwayFigures } from "./panels.ts";

/**
 * UI Phases 2–3 (PLAN-ui.md §3 A): the read-only routes behind the mockup's pages.
 *
 *   GET /api/agents            every agent with today's and 7 days' spend, its playbooks and state
 *   GET /api/agents/:id        one agent: spend, model, playbooks, last actions with their reasons
 *   GET /api/money             runway, caps closest first (spent and held), 14 days of spend, unit costs
 *   GET /api/pipeline/health   CRM › Health: headline rates, six health checks, companies by stage
 *   GET /api/trace/:business   "Why?": the lead's reasons → verified facts → claims → sources
 *
 * Every number is counted here, in code (rule 4). Holdout touches are never counted or shown (rule 22).
 * Simulated rows are left out unless ?synthetic=1, and never reach real money. Nothing here writes,
 * decides, sends or spends; there are no write routes.
 */

const r2 = (n: number) => Math.round(n * 100) / 100;
const r4 = (n: number) => Math.round(n * 10_000) / 10_000;
const DAY = 86_400_000;
const dayStart = (now: Date) => `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;

// ---- Agents -------------------------------------------------------------------------------------

export interface AgentPlaybook {
  playbook: string;
  /** L0–L3 from the controls (L0 when never set). */
  autonomy: string;
  /** Its own kill switch is on. */
  stopped: boolean;
}

async function playbooksOf(storage: Storage, playbooks: string[]): Promise<AgentPlaybook[]> {
  const out: AgentPlaybook[] = [];
  for (const p of playbooks)
    out.push({
      playbook: p,
      autonomy: (await storage.controls.get<string>(K.autonomy(p))) ?? "L0",
      stopped: (await storage.controls.get<boolean>(K.playbook(p))) === true,
    });
  return out;
}

export async function agentsView(
  storage: Storage,
  o: { now: Date; includeSynthetic: boolean; agents?: AgentsConfig },
) {
  const cfg = o.agents ?? loadAgentsConfig();
  const rows = await agentRows(storage, { ...o, agents: cfg });
  const week = await storage.outboundAnalytics.spendBy({
    by: "agent",
    since: new Date(o.now.getTime() - 7 * DAY).toISOString(),
  });
  const agents = [];
  for (const a of rows) {
    const c = cfg.agents.find((x) => x.id === a.id);
    agents.push({
      ...a,
      purpose: c?.purpose ?? "",
      spend_7d_gbp: r2(week.find((g) => g.key === a.id)?.gbp ?? 0),
      playbooks: await playbooksOf(storage, c?.playbooks ?? []),
    });
  }
  return {
    as_of: o.now.toISOString(),
    synthetic_included: o.includeSynthetic,
    caps_assumed: cfg.caps_are_assumed,
    acting: agents.filter((a) => a.state === "acting").length,
    agents,
  };
}

export interface AgentActionLine {
  at: string;
  action: string;
  phase: "end" | "fail";
  reasons: string[];
  cost_gbp: number;
  /** The business it was about, for "Why?" (null when it wasn't about one). */
  business_id: string | null;
  dry_run: boolean;
}

export async function agentDetail(
  storage: Storage,
  id: string,
  o: { now: Date; includeSynthetic: boolean; agents?: AgentsConfig },
) {
  const cfg = o.agents ?? loadAgentsConfig();
  const c = cfg.agents.find((a) => a.id === id);
  if (!c) return null;
  const list = await agentsView(storage, { ...o, agents: cfg });
  const row = list.agents.find((a) => a.id === id) as (typeof list.agents)[number];
  // The newest finished actions that belong to this agent (start rows carry no reasons).
  const recent = await storage.agentActions.latest(400, { includeSynthetic: o.includeSynthetic });
  const actions: AgentActionLine[] = [];
  let doneToday = 0;
  const today = dayStart(o.now);
  const idNames = new Map<string, string>();
  for (const x of recent) {
    if (x.phase === "start") continue;
    if ((await agentOfAction(storage, x, cfg)) !== id) continue;
    if (x.at >= today && x.phase === "end") doneToday++;
    if (actions.length < 10)
      actions.push({
        at: x.at,
        action: await withNames(storage, x.action, idNames),
        phase: x.phase,
        reasons: await Promise.all(x.reasons.map((r) => withNames(storage, r.text, idNames))),
        cost_gbp: x.cost_gbp,
        business_id: x.entity_id && crmBusinessId(x.entity_id) ? crmBusinessId(x.entity_id) : null,
        dry_run: x.dry_run,
      });
  }
  return {
    ...row,
    as_of: o.now.toISOString(),
    synthetic_included: o.includeSynthetic,
    /** Today's real spend ÷ actions finished today (null when none finished). */
    cost_per_action_gbp: doneToday > 0 ? r4(row.spent_today_gbp / doneToday) : null,
    actions_today: doneToday,
    /** Model switching arrives with the model harness (UI Phase 5, frozen). */
    model_switch: "frozen" as const,
    actions,
  };
}

// ---- Money --------------------------------------------------------------------------------------

export interface CapLine {
  key: string;
  name: string;
  period: "daily" | "lifetime";
  cap_gbp: number;
  spent_gbp: number;
  /** Held for calls still running (reserved, not settled). */
  held_gbp: number;
  /** (spent + held) ÷ cap, 0–1+ (sorted on this, closest first). */
  used: number;
  assumed: boolean;
  note: string;
  /** Spent has reached the cap: the bar turns amber and says "Capped". */
  capped?: boolean;
  /** For an agent's cap: its model id (shown by name on the page). */
  model?: string | null;
}

/** A ticket that names the holdout or a cohort is never shown (rule 22). */
export const HOLDOUT_WORDS = /holdout|cohort/i;

export async function moneyView(storage: Storage, o: { now: Date; includeSynthetic: boolean }) {
  const infra = loadInfraConfig();
  const agentsCfg = loadAgentsConfig();
  const today = dayStart(o.now);
  const a = await outboundAnalytics(storage, {
    now: o.now,
    includeSynthetic: o.includeSynthetic,
    agents: agentsCfg,
  });
  const runway = await runwayFigures(storage, o.now);
  const held = await storage.budgetEvents.heldByPlaybook(today);
  const heldTotal = r2(held.reduce((s, h) => s + h.gbp, 0));
  const ownerOf = new Map<string, string>();
  for (const x of agentsCfg.agents) for (const p of x.playbooks) ownerOf.set(p, x.id);
  const heldByAgent = new Map<string, number>();
  for (const h of held) {
    const owner = h.playbook ? ownerOf.get(h.playbook) : undefined;
    if (owner) heldByAgent.set(owner, (heldByAgent.get(owner) ?? 0) + h.gbp);
  }
  const spentToday = await storage.costEvents.spendSince(today, {
    excludeSteps: infra.caps.exclude_steps,
  });

  const names = new Map<string, string>();
  const ticketCaps = [];
  for (const t of a.ticket_budgets) {
    if (HOLDOUT_WORDS.test(`${t.title} ${t.type}`)) continue;
    const row = await storage.tickets.get(t.ticket_id);
    if (row?.subject_ref && HOLDOUT_WORDS.test(row.subject_ref)) continue;
    const name = await ticketName(
      storage,
      { title: t.title, subject_ref: row?.subject_ref ?? null },
      names,
    );
    ticketCaps.push({ ...t, name });
  }

  const caps: CapLine[] = [
    {
      key: "global",
      name: "Global · daily",
      period: "daily" as const,
      cap_gbp: infra.caps.global_per_day_gbp,
      spent_gbp: r2(spentToday),
      held_gbp: heldTotal,
      used: 0,
      assumed: false,
      note: `The real ceiling: agent caps add up to £${r2(agentsCfg.agents.reduce((s, x) => s + x.daily_cap_gbp, 0))}`,
    },
    ...a.agent_budgets.map((b) => ({
      key: `agent:${b.agent}`,
      name: `${b.title} · daily`,
      period: "daily" as const,
      cap_gbp: b.daily_cap_gbp,
      spent_gbp: r2(b.spent_today_gbp),
      held_gbp: r2(heldByAgent.get(b.agent) ?? 0),
      used: 0,
      assumed: b.assumed,
      note:
        b.spent_today_gbp >= b.daily_cap_gbp && b.daily_cap_gbp > 0
          ? "Hit today · resumes 00:00 UTC"
          : "",
      model: agentsCfg.agents.find((x) => x.id === b.agent)?.model ?? null,
    })),
    // Rule 22: the holdout stays hidden, so a holdout or cohort ticket never becomes a cap line.
    // Gate review: a ticket is shown by its campaign's name, never its raw id.
    ...ticketCaps.map((t) => ({
      key: `ticket:${t.ticket_id}`,
      name: `${t.name} · lifetime`,
      period: "lifetime" as const,
      cap_gbp: t.budget_cap_gbp,
      spent_gbp: r2(t.spent_gbp),
      held_gbp: 0,
      used: 0,
      assumed: false,
      note: "Ticket cap · raising it needs your approval",
    })),
  ]
    .map((c) => {
      const used = c.cap_gbp > 0 ? r4((c.spent_gbp + c.held_gbp) / c.cap_gbp) : 0;
      // Gate review: at or over its limit (spent plus held for running calls) means capped.
      return { ...c, used, capped: c.cap_gbp > 0 && used >= 1 };
    })
    .sort((x, y) => y.used - x.used || x.name.localeCompare(y.name));

  // 14 days of spend, live apart from simulated; every day present.
  const since = new Date(Date.parse(today) - 13 * DAY).toISOString();
  const daily = await storage.outboundAnalytics.dailySpend({
    since,
    includeSynthetic: o.includeSynthetic,
  });
  const days = Array.from({ length: 14 }, (_, i) => {
    const d = new Date(Date.parse(since) + i * DAY).toISOString().slice(0, 10);
    const row = daily.find((x) => x.day === d);
    return { day: d, live_gbp: r2(row?.live_gbp ?? 0), simulated_gbp: r2(row?.simulated_gbp ?? 0) };
  });
  const firstLive = days.find((d) => d.live_gbp > 0)?.day ?? null;
  const week = a.spend.find((s) => s.window === "7d");

  return {
    as_of: o.now.toISOString(),
    synthetic_included: o.includeSynthetic,
    dry_run:
      ((await storage.controls.get<boolean>(K.global)) ?? infra.kill_switch_default_on) === true,
    runway: {
      days: runway.days,
      recorded: runway.recorded,
      warn_days: loadMissionsConfig().runway_warn_days,
    },
    caps,
    held_total_gbp: heldTotal,
    daily: days,
    first_live_day: firstLive,
    revenue: {
      since: a.revenue.since,
      ...(await revenueSince(storage, a.revenue.since)),
      spend_gbp: a.revenue.spend_gbp,
    },
    spend_by_agent_7d: (week?.by_agent ?? [])
      .map((l) => ({
        agent: l.key,
        title: agentsCfg.agents.find((x) => x.id === l.key)?.title ?? l.key ?? "Not an agent",
        gbp: r2(l.gbp),
      }))
      .sort((x, y) => y.gbp - x.gbp),
    unit_costs: {
      per_verified_lead_gbp: a.overall.per_verified_lead_gbp,
      verified: a.overall.verified,
      per_reply_gbp: a.overall.per_reply_gbp,
      replies: a.overall.replies,
    },
    notes: a.notes,
  };
}

// ---- CRM › Health -------------------------------------------------------------------------------

export type HealthState = "healthy" | "at_risk" | "too_early" | "ready";
export interface HealthCheck {
  key: string;
  name: string;
  state: HealthState;
  detail: string;
}
export type PipelineStage = "allocated" | "sent" | "replied" | "customer" | "held";

export interface StageRow {
  business_id: string;
  name: string;
  market: string;
  origin: string;
  meta: string;
  next: string;
}

const WAITING = new Set(["approved", "queued", "enriched"]);
const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
const daysAgo = (iso: string, now: Date) => {
  const d = Math.floor((now.getTime() - Date.parse(iso)) / DAY);
  return d <= 0 ? "today" : d === 1 ? "1 day ago" : `${d} days ago`;
};

/** The middle value (mean of the two middle values for an even count); null for none. */
export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

export async function pipelineHealth(
  storage: Storage,
  o: { now: Date; includeSynthetic: boolean },
) {
  const cfg = loadMissionsConfig();
  const h = cfg.health;
  const ms = await missions(storage, { includeSynthetic: o.includeSynthetic });

  // Allocations, touches and replies of every campaign (holdout touches dropped first: rule 22).
  const allocations: CampaignAllocation[] = [];
  const touches: TouchRow[] = [];
  for (const m of ms) {
    allocations.push(
      ...(await storage.campaignAllocations.forOpportunity(m.opportunity_id)).filter(
        (x) => o.includeSynthetic || !x.synthetic,
      ),
    );
    touches.push(
      ...(await storage.touches.forOpportunity(m.opportunity_id)).filter(
        (t) => !t.holdout && (o.includeSynthetic || !t.synthetic),
      ),
    );
  }
  const sent = touches.filter((t) => t.sent_at !== null);
  const simulatedSends = sent.filter((t) => t.dry_run).length;
  const replies = (await storage.replies.forTouches(touches.map((t) => t.touch_id))).filter(
    (r) => o.includeSynthetic || !r.synthetic,
  );
  const realReplies = replies.filter((r) => !["bounce", "auto_reply"].includes(r.class));
  const touchOf = new Map(touches.map((t) => [t.touch_id, t]));
  const repliedBiz = new Map<string, (typeof replies)[number]>();
  for (const r of realReplies) {
    const t = touchOf.get(r.touch_id);
    if (t && !repliedBiz.has(t.business_id)) repliedBiz.set(t.business_id, r);
  }
  const paid = new Set(await storage.campaignAllocations.paidBusinesses());
  const unpaidPositive = new Set(await storage.campaignAllocations.positiveUnpaid());
  const allocatedBiz = new Set(allocations.map((x) => x.business_id));
  const customers = [...paid].filter((b) => allocatedBiz.has(b));

  // Headline figures.
  const spend = ms.reduce((s, m) => s + m.spend.real_gbp, 0);
  const weekAgo = new Date(o.now.getTime() - 7 * DAY).toISOString();
  const positiveWeek = realReplies.filter(
    (r) => r.class === "positive" && r.received_at >= weekAgo,
  ).length;
  const ready = loadOffersConfig().offers.filter((x) => x.fulfilment_ready);
  const price = ready.find((x) => x.assumed && x.price_gbp !== null) ?? ready[0];
  const kpis = {
    sends: sent.length,
    simulated_sends: simulatedSends,
    replies: realReplies.length,
    reply_rate:
      sent.length >= cfg.hub.reply_rate_min_sends && sent.length > 0
        ? r4(realReplies.length / sent.length)
        : null,
    reply_rate_min_sends: cfg.hub.reply_rate_min_sends,
    cost_per_reply_gbp: realReplies.length > 0 ? r2(spend / realReplies.length) : null,
    cost_per_reply_target_gbp: h.cost_per_reply_target_gbp,
    positive_this_week: positiveWeek,
    waiting_on_you: unpaidPositive.size,
    pipeline_value_gbp: price?.price_gbp != null ? r2(unpaidPositive.size * price.price_gbp) : null,
    price_assumed: price?.assumed ?? false,
  };

  // The six checks.
  const waiting = allocations.filter((x) => WAITING.has(x.state));
  const inboxes = (await storage.guardrails.inboxes.list()).filter((i) => i.health !== "paused");
  const room = inboxes.reduce((s, i) => s + i.daily_limit, 0) * h.queue_window_days;
  const held = allocations.filter((x) => x.state === "held");
  const bounced = sent.filter((t) => t.status === "bounced").length;
  const complained = sent.filter((t) => t.status === "complained").length;
  const firstSend = new Map<string, string>();
  for (const t of sent) {
    const k = `${t.opportunity_id}|${t.business_id}`;
    const at = t.sent_at as string;
    if (!firstSend.has(k) || at < (firstSend.get(k) as string)) firstSend.set(k, at);
  }
  const ages = allocations
    .map((x) => {
      const s = firstSend.get(`${x.opportunity_id}|${x.business_id}`);
      return s ? (Date.parse(s) - Date.parse(x.approved_at)) / DAY : null;
    })
    .filter((x): x is number => x !== null);
  const medianAge = median(ages);
  const closed =
    customers.length + realReplies.filter((r) => ["not_now", "opt_out"].includes(r.class)).length;

  const checks: HealthCheck[] = [
    {
      key: "queue",
      name: "Queue against inbox capacity",
      state: waiting.length === 0 ? "too_early" : waiting.length > room ? "at_risk" : "healthy",
      detail:
        waiting.length === 0
          ? "No leads waiting to send"
          : `${waiting.length} leads waiting · room for ${room} sends in ${h.queue_window_days} days`,
    },
    {
      key: "burn",
      name: "Lead burn",
      state:
        allocations.length === 0
          ? "too_early"
          : held.length / allocations.length > h.lead_burn_at_risk
            ? "at_risk"
            : "healthy",
      detail:
        allocations.length === 0
          ? "No leads allocated yet"
          : `${pct(held.length / allocations.length)} of allocated leads held (${held.length} of ${allocations.length}) · at risk above ${pct(h.lead_burn_at_risk)}`,
    },
    {
      key: "deliverability",
      name: "Deliverability",
      state:
        sent.length === 0
          ? "too_early"
          : bounced / sent.length >= h.bounce_at_risk ||
              complained / sent.length >= h.complaint_at_risk
            ? "at_risk"
            : "healthy",
      detail:
        sent.length === 0
          ? "Nothing sent yet"
          : `Bounce ${pct(bounced / sent.length)} · ${complained === 0 ? "no spam complaints" : `${complained} complaint${complained === 1 ? "" : "s"}`}`,
    },
    {
      key: "stage_age",
      name: "Stage age",
      state:
        medianAge === null
          ? "too_early"
          : medianAge > h.stage_age_at_risk_days
            ? "at_risk"
            : "healthy",
      detail:
        medianAge === null
          ? "No lead has gone from allocated to sent yet"
          : `Allocated → sent: median ${Math.round(medianAge * 10) / 10} days`,
    },
    {
      key: "reply_to_customer",
      name: "Reply → customer",
      state:
        realReplies.length < h.reply_to_customer_min_replies
          ? "too_early"
          : customers.length / realReplies.length < h.reply_to_customer_target
            ? "at_risk"
            : "healthy",
      detail:
        realReplies.length < h.reply_to_customer_min_replies
          ? `Needs ${h.reply_to_customer_min_replies} replies before a rate shows (${realReplies.length} so far) · target 1 in ${Math.round(1 / h.reply_to_customer_target)}, assumed`
          : `${customers.length} of ${realReplies.length} replies became customers · target 1 in ${Math.round(1 / h.reply_to_customer_target)}, assumed`,
    },
    {
      key: "lift",
      name: "Lift over holdout",
      state: closed < h.holdout_min_closed ? "too_early" : "ready",
      detail:
        closed < h.holdout_min_closed
          ? `Needs ${h.holdout_min_closed} closed outcomes (${closed} so far)`
          : "Enough closed outcomes: the measurement report compares against the holdout",
    },
  ];

  // Companies by stage.
  const names = new Map<string, { name: string; market: string }>();
  const nameOf = async (id: string) => {
    if (!names.has(id)) {
      const b = await storage.vault.businesses.get(id);
      names.set(id, {
        name: b?.name ?? id,
        market: b?.market ?? (id.startsWith("us-") ? "US" : "UK"),
      });
    }
    return names.get(id) as { name: string; market: string };
  };
  const reasons = new Map<string, string>();
  const reasonOf = async (x: (typeof allocations)[number]) => {
    const k = `${x.opportunity_id}|${x.business_id}`;
    if (!reasons.has(k)) {
      const ev = await storage.campaignAllocations.events(x.opportunity_id, x.business_id);
      const last = [...ev].reverse().find((e) => e.to_state === "held");
      reasons.set(k, await withNames(storage, last?.reason ?? "held"));
    }
    return reasons.get(k) as string;
  };
  const LIMIT = 50;
  const stages: Record<PipelineStage, { count: number; rows: StageRow[] }> = {
    allocated: { count: 0, rows: [] },
    sent: { count: 0, rows: [] },
    replied: { count: 0, rows: [] },
    customer: { count: 0, rows: [] },
    held: { count: 0, rows: [] },
  };
  const push = async (
    stage: PipelineStage,
    id: string,
    origin: string,
    meta: string,
    next: string,
  ) => {
    stages[stage].count++;
    if (stages[stage].rows.length >= LIMIT) return;
    const n = await nameOf(id);
    stages[stage].rows.push({
      business_id: id,
      name: n.name,
      market: n.market,
      origin,
      meta,
      next,
    });
  };
  const seen = new Set<string>();
  for (const x of allocations) {
    if (seen.has(x.business_id)) continue;
    seen.add(x.business_id);
    const first = firstSend.get(`${x.opportunity_id}|${x.business_id}`);
    const reply = repliedBiz.get(x.business_id);
    if (paid.has(x.business_id))
      await push("customer", x.business_id, x.origin, "Paid", "keep the site running");
    else if (reply)
      await push(
        "replied",
        x.business_id,
        x.origin,
        `${reply.class.replace("_", " ")} reply · ${daysAgo(reply.received_at, o.now)}`,
        reply.class === "positive"
          ? "your answer"
          : reply.class === "question"
            ? "answer goes to you"
            : "nothing (cooldown)",
      );
    else if (first)
      await push(
        "sent",
        x.business_id,
        x.origin,
        `sent ${daysAgo(first, o.now)}`,
        "wait for a reply or follow-up",
      );
    else if (x.state === "held")
      await push(
        "held",
        x.business_id,
        x.origin,
        await reasonOf(x),
        "see Blocked by you on the Hub",
      );
    else if (WAITING.has(x.state))
      await push(
        "allocated",
        x.business_id,
        x.origin,
        `allocated ${daysAgo(x.approved_at, o.now)}`,
        "enrich, check the address, then draft",
      );
  }

  return {
    as_of: o.now.toISOString(),
    synthetic_included: o.includeSynthetic,
    thresholds_assumed: h.assumed,
    kpis,
    checks,
    stages,
  };
}

// ---- "Why?" -------------------------------------------------------------------------------------

export async function traceView(storage: Storage, rawId: string) {
  const businessId = crmBusinessId(rawId);
  if (!businessId) return null;
  const entityId = businessId.startsWith("gb-ch:") ? businessId.slice(6) : null;
  const business = await storage.vault.businesses.get(businessId);
  // The agent's reasons: the newest scored lead's signals and rationale (Phase 2 lead scores).
  const lead = entityId
    ? ((await storage.opportunities.list({ entityId, limit: 1 }))[0] ?? null)
    : null;
  const facts = entityId
    ? (await storage.facts.listCurrent({ entityId, limit: 100, offset: 0 })).rows
    : [];
  const claimIds = [
    ...new Set(facts.flatMap((f) => [...f.supporting_claims, ...f.conflicting_claims])),
  ];
  const claims = [];
  for (const id of claimIds) {
    const c = await storage.claims.get(id);
    if (c) claims.push(c);
  }
  const newest =
    claims
      .map((c) => c.observed_at)
      .sort()
      .at(-1) ?? null;
  const sources = new Map<
    string,
    {
      source: string;
      tier: number;
      lane: string;
      claims: number;
      evidence: string | null;
      evidence_kind: "quote" | "record" | null;
    }
  >();
  for (const c of claims) {
    const k = `${c.source}|${c.lane}`;
    const s = sources.get(k) ?? {
      source: c.source,
      tier: c.source_tier,
      lane: c.lane,
      claims: 0,
      evidence: null as string | null,
      evidence_kind: null as "quote" | "record" | null,
    };
    s.claims++;
    if (!s.evidence && c.evidence) {
      // Evidence is a quoted span of the page (shown as a quote) or a record reference (its URL).
      const e = c.evidence as { kind: string; ref: string; text?: string };
      s.evidence = (e.kind === "span" && e.text ? e.text : e.ref).slice(0, 280);
      s.evidence_kind = e.kind === "span" ? "quote" : "record";
    }
    sources.set(k, s);
  }
  return {
    business_id: businessId,
    name: business?.name ?? entityId ?? businessId,
    reasons: lead
      ? {
          module: lead.module,
          score: lead.score,
          confidence: lead.confidence,
          rationale: (lead as { rationale?: string | null }).rationale ?? null,
          signals: lead.trace.map((t) => ({
            signal: t.signal_id,
            contribution: t.contribution,
            facts: t.fact_ids.length,
          })),
        }
      : null,
    facts: facts.map((f) => ({
      field: f.field,
      value: f.value,
      confidence: f.confidence,
      status: f.status,
      lane: f.lane,
      supporting: f.supporting_claims.length,
      conflicting: f.conflicting_claims.length,
    })),
    claims: {
      count: claims.length,
      conflicts: facts.reduce((s, f) => s + f.conflicting_claims.length, 0),
      newest_observed_at: newest,
    },
    sources: [...sources.values()].sort(
      (a, b) => a.tier - b.tier || a.source.localeCompare(b.source),
    ),
    note: entityId
      ? null
      : "Verified facts are kept for UK companies (Companies House numbers) only so far.",
  };
}

// ---- Routes -------------------------------------------------------------------------------------

const Query = z.object({ synthetic: z.enum(["0", "1"]).optional() });

export function mountUiRoutes(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  deps: { storage: (env: unknown) => Storage; now?: () => Date },
) {
  const opts = (q: { synthetic?: "0" | "1" }) => ({
    now: deps.now?.() ?? new Date(),
    includeSynthetic: q.synthetic === "1",
  });
  app.get("/api/agents", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    c.header("cache-control", "no-store");
    return c.json(await agentsView(deps.storage(c.env), opts(q.data)));
  });
  app.get("/api/agents/:id", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    const r = await agentDetail(deps.storage(c.env), c.req.param("id"), opts(q.data));
    if (!r) return c.json({ error: "not_found" }, 404);
    c.header("cache-control", "no-store");
    return c.json(r);
  });
  app.get("/api/money", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    c.header("cache-control", "no-store");
    return c.json(await moneyView(deps.storage(c.env), opts(q.data)));
  });
  app.get("/api/pipeline/health", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    c.header("cache-control", "no-store");
    return c.json(await pipelineHealth(deps.storage(c.env), opts(q.data)));
  });
  app.get("/api/trace/:id", async (c) => {
    const r = await traceView(deps.storage(c.env), decodeURIComponent(c.req.param("id")));
    if (!r) return c.json({ error: "bad_business_id" }, 400);
    c.header("cache-control", "no-store");
    return c.json(r);
  });
}

export type AgentsView = Awaited<ReturnType<typeof agentsView>>;
export type AgentDetail = NonNullable<Awaited<ReturnType<typeof agentDetail>>>;
export type MoneyView = Awaited<ReturnType<typeof moneyView>>;
export type PipelineHealth = Awaited<ReturnType<typeof pipelineHealth>>;
export type TraceView = NonNullable<Awaited<ReturnType<typeof traceView>>>;
export type { HubAgent };
