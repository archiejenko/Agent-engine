import {
  loadDecisionsConfig,
  loadMappingConfig,
  loadMapsCategories,
  loadModelsConfig,
  loadOriginsConfig,
  loadSendRulesConfig,
  loadTriggersConfig,
  loadUniverseConfig,
  type TriggersConfig,
} from "@ae/config";
import {
  answerAsk,
  answerWaitingAsks,
  askQuestion,
  autonomyLadderTick,
  bundledDepartments,
  type CompanyEvent,
  chunkEvents,
  dailyDigest,
  departmentHandlers,
  expireDecisions,
  externalActionsAllowed,
  feedIsStale,
  firstLoadInProgress,
  type GraphNodeJob,
  type LocalWorkflowEngine,
  loadTriggerScope,
  makeIncidentExplainer,
  openBackfillDecision,
  openPostmasterCards,
  openSpotChecks,
  pollFallback,
  processEvents,
  runApprovedBackfill,
  runGraphNodeJob,
  runInboxOnce,
  runModelBatches,
  syncDecisions,
  syncSchedules,
  telegramTick,
  timersTick,
  transitionTicket,
  type WorkflowPort,
  watcherTick,
  weeklyAllocation,
} from "@ae/infra";
import {
  addSignalOrigins,
  cellDefinitions,
  claimApprovedIcps,
  classifyReplies,
  enforcePauses,
  failResearchTicket,
  finishIcpTicket,
  httpDownload,
  icpResearchNode,
  importRegistryCounts,
  LEAD_ENRICH_PLAYBOOK,
  listBuildNode,
  localScrapeList,
  localSignalsForQueue,
  MAPS_SOURCE,
  MARKET_MAP_PLAYBOOK,
  namedSwitch,
  openHeldCards,
  openIcpIdeaTickets,
  openPhase8TierCard,
  phase8Preflight,
  planGenerate,
  proposeOfferFigures,
  providerSweep,
  pullQueue,
  researchTicket,
  runMarketMap,
  runQueue,
} from "@ae/nodes";
import { explainOpportunity } from "@ae/opportunity";
import type { ModelClient, SmartleadApi, TelegramApi, WebFetcher } from "@ae/ports";
import type { Storage } from "@ae/storage";
import type { AgentService } from "./service.ts";

/** The kill-switch names of the two Gemini nodes (keys.json lists GEMINI_API_KEY under the same names). */
export const ICP_RESEARCH_PLAYBOOK = "icp_research";
export const LIST_BUILD_PLAYBOOK = "list_build";

/**
 * Jobs (v2 Phase 2). On Cloudflare a Cron Trigger enqueues jobs onto the `ae-jobs` queue and the queue
 * consumer runs them (failed messages are retried, then land on the dead-letter queue, which records
 * them and raises an alert). Locally the same `handleJob` runs from LocalJobQueue, which copies those
 * retry and dead-letter rules. Nothing here is Node-specific.
 */
