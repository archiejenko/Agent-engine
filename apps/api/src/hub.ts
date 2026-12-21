import {
  type AgentsConfig,
  loadAgentsConfig,
  loadInfraConfig,
  loadMissionsConfig,
  loadOffersConfig,
  loadSendRulesConfig,
  type SendRulesConfig,
} from "@ae/config";
import type { OffersConfig } from "@ae/contracts";
import { K, KeyRing, type KeyView, queuePaused } from "@ae/infra";
import { type FUNNEL_STEPS, missions, revenueSince, tracks } from "@ae/nodes";
import type { KeyStore } from "@ae/ports";
import type { Storage } from "@ae/storage";
import type { Hono } from "hono";
import { z } from "zod";
import { type GoLiveVar, goLiveView, varsFrom } from "./golive.ts";
import { withNames } from "./needs-you.ts";
import { runwayFigures } from "./panels.ts";

/**
 * UI Phase 1 (PLAN-ui.md): the Hub's one read-only route, GET /api/hub. It composes figures that
 * already exist (caps, spend, runway, the mission funnel, the origin split) and adds the go-live
 * blockers card. Every number is counted here, in code (rule 4); the page only lays them out.
 * Holdout touches are never counted (rule 22). Simulated rows are left out unless ?synthetic=1, and
 * even then they never reach real money (spend and revenue read real rows only).
 * Nothing here decides, sends, spends or moves anything.
 */

export type BlockerKey = "lia" | "notice_url" | "booking_link" | "letters" | "price";

export interface Blocker {
  key: BlockerKey;
  /** Plain words: what's off and why. */
  title: string;
  /** Where it's set (the config field Archie fills in). */
  setting: string;
  /** blocked: the setting is missing (or still a placeholder); set: done. */
  status: "blocked" | "set";
  /** Leads this setting holds back right now (real rows only, holdout left out). */
  leads: number;
  /** How the leads were counted, or what else it shares them with. */
  leads_note: string;
}

export interface Blockers {
  /** Settings still blocking. */
  open: number;
  /** Distinct leads held by any open setting (a lead held by two settings counts once). */
  leads_held: number;
  items: Blocker[];
}

/**
 * The settings only Archie can fill in before the first real sends, with the leads each holds
 * (Archie, 2026-12-19): the LIA, the Article 14 notice page, the booking link, letters and the
 * placeholder offer price.
 *
 * - LIA and notice page: named-person addresses held by the comply check (named_person_switch /
 *   named_person_verified). Both are needed, so they hold the same leads.
 * - Letters: UK leads held with no letter route (no business-controlled email). US leads held for the
 *   same route reason aren't letter leads and are left out.
 * - Booking link and price: real positive replies not yet paid. Without a booking link a positive
 *   reply goes to checkout at the offer's price, which is still an assumed placeholder.
 */
export async function goLiveBlockers(
  storage: Storage,
  o: { cfg?: SendRulesConfig; offers?: OffersConfig } = {},
): Promise<Blockers> {
  const cfg = o.cfg ?? loadSendRulesConfig();
  const offers = o.offers ?? loadOffersConfig();
  const key = (r: { opportunity_id: string; business_id: string }) =>
    `${r.opportunity_id}|${r.business_id}`;

  const named = await storage.campaignAllocations.heldMatching("comply:%named_person%");
  const routeHeld = await storage.campaignAllocations.heldMatching("route:held");
  const markets = await storage.vault.businesses.marketsOf(routeHeld.map((r) => r.business_id));
  const letterLeads = routeHeld.filter((r) => markets.get(r.business_id) === "UK");
  const positive = await storage.campaignAllocations.positiveUnpaid();

  const ready = offers.offers.filter((x) => x.fulfilment_ready);
  const placeholder = ready.filter((x) => x.assumed && x.price_gbp !== null);
  const price = placeholder[0] ?? ready[0];
  const gbp = (n: number | null | undefined) => (n === null || n === undefined ? "?" : `£${n}`);

  const items: Blocker[] = [
    {
      key: "lia",
      title: cfg.lia_ref
        ? `Named-person emails: LIA ${cfg.lia_ref} recorded`
        : "Named-person emails off: LIA not written",
      setting: "send-rules.json › lia_ref",
      status: cfg.lia_ref ? "set" : "blocked",
      leads: named.length,
      leads_note: "named-person addresses held by the comply check",
    },
    {
      key: "notice_url",
      title: cfg.named_person.notice_url
        ? "Article 14 notice page set (checked live before each send)"
        : "Named-person emails off: no Article 14 notice page",
      setting: "send-rules.json › named_person.notice_url",
      status: cfg.named_person.notice_url ? "set" : "blocked",
      leads: named.length,
      leads_note: "the same leads as the LIA: named people need both",
    },
    {
      key: "letters",
      title: cfg.letters.allowed
        ? "Letters on for UK leads with no business email"
        : "Letters off: UK leads with no business email",
      setting: "send-rules.json › letters.allowed",
      status: cfg.letters.allowed ? "set" : "blocked",
      leads: letterLeads.length,
      leads_note: "UK leads held with no letter route",
    },
    {
      key: "booking_link",
      title: cfg.reply.booking_url
        ? "Booking link set for positive replies"
        : "No booking link for positive replies",
      setting: "send-rules.json › reply.booking_url",
      status: cfg.reply.booking_url ? "set" : "blocked",
      leads: positive.length,
      leads_note: "real positive replies not yet paid",
    },
    {
      key: "price",
      title:
        placeholder.length > 0
          ? `Placeholder price: ${price?.name ?? "offer"} ${gbp(price?.price_gbp)} (assumed)`
          : `Price set: ${price?.name ?? "offer"} ${gbp(price?.price_gbp)}`,
      setting: "offers.json (and products.json claim_site)",
      status: placeholder.length > 0 ? "blocked" : "set",
      leads: positive.length,
      leads_note: "the same leads as the booking link: checkout charges this price",
    },
  ];
  const open = items.filter((b) => b.status === "blocked");
  const held = new Set<string>();
  for (const b of open) {
    const rows =
      b.key === "lia" || b.key === "notice_url"
        ? named.map(key)
        : b.key === "letters"
          ? letterLeads.map(key)
          : positive.map((id) => `positive|${id}`);
    for (const r of rows) held.add(r);
  }
  return { open: open.length, leads_held: held.size, items };
}

