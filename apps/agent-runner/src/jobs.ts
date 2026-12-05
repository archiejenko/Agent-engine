import {
  loadDecisionsConfig,
  loadMappingConfig,
  loadMapsCategories,
  loadTriggersConfig,
  loadUniverseConfig,
  type TriggersConfig,
} from "@ae/config";
import {
  askQuestion,
  autonomyLadderTick,
  type CompanyEvent,
  chunkEvents,
  dailyDigest,
  expireDecisions,
  externalActionsAllowed,
  feedIsStale,
  type GraphNodeJob,
  type LocalWorkflowEngine,
  loadTriggerScope,
  openBackfillDecision,
  openPostmasterCards,
  openSpotChecks,
  pollFallback,
  processEvents,
  runApprovedBackfill,
  runGraphNodeJob,
  runModelBatches,
  syncDecisions,
  type WorkflowPort,
  weeklyAllocation,
} from "@ae/infra";
import {
  cellDefinitions,
  httpDownload,
  importRegistryCounts,
  MAPS_SOURCE,
  MARKET_MAP_PLAYBOOK,
  planGenerate,
  providerSweep,
  runMarketMap,
} from "@ae/nodes";
import { explainOpportunity } from "@ae/opportunity";
import type { SmartleadApi } from "@ae/ports";
import type { Storage } from "@ae/storage";
import type { AgentService } from "./service.ts";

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
  /** v3 Phase 6: the planner answers Archie's question on an idea card. */
  | { kind: "idea_question"; card_id: string; text: string; by: string }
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
  ];
}

export async function handleJob(rt: JobRuntime, job: Job): Promise<unknown> {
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
      const r = await runModelBatches(storage, rt.service.batch, { now: () => now });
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
      const out = { plan_id: r.plan_id, campaigns: r.campaigns.length, reason: r.reason };
      await storage.runtimeStatus.beat("plan_outbound", out);
      return out;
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
async function mapCellsJob(rt: JobRuntime, now: Date, max?: number) {
  const storage = rt.service.storage;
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
  if (!(await externalActionsAllowed(storage, rt.service.infra, MARKET_MAP_PLAYBOOK)))
    return { registry, skipped: "kill switch on: no mapping spend" };
  const source = await storage.vault.sources.get(MAPS_SOURCE);
  if (!source?.connected)
    return { registry, skipped: `${MAPS_SOURCE} isn't connected (Archie connects it in Phase 8)` };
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
    { maxCells: max ?? 5 },
  );
  return { registry, ...r };
}