export type Job =
  | { kind: "tick"; max?: number }
  | { kind: "company_events"; source: string; events: CompanyEvent[] }
  | { kind: "poll_fallback" }
  | { kind: "reverify"; entity_id: string; reason: string }
  | { kind: "workflows_tick" }
  | { kind: "decisions" }
  /** v4 Phase 3: submit pending batched model calls and collect ended batches. */
  | { kind: "model_batches" }
  /** v4 Phase 3: pull any lead queued at Smartlead that the suppression list now covers. */
  | { kind: "provider_sweep" }
  /** Outbound Phase 2: registry counts for every Market Map cell, then map the due cells (budgeted). */
  | { kind: "map_cells"; max?: number }
  /** Outbound Phase 3: propose the next outbound plan as one card (allocates nothing). */
  | { kind: "plan_outbound" }
  /**
   * Outbound Phase 4 (PLAN-outbound.md §4): cross-feed the origins (signal origin rows, Maps listing
   * signals for the send queue; free), then run research Archie approved (Gemini; skipped without it).
   */
  | { kind: "origins" }
  /** Outbound Phase 5: size the next 7 days, then contacts → verify → comply pre-check → report. */
  | { kind: "enrich_queue"; max?: number }
  /** Outbound Phase 6: classify every reply not yet classified (within 5 minutes; the cron's period). */
  | { kind: "replies" }
  /** v3 Phase 6: the planner answers Archie's question on an idea card. */
  | { kind: "idea_question"; card_id: string; text: string; by: string }
  /**
   * Core build Phase 3: Telegram. Sends new decision cards, alerts and the 08:00 London digest, removes
   * buttons from cards decided elsewhere, then answers waiting Asks. Off until Archie turns it on.
   */
  | { kind: "telegram" }
  /** Core build Phase 3: answer one Ask at once (queued by the webhook when Archie replies). */
  | { kind: "telegram_ask"; prompt_message_id: number }
  /**
   * Core build Phase 5: the watcher's model-free checks (every 15 minutes; it skips itself in between),
   * incidents, the fixer's closed list of fixes, and escalations. A model is called only to explain a
   * NEW incident, under the watcher's cap.
   */
  | { kind: "watcher" }
  /** Departments plan PR 2: wake (Worker) or run (local) every department's inbox. */
  | { kind: "departments" }
  /** Task graph runtime (graph plan G2): run one role node, then wake its graph_run. */
  | GraphNodeJob;

export interface JobRuntime {
  service: AgentService;
  /** Sends a follow-on job (the queue on Cloudflare, the local queue otherwise). */
  send(job: Job): Promise<void>;
  /** Re-fetches one company from Companies House; false when it couldn't (no key, not found). */
  refresh(entityId: string): Promise<boolean>;
  workflows?: LocalWorkflowEngine | null;
  /** Telling workflows about decisions (claim publish); Cloudflare Workflows or the local engine. */
  workflowPort?: WorkflowPort;
  triggers?: TriggersConfig;
  now?: () => Date;
  /** v4 Phase 3: the email provider's client (null without a key: the sweep then only marks locally). */
  provider?: () => { api: SmartleadApi | null };
  /** Outbound Phase 2: fetches a finished Maps file from its signed link (default: https, size-capped). */
  mapsDownload?: (url: string) => Promise<string>;
  /**
   * Outbound Phase 4: the Gemini client for icp_research and list_build (decision D3), built by the
   * composition root from the key ring (rule 20). Absent: approved research waits, queued.
   */
  gemini?: (model: string) => ModelClient | null | Promise<ModelClient | null>;
  /** The page fetcher icp_research checks evidence quotes against. */
  web?: WebFetcher;
  /**
   * Core build Phase 3: the Telegram bot client and Archie's chat (from the key ring and vars). Absent
   * or null: Telegram stays silent.
   */
  telegram?: {
    api: TelegramApi;
    chatId: string;
    userId: string | null;
    dashboardUrl: string | null;
  } | null;
  /**
   * Departments plan PR 2: wakes a department's inbox (its Durable Object on Cloudflare, so runs stay
   * one at a time per department). Absent (local): the inbox runs here, in this job.
   */
  wakeDepartment?: (department: string) => Promise<void>;
}

/** What the scheduled trigger enqueues on each run. */
export function scheduledJobs(): Job[] {
  return [
    { kind: "tick" },
    { kind: "poll_fallback" },
    { kind: "workflows_tick" },
    { kind: "decisions" },
    { kind: "model_batches" },
    { kind: "provider_sweep" },
    { kind: "map_cells" },
    { kind: "plan_outbound" },
    { kind: "origins" },
    { kind: "enrich_queue" },
    { kind: "replies" },
    { kind: "telegram" },
    { kind: "watcher" },
    { kind: "departments" },
  ];
}