export type AgentState = "acting" | "capped" | "idle";

export interface HubAgent {
  id: string;
  title: string;
  model: string | null;
  daily_cap_gbp: number;
  cap_assumed: boolean;
  spent_today_gbp: number;
  state: AgentState;
  /** What it's doing now (acting), why it stopped (capped), or what it last did today. */
  line: string;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Acting beats capped beats idle; capped means today's real spend reached the daily cap. */
export function agentState(o: { acting: boolean; spent: number; cap: number }): AgentState {
  if (o.acting) return "acting";
  if (o.cap > 0 && o.spent >= o.cap) return "capped";
  return "idle";
}

export const HUB_FUNNEL: { step: (typeof FUNNEL_STEPS)[number]; label: string }[] = [
  { step: "mapped", label: "Mapped" },
  { step: "approved", label: "Allocated" },
  { step: "valid", label: "Verified" },
  { step: "sent", label: "Sent" },
  { step: "replied", label: "Replied" },
  { step: "positive", label: "Positive" },
  { step: "paid", label: "Customer" },
];

/**
 * Which agent an action belongs to. An action names a role (Reader, Writer…), so it's matched through
 * its playbook: the task's playbook, or the graph id (pb-<playbook>). Each playbook belongs to exactly
 * one agent; failing that, an action that names the agent itself.
 */
export async function agentOfAction(
  storage: Storage,
  x: { task_id: string | null; graph_id: string | null; agent: string },
  agentsCfg: AgentsConfig,
): Promise<string | null> {
  const ownerOf = new Map<string, string>();
  for (const a of agentsCfg.agents) for (const p of a.playbooks) ownerOf.set(p, a.id);
  const task = x.task_id ? await storage.tasks.get(x.task_id) : null;
  const playbook = task?.playbook ?? x.graph_id?.replace(/^pb-/, "").replace(/-/g, "_") ?? "";
  return (
    ownerOf.get(playbook) ??
    agentsCfg.agents.find(
      (a) => a.id === x.agent || a.title.toLowerCase() === x.agent.toLowerCase(),
    )?.id ??
    null
  );
}

/** Every agent: today's real spend against its cap, and what it's doing now (Hub and Agents). */
export async function agentRows(
  storage: Storage,
  o: { now: Date; includeSynthetic: boolean; agents?: AgentsConfig },
): Promise<HubAgent[]> {
  const includeSynthetic = o.includeSynthetic;
  const day = `${o.now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const live = loadMissionsConfig();
  const agentsCfg = o.agents ?? loadAgentsConfig();
  const today = await storage.outboundAnalytics.spendBy({ by: "agent", since: day });
  const open = await storage.agentActions.open(
    new Date(o.now.getTime() - live.live_window_seconds * 1000).toISOString(),
    { includeSynthetic },
  );
  const actingBy = new Map<string, string>();
  for (const x of open) {
    const owner = await agentOfAction(storage, x, agentsCfg);
    if (owner && !actingBy.has(owner)) actingBy.set(owner, await withNames(storage, x.action));
  }
  return agentsCfg.agents.map((a) => {
    const spent = r2(today.find((g) => g.key === a.id)?.gbp ?? 0);
    const doing = actingBy.get(a.id);
    const state = agentState({ acting: doing !== undefined, spent, cap: a.daily_cap_gbp });
    const line =
      state === "acting"
        ? (doing ?? "Working")
        : state === "capped"
          ? `Hit its £${a.daily_cap_gbp} daily cap · resumes 00:00 UTC`
          : spent > 0
            ? `£${spent.toFixed(2)} of £${a.daily_cap_gbp} spent today`
            : a.purpose;
    return {
      id: a.id,
      title: a.title,
      model: a.model,
      daily_cap_gbp: a.daily_cap_gbp,
      cap_assumed: agentsCfg.caps_are_assumed,
      spent_today_gbp: spent,
      state,
      line,
    };
  });
}

export async function hubView(
  storage: Storage,
  o: {
    now: Date;
    includeSynthetic?: boolean;
    agents?: AgentsConfig;
    /** The go-live checklist's Worker vars and key list (none: vars read empty, no keys saved). */
    golive?: { vars?: (name: GoLiveVar) => string; keys?: () => Promise<KeyView[]> };
  } = { now: new Date() },
) {
  const includeSynthetic = o.includeSynthetic ?? false;
  const day = `${o.now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const week = new Date(o.now.getTime() - 7 * 86_400_000).toISOString();
  const month = new Date(o.now.getTime() - 30 * 86_400_000).toISOString();
  const infra = loadInfraConfig();
  const sendRules = loadSendRulesConfig();
  const live = loadMissionsConfig();

  const blocked = await goLiveBlockers(storage, { cfg: sendRules });

  // Engine strip.
  const kill = {
    kill_global: (await storage.controls.get<boolean>(K.global)) ?? infra.kill_switch_default_on,
    queue_paused: await queuePaused(storage),
  };
  const incidents = await storage.tickets.list({
    type: "incident",
    status: ["proposed", "awaiting_approval", "approved", "in_progress", "blocked"],
    includeSynthetic,
    limit: 500,
  });

  // Money today: the global cap is the one binding cap until per-cap reservations arrive (Phase 3).
  const spentToday = await storage.costEvents.spendSince(day, {
    excludeSteps: infra.caps.exclude_steps,
  });
  const runway = await runwayFigures(storage, o.now);
  const spend7 = await storage.outboundAnalytics.spendBy({ by: "agent", since: week });
  const revenue = await revenueSince(storage, month);

  const agents = await agentRows(storage, {
    now: o.now,
    includeSynthetic,
    ...(o.agents ? { agents: o.agents } : {}),
  });

  // Pipeline: the mission funnel summed over every campaign (holdout never counted).
  const all = await missions(storage, { includeSynthetic });
  const funnel = HUB_FUNNEL.map((f) => ({
    ...f,
    n: all.reduce((s, m) => s + (m.funnel.find((x) => x.step === f.step)?.count ?? 0), 0),
  }));
  const sends = funnel.find((f) => f.step === "sent")?.n ?? 0;
  const replied = funnel.find((f) => f.step === "replied")?.n ?? 0;
  const minSends = live.hub.reply_rate_min_sends;

  // Lead sources: the split comes from send-rules.json until each origin has enough real sends.
  const t = await tracks(storage);
  const target = sendRules.queue.bandit_after_sends_per_origin;

  return {
    as_of: o.now.toISOString(),
    synthetic_included: includeSynthetic,
    engine: {
      dry_run: kill.kill_global,
      queue_paused: kill.queue_paused,
      incidents_open: incidents.length,
    },
    blocked,
    golive: await goLiveView({
      storage,
      now: o.now,
      blockers: blocked,
      sendRules,
      infra,
      vars: o.golive?.vars ?? (() => ""),
      keys: o.golive?.keys ?? (async () => []),
    }),
    money: {
      binding_cap: "global" as const,
      cap_gbp: infra.caps.global_per_day_gbp,
      spent_today_gbp: r2(spentToday),
      /** Reservations held for running calls arrive with Phase 3 (shown as "not shown yet"). */
      held_gbp: null as number | null,
      runway_days: runway.days,
      runway_recorded: runway.recorded,
      spend_7d_gbp: r2(spend7.reduce((s, g) => s + g.gbp, 0)),
      revenue_30d_gbp: r2(revenue.real_gbp + revenue.manual_gbp),
      revenue_includes_manual: revenue.manual_entries > 0,
    },
    agents,
    pipeline: {
      funnel,
      sends,
      reply_rate:
        sends >= minSends && sends > 0 ? Math.round((replied / sends) * 1000) / 1000 : null,
      reply_rate_min_sends: minSends,
    },
    lead_sources: {
      mode: t.split_mode,
      why: t.split_why,
      target_sends: target,
      rows: t.tracks.map((x) => ({ origin: x.origin, share: x.share, sends: x.sends })),
    },
  };
}
export type HubView = Awaited<ReturnType<typeof hubView>>;

const Query = z.object({ synthetic: z.enum(["0", "1"]).optional() });

export function mountHub(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  deps: {
    storage: (env: unknown) => Storage;
    now?: () => Date;
    /** Where keys are saved: the checklist asks only whether each is saved (KeyRing.list, no values). */
    keys?: (env: unknown) => KeyStore;
  },
) {
  app.get("/api/hub", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    c.header("cache-control", "no-store");
    const storage = deps.storage(c.env);
    return c.json(
      await hubView(storage, {
        now: deps.now?.() ?? new Date(),
        includeSynthetic: q.data.synthetic === "1",
        golive: {
          vars: varsFrom(c.env),
          ...(deps.keys
            ? {
                keys: () =>
                  new KeyRing((deps.keys as (e: unknown) => KeyStore)(c.env), storage).list(),
              }
            : {}),
        },
      }),
    );
  });
}