/** Jobs that can pause something (the fixer, a Telegram /pause, a defaulted or decided card). */
const PAUSING_JOBS = new Set<Job["kind"]>(["watcher", "telegram", "decisions"]);

export async function handleJob(rt: JobRuntime, job: Job): Promise<unknown> {
  const out = await runJob(rt, job);
  // Review fix 4: whatever such a job paused reaches Smartlead now, read back, not at the next sweep.
  // Pausing only: it calls Smartlead just for a campaign that might still be sending.
  if (PAUSING_JOBS.has(job.kind)) {
    const api = rt.provider?.().api ?? null;
    if (api)
      await enforcePauses(
        {
          storage: rt.service.storage,
          api,
          now: () => rt.now?.() ?? new Date(),
          synthetic: rt.service.synthetic,
        },
        job.kind === "watcher" ? "fixer" : job.kind,
      );
  }
  return out;
}

async function runJob(rt: JobRuntime, job: Job): Promise<unknown> {
  const storage = rt.service.storage;
  const triggers = rt.triggers ?? loadTriggersConfig();
  const now = rt.now?.() ?? new Date();
  switch (job.kind) {
    case "tick": {
      const r = await rt.service.tick(job.max ?? 50);
      await storage.runtimeStatus.beat("tick", r);
      return r;
    }
    case "company_events": {
      const scope = await loadTriggerScope(storage, loadUniverseConfig().name);
      const r = await processEvents(
        storage,
        triggers,
        job.events,
        scope,
        {
          reverify: (entity_id, reason) => rt.send({ kind: "reverify", entity_id, reason }),
          alert: async (message, details) => {
            await storage.alerts.raise("trigger", message, details);
          },
          explain: (entityId) => reexplain(rt.service, storage, entityId),
        },
        now,
      );
      await storage.runtimeStatus.beat(`events:${job.source}`, {
        events: r.events,
        matched: r.matched,
        model_calls: r.model_calls,
      });
      return r;
    }
    case "poll_fallback": {
      const feed = (await storage.runtimeStatus.all()).find((s) => s.name === "change_feed");
      if (!feedIsStale(feed, triggers, now)) return { skipped: "change feed is healthy" };
      const r = await pollFallback(storage, rt.service.ctx, triggers, rt.refresh, now);
      await storage.runtimeStatus.beat("poll_fallback", {
        polled: r.polled,
        events: r.events.length,
      });
      for (const events of chunkEvents(r.events, triggers))
        await rt.send({ kind: "company_events", source: "poll", events });
      return r;
    }
    case "reverify":
      return rt.refresh(job.entity_id);
    case "model_batches": {
      const r = await runModelBatches(storage, rt.service.batch, {
        now: () => now,
        gateway: rt.service.gateway,
      });
      await storage.runtimeStatus.beat("model_batches", r);
      return r;
    }
    case "provider_sweep": {
      const dryRun = !(await externalActionsAllowed(storage, rt.service.infra, "sme_outreach"));
      const r = await providerSweep(
        {
          storage,
          api: rt.provider?.().api ?? null,
          now: () => now,
          synthetic: rt.service.synthetic,
        },
        { dryRun },
      );
      await storage.runtimeStatus.beat("provider_sweep", r);
      return r;
    }
    case "map_cells": {
      const r = await mapCellsJob(rt, now, job.max);
      await storage.runtimeStatus.beat("map_cells", r);
      return r;
    }
    case "plan_outbound": {
      // Free and deterministic: ranks mapped cells and opens (or keeps) one plan card. Nothing is
      // allocated until Archie approves it through /api/decisions/:id/decide.
      const r = await planGenerate(storage, {
        now,
        includeSynthetic: rt.service.synthetic,
        synthetic: rt.service.synthetic,
        dcfg: loadDecisionsConfig(),
      });
      // Decision 1 (2026-12-13): once the offer has 30 days of real sends, raise ONE idea card
      // proposing updated figures from the ledger. Free (no model call) and idempotent.
      const figures = await proposeOfferFigures(storage, { now });
      const out = {
        plan_id: r.plan_id,
        campaigns: r.campaigns.length,
        reason: r.reason,
        offer_figures: figures.raised ? figures.raised.ticket_id : figures.reason,
      };
      await storage.runtimeStatus.beat("plan_outbound", out);
      return out;
    }
    case "origins": {
      const at = now.toISOString();
      const out: Record<string, unknown> = {
        signal_origins: await addSignalOrigins(storage, at),
        listing_signals: await localSignalsForQueue(storage, {
          now,
          synthetic: rt.service.synthetic,
        }),
      };
      const queued = await storage.offerResearch.queued(3);
      const oc = loadOriginsConfig();
      const tk = { storage, now: () => now };
      // Core build Phase 4: lists are built only for ICP ideas Archie approved (claimed below).
      const approvedIcps = await claimApprovedIcps(tk, { includeSynthetic: rt.service.synthetic });
      // Phase 8 step 0: Gemini spends money, so research sits behind the kill switches like mapping and
      // enrichment do (global, then each node's own). Checked before the client is even built.
      const researchAllowed =
        queued.length > 0 &&
        (await externalActionsAllowed(storage, rt.service.infra, ICP_RESEARCH_PLAYBOOK));
      const listsAllowed =
        approvedIcps.length > 0 &&
        (await externalActionsAllowed(storage, rt.service.infra, LIST_BUILD_PLAYBOOK));
      // Review fix 1+2: every Gemini call goes through the spend gateway: charged to its research or
      // idea ticket (the meter below), its worst case held on the ticket, agent and global day before
      // it runs, and its cost event written when it returns.
      const metered = async (model: string) => {
        const g = (await rt.gemini?.(model)) ?? null;
        return g ? rt.service.gateway.model(g) : null;
      };
      const research = researchAllowed ? await metered(oc.icp_research.model) : null;
      const lists = listsAllowed ? await metered(oc.list_build.model) : null;
      if (queued.length && !researchAllowed)
        out.research = `${queued.length} waiting: kill switch on (no research spend)`;
      else if (queued.length && (!research || !rt.web))
        out.research = `${queued.length} waiting: no Gemini client yet (GEMINI_API_KEY, Phase 8)`;
      else if (queued.length && research && rt.web) {
        const done: unknown[] = [];
        for (const q of queued) {
          const ticket = await researchTicket(tk, q.offer_research_id);
          const r = await icpResearchNode(
            { url: q.url, offer_research_id: q.offer_research_id },
            {
              storage,
              ctx: rt.service.ctx,
              now: () => now,
              synthetic: q.synthetic,
              lane: "paid_own_use" as const,
              run_id: q.offer_research_id,
              web: rt.web,
              gemini: research,
              meter: { ticket_id: ticket?.ticket_id ?? null, playbook: ICP_RESEARCH_PLAYBOOK },
            },
          );
          if (r.status !== "done") {
            if (r.status === "failed") {
              await storage.offerResearch.finish(q.offer_research_id, {
                status: "failed",
                fetched_at: null,
                summary: null,
                proof: [],
                pricing: [],
              });
              await failResearchTicket(tk, q.offer_research_id, `${r.failure}: ${r.detail}`);
            }
            done.push({ id: q.offer_research_id, status: r.status });
            continue;
          }
          // Each proposed ICP becomes an idea ticket waiting for Archie. No list is built yet.
          const segs = new Map((await storage.icps.list()).map((x) => [x.segment_id, x]));
          const ideas = await openIcpIdeaTickets(tk, {
            offer_research_id: q.offer_research_id,
            synthetic: q.synthetic,
            icps: r.output.icps.map((i) => ({
              segment_id: i.segment_id,
              name: i.name,
              market: (segs.get(i.segment_id)?.market ?? "UK") as "UK" | "US",
              tam: i.tam,
            })),
          });
          done.push({ id: q.offer_research_id, icps: r.output.icps.length, ideas: ideas.length });
        }
        out.research = done;
      }
      // Lists for approved ICP ideas (claimed above, so a second tick never builds one twice).
      if (approvedIcps.length) {
        const built: unknown[] = [];
        for (const a of approvedIcps) {
          if (!listsAllowed || !lists || !rt.web) {
            // Not built: give the ticket back to "blocked" with the reason, for Archie to see.
            await transitionTicket(tk, a.ticket.ticket_id, "blocked", {
              actor: "list_builder",
              reason: listsAllowed
                ? "no Gemini client yet (GEMINI_API_KEY, Phase 8)"
                : "kill switch on (no list spend)",
            });
            built.push({ ticket_id: a.ticket.ticket_id, status: "blocked" });
            continue;
          }
          const l = await listBuildNode(
            { segment_id: a.segment_id },
            {
              storage,
              ctx: rt.service.ctx,
              now: () => now,
              synthetic: a.ticket.synthetic,
              lane: "paid_own_use" as const,
              run_id: `list_${a.segment_id}`,
              web: rt.web,
              gemini: lists,
              meter: { ticket_id: a.ticket.ticket_id, playbook: LIST_BUILD_PLAYBOOK },
            },
          );
          await finishIcpTicket(
            tk,
            a.ticket.ticket_id,
            l.status === "done"
              ? { ok: true, listed: l.output.resolved.length }
              : {
                  ok: false,
                  reason:
                    l.status === "failed" ? `${l.failure}: ${l.detail}` : `waiting on ${l.on}`,
                },
          );
          built.push({
            ticket_id: a.ticket.ticket_id,
            status: l.status,
            listed: l.status === "done" ? l.output.resolved.length : 0,
          });
        }
        out.lists = built;
      }
      await storage.runtimeStatus.beat("origins", out);
      return out;
    }
    case "replies": {
      const r = await repliesJob(rt, now);
      await storage.runtimeStatus.beat("replies", r);
      return r;
    }
    case "enrich_queue": {
      const r = await enrichQueueJob(rt, now, job.max);
      await storage.runtimeStatus.beat("enrich_queue", r);
      return r;
    }
    case "workflows_tick":
      return rt.workflows ? rt.workflows.tick() : 0;
    case "graph_node":
      return runGraphNodeJob(rt.service.graphDeps, job, rt.workflowPort ?? rt.service.workflowPort);
    case "idea_question":
      return askQuestion(
        {
          storage,
          cfg: rt.service.infra,
          model: rt.service.model,
          workflows: rt.workflowPort ?? rt.service.workflowPort,
        },
        job.card_id,
        job.text,
        job.by,
      );
    case "departments": {
      const depts = await bundledDepartments();
      const out: Record<string, unknown> = {};
      // Departments plan PR 3: schedules follow the specs; due timers become inbox events.
      out.schedules = await syncSchedules({ storage, departments: depts, now: () => now });
      out.timers = await timersTick({ storage, now: () => now });
      for (const name of depts.keys()) {
        if (rt.wakeDepartment) {
          await rt.wakeDepartment(name);
          out[name] = "woken";
          continue;
        }
        // Local: run until nothing waits (each run takes one batch).
        for (let i = 0; i < 20; i++) {
          const r = await runInboxOnce(
            {
              storage,
              departments: depts,
              handlers: departmentHandlers(),
              now: () => rt.now?.() ?? new Date(),
              synthetic: rt.service.synthetic,
              onDeadLetter: async (e) => {
                await recordDeadLetter(storage, {
                  queue: `inbox:${name}`,
                  body: { kind: e.kind, event_id: e.event_id },
                  attempts: e.attempts,
                  error: "the department run failed on every attempt",
                });
              },
            },
            name,
          );
          out[name] = r;
          if (!r.ran || r.status === "failed") break;
        }
      }
      return out;
    }
    case "watcher": {
      const r = await watcherTick({
        storage,
        now: () => now,
        includeSynthetic: rt.service.synthetic,
        synthetic: rt.service.synthetic,
        explain: makeIncidentExplainer(storage, rt.service.model, {
          now: () => now,
          infra: rt.service.infra,
          synthetic: rt.service.synthetic,
        }),
      });
      if (!r.skipped) await storage.runtimeStatus.beat("watcher", r);
      // A wide fix (the whole queue or a whole domain paused): send its urgent alert to Telegram now,
      // not at the next Telegram tick. Safe to repeat: each alert is sent once (recorded by its id).
      if (r.urgent_alerts > 0 && rt.telegram) await handleJob(rt, { kind: "telegram" });
      return r;
    }
    case "telegram":
    case "telegram_ask": {
      const t = rt.telegram;
      if (!t) return { skipped: "no_bot" };
      const ask = {
        storage,
        api: t.api,
        chatId: t.chatId,
        infra: rt.service.infra,
        model: rt.service.model,
        budget: rt.service.gateway.budget,
        now: () => now,
      };
      if (job.kind === "telegram_ask") return answerAsk(ask, job.prompt_message_id);
      const r = await telegramTick({
        storage,
        api: t.api,
        chatId: t.chatId,
        userId: t.userId,
        dashboardUrl: t.dashboardUrl,
        decisions: { storage, cfg: rt.service.infra, dcfg: loadDecisionsConfig(), now: () => now },
        infra: rt.service.infra,
        now: () => now,
      });
      const asks = r.skipped ? 0 : await answerWaitingAsks(ask);
      await storage.runtimeStatus.beat("telegram", { ...r, asks });
      return { ...r, asks };
    }
    case "decisions": {
      // Sync the Needs-you queue, apply safe defaults to expired decisions, build yesterday's digest.
      const d = {
        storage,
        cfg: rt.service.infra,
        dcfg: loadDecisionsConfig(),
        decideTask: (
          id: string,
          x: "approve" | "edit" | "reject",
          t: string | null,
          o?: { defaulted?: boolean },
        ) => rt.service.decide(id, x, t, o),
        ...(rt.workflowPort ? { workflows: rt.workflowPort } : {}),
      };
      const opened = await syncDecisions(d);
      const defaulted = await expireDecisions(d);
      // v4 Phase 3: the production backfill. A card first; it runs only after Archie's approval, once.
      await openBackfillDecision(storage, d.dcfg, now);
      // v4 Phase 4 (addition 3): one card per sending domain per week for its Postmaster spam rate.
      await openPostmasterCards(storage, d.dcfg, now);
      // v4 Phase 5: the weekly portfolio split (once per week; advisory until real sales exist).
      await weeklyAllocation(storage, { cfg: rt.service.infra, dcfg: d.dcfg, now });
      // v4 Phase 5: the autonomy ladder, every tick (demotion is immediate).
      await autonomyLadderTick(storage, { dcfg: d.dcfg, now });
      // Archie's 20% post-send spot-check: Sample review cards for sends that skipped the draft card.
      await openSpotChecks(storage, { cfg: rt.service.infra, dcfg: d.dcfg, now });
      const backfill = await runApprovedBackfill(storage, () => now);
      if (backfill) await storage.runtimeStatus.beat("v4_backfill", backfill);
      const digest = await dailyDigest(storage, rt.service.infra, d.dcfg, now);
      await storage.runtimeStatus.beat("decisions", {
        opened,
        defaulted,
        digest: digest?.day ?? null,
      });
      return { opened, defaulted };
    }
  }
}

/** Re-explains the company's open lead with the model (the one trigger action that calls it). */
async function reexplain(service: AgentService, storage: Storage, entityId: string) {
  const opps = (await storage.opportunities.list({ status: "proposed", limit: 100_000 })).filter(
    (o) => o.entity_id === entityId,
  );
  for (const o of opps.slice(0, 1)) {
    const r = await explainOpportunity(service.model, o);
    await storage.opportunities.setRationale(o.opportunity_id, r.rationale);
  }
}

/** A message that failed max_retries times: kept for a person to look at, and an alert raised. */
export async function recordDeadLetter(
  storage: Storage,
  d: { queue: string; body: unknown; attempts: number; error: string | null },
) {
  const id = await storage.deadLetters.add(d);
  await storage.alerts.raise(
    "dead_letter",
    `A ${(d.body as { kind?: string })?.kind ?? "job"} failed ${d.attempts} times and was set aside (${d.error ?? "no error text"}).`,
    { dead_letter_id: id, queue: d.queue },
  );
  return id;
}

/**
 * Local stand-in for Cloudflare Queues with the same delivery rules: each message is retried up to
 * `maxRetries` times, then goes to the dead-letter handler. Jobs sent while draining run in the same drain.
 */
export class LocalJobQueue {
  private readonly items: { job: Job; attempts: number; error: string | null }[] = [];
  constructor(
    private readonly handler: (job: Job) => Promise<unknown>,
    private readonly onDead: (job: Job, attempts: number, error: string | null) => Promise<unknown>,
    private readonly maxRetries = 3,
  ) {}
  async send(job: Job) {
    this.items.push({ job, attempts: 0, error: null });
  }
  get size() {
    return this.items.length;
  }
  async drain(limit = 10_000): Promise<number> {
    let n = 0;
    while (this.items.length && n < limit) {
      const m = this.items.shift() as (typeof this.items)[number];
      n++;
      try {
        await this.handler(m.job);
      } catch (e) {
        m.attempts++;
        m.error = (e as Error).message;
        if (m.attempts > this.maxRetries) await this.onDead(m.job, m.attempts, m.error);
        else this.items.push(m);
      }
    }
    return n;
  }
}

/**
 * The Market Map job (outbound Phase 2). Free work always: the cells from config and their registry
 * counts (once a day). Paid work only when the mapping playbook may act (kill switches off) and the
 * Maps source is connected (Archie, Phase 8); otherwise it says why and spends nothing.
 */
/**
 * Outbound Phase 5 (PLAN-outbound.md §8). Free steps always run: opportunity #1's signal version is
 * offered for signing (one card, safe default "not now"), and the next 7 days are pulled into the queue.
 * The paid steps (people finder, NeverBounce, report) run only while external actions are allowed for
 * this playbook; otherwise queued businesses wait, untouched.
 */
/**
 * Outbound Phase 6: the reply agent's tick. Classifies stored provider replies of the last 2 days that
 * aren't classified yet (rules first, the model only when none matched); a model-found opt-out is
 * suppressed at once through the one suppression function (which also holds the waiting lead).
 */
async function repliesJob(rt: JobRuntime, now: Date) {
  const s = rt.service;
  return classifyReplies(
    {
      storage: s.storage,
      ctx: s.ctx,
      now: () => now,
      synthetic: s.synthetic,
      lane: "paid_own_use",
      run_id: `replies:${now.toISOString()}`,
      model: s.model,
    },
    {
      // Review M2: long enough that a reply skipped while the replies budget was used up is retried
      // (and classified) once the budget has room again; classified replies are skipped cheaply.
      since: new Date(
        now.getTime() - loadSendRulesConfig().reply.retry_lookback_days * 86_400_000,
      ).toISOString(),
      suppress: s.suppress,
    },
  );
}

async function enrichQueueJob(rt: JobRuntime, now: Date, max?: number) {
  const storage = rt.service.storage;
  const synthetic = rt.service.synthetic;
  const card = await rt.service.proposeSignalVersion();
  const pulled = await pullQueue(storage, { now, includeSynthetic: synthetic });
  const out = {
    signal_version_card: card,
    capacity_per_day: pulled.capacity_per_day,
    slots: pulled.slots,
    queued: pulled.per_origin,
  };
  if (!(await externalActionsAllowed(storage, rt.service.infra, LEAD_ENRICH_PLAYBOOK)))
    return { ...out, skipped: "kill switch on: no enrichment spend" };
  const ran = await runQueue(
    {
      storage,
      ctx: rt.service.ctx,
      now: () => now,
      lane: "paid_own_use",
      tools: rt.service.tools,
      ...(rt.web ? { web: rt.web } : {}),
    },
    {
      max: max ?? 20,
      includeSynthetic: synthetic,
      // D11: the named-person switch, checked once per run (our own notice page; fail closed).
      notice_status: (await namedSwitch(rt.web)).notice_status,
    },
  );
  // Outbound Phase 7: one batched card per campaign per day for what this left held (asks only).
  const held = await openHeldCards(storage, { now });
  return { ...out, ...ran, held_cards: held.opened.length };
}

async function mapCellsJob(rt: JobRuntime, now: Date, max?: number) {
  const storage = rt.service.storage;
  // Go-live (Archie, 2026-12-12): while a Companies House first load is in progress the job writes
  // nothing at all (not even cell definitions or registry counts), whatever the switches say.
  const loading = await firstLoadInProgress(storage);
  if (loading) return { registry: null, skipped: loading };
  const cfg = loadMappingConfig();
  const categories = loadMapsCategories();
  await storage.cells.define(cellDefinitions(cfg, categories));
  const day = now.toISOString().slice(0, 10);
  const cells = await storage.cells.list({ includeSynthetic: true });
  let registry: { uk: number; us: number } | null = null;
  if (
    cells.some((c) => c.registry_as_of === null || (c.market === "UK" && c.registry_as_of !== day))
  )
    registry = await importRegistryCounts(storage, { ukAsOf: day });
  // Outbound Phase 8 (Archie, 2026-12-07): the temporary-tier card opens as soon as Phase 8 runs, so
  // Archie can raise market_map before mapping starts. It changes nothing until he decides.
  await openPhase8TierCard({
    storage,
    cfg: rt.service.infra,
    dcfg: loadDecisionsConfig(),
    now: () => now,
    mapping: cfg,
  });
  if (!(await externalActionsAllowed(storage, rt.service.infra, MARKET_MAP_PLAYBOOK)))
    return { registry, skipped: "kill switch on: no mapping spend" };
  const source = await storage.vault.sources.get(MAPS_SOURCE);
  if (!source?.connected)
    return { registry, skipped: `${MAPS_SOURCE} isn't connected (Archie connects it in Phase 8)` };
  // Outbound Phase 8 (Archie, 2026-12-07): while it runs, nothing is spent unless every preflight
  // check passes, and only the approved standing cells map (UK ones once CH data exists).
  const pre = await phase8Preflight({
    storage,
    now,
    infra: rt.service.infra,
    mapping: cfg,
    categories,
  });
  if (pre.active && !pre.pass)
    return {
      registry,
      skipped: `preflight: ${pre.checks
        .filter((c) => c.required && !c.pass)
        .map((c) => `${c.label} (${c.detail})`)
        .join("; ")}`,
    };
  const r = await runMarketMap(
    {
      storage,
      tools: rt.service.tools,
      download: rt.mapsDownload ?? ((u) => httpDownload(u)),
      now: () => now,
      synthetic: rt.service.synthetic,
      mapping: cfg,
      categories,
    },
    // Outbound Phase 4: the standing list, local ICPs, hot sectors and new incorporations go first.
    {
      maxCells: max ?? 5,
      scrape: await localScrapeList(storage, { now, mapping: cfg, categories }),
      ...(pre.active && cfg.phase8?.only_standing ? { only: pre.cells.map((c) => c.cell_id) } : {}),
    },
  );
  return { registry, ...r };
}
