import {
  agentForPlaybook,
  loadAgentsConfig,
  loadInfraConfig,
  loadModelsConfig,
  type ModelsConfig,
  tagCost,
} from "@ae/config";
import { type BatchModelPort, costGbp, type ModelRequest, type ModelResult } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { canonicalJson, worstCaseGbp } from "@ae/verification";
import { SpendCapError } from "./controls.ts";
import { batchHoldId, SpendGateway, UnchargedCallError } from "./spend-gateway.ts";

/**
 * Batched model calls (v4 Phase 3, PLAN.md §10). Non-urgent model work never calls the model directly:
 * a node asks for its result by `custom_id` (run + node + attempt). The first ask queues a model job
 * and the node waits; a scheduled job (`model_batches`) submits every pending job as one Batch API
 * batch, polls it, and writes each result back with its cost (batch price, cache rates). The node's
 * next run finds the result. One attempt is one job, so a result is never paid for twice.
 */
export type BatchedAnswer =
  | { status: "done"; result: ModelResult; cost_gbp: number }
  | { status: "failed"; error: string }
  | { status: "waiting" };

async function sha256Hex(text: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The request as sent (the cost meter is ours, never part of the request). */
const sentPart = (req: ModelRequest) => {
  const { meter: _meter, ...rest } = req;
  return rest;
};

export const CUSTOM_ID = /^[a-zA-Z0-9_-]{1,64}$/;

/** A valid custom id for one node attempt in one run (a hash: run ids and node refs have ':' and '@'). */
export async function customIdFor(runId: string, nodeRef: string, attempt: number) {
  return `n_${(await sha256Hex(`${runId}|${nodeRef}|${attempt}`)).slice(0, 40)}`;
}

export async function batchedCall(
  storage: Storage,
  req: ModelRequest,
  o: {
    custom_id: string;
    run_id: string | null;
    node_ref: string;
    attempt: number;
    synthetic: boolean;
  },
): Promise<BatchedAnswer> {
  if (req.urgency !== "batch") throw new Error(`${req.prompt_id}: only batch work is queued`);
  // The Batch API's custom_id rule (1–64 letters, digits, _ or -): refuse here, not at submit time.
  if (!CUSTOM_ID.test(o.custom_id)) throw new Error(`bad custom_id ${o.custom_id}`);
  const hash = await sha256Hex(canonicalJson(sentPart(req)));
  const job = await storage.modelJobs.get(o.custom_id);
  if (job) {
    // The same attempt must ask the same thing; anything else is a bug, never a second paid call.
    if (job.request_hash !== hash)
      return { status: "failed", error: "request_changed_for_same_attempt" };
    if (job.status === "done")
      return { status: "done", result: job.result as ModelResult, cost_gbp: job.cost_gbp };
    if (job.status === "failed") return { status: "failed", error: job.error ?? "model_error" };
    return { status: "waiting" };
  }
  await storage.modelJobs.add({ ...o, request: req, request_hash: hash });
  return { status: "waiting" };
}

export interface BatchTickResult {
  submitted: number;
  batches: number;
  finished: number;
  failed: number;
  /** Review fix 1+2: items whose hold was refused (a cap is full); they stay queued for a later tick. */
  refused: number;
}

/**
 * The scheduled job: submit what's pending (as one batch), then collect every ended batch. Writes one
 * cost event per finished job, at the batch price with cache reads/writes at their own rates.
 */
export async function runModelBatches(
  storage: Storage,
  port: BatchModelPort,
  o: {
    models?: ModelsConfig;
    now?: () => Date;
    maxItems?: number;
    /** The service's spend gateway (its shared budget). Absent: one is made here; items still hold. */
    gateway?: SpendGateway;
  } = {},
): Promise<BatchTickResult> {
  const models = o.models ?? loadModelsConfig();
  const now = o.now ?? (() => new Date());
  const gw = o.gateway ?? new SpendGateway({ storage, infra: loadInfraConfig(), models, now });
  const out: BatchTickResult = { submitted: 0, batches: 0, finished: 0, failed: 0, refused: 0 };

  // Review fix 1+2: each item holds its worst case through the spend gateway BEFORE it is submitted
  // (charged to its task, ticket or system budget), and settles at its real batch price when its
  // result comes back. A refused hold leaves the item queued for a later tick; an item that names
  // nobody to charge fails at once (it would never be allowed to run).
  const pending = await storage.modelJobs.pending(o.maxItems ?? 1000);
  const held: typeof pending = [];
  for (const j of pending) {
    const req = j.request as ModelRequest;
    try {
      await gw.hold(req.meter ?? {}, worstCaseGbp(models, req), {
        what: `batch item ${req.prompt_id}`,
        id: batchHoldId(j.custom_id),
      });
      held.push(j);
    } catch (e) {
      if (e instanceof UnchargedCallError) {
        await storage.modelJobs.finish(j.custom_id, {
          status: "failed",
          result: null,
          error: e.message.slice(0, 300),
          cost_gbp: 0,
        });
        out.failed++;
        continue;
      }
      if (e instanceof SpendCapError) {
        out.refused++;
        continue;
      }
      throw e;
    }
  }
  if (held.length) {
    let batchId: string;
    try {
      batchId = await port.submit(
        held.map((j) => ({ custom_id: j.custom_id, request: j.request as ModelRequest })),
      );
    } catch (e) {
      // Nothing was submitted: give the holds back (the items stay queued).
      for (const j of held) await gw.settleHeld(batchHoldId(j.custom_id), 0);
      throw e;
    }
    await storage.modelJobs.markSubmitted(
      held.map((j) => j.custom_id),
      batchId,
    );
    out.submitted = held.length;
    out.batches++;
  }

  const byBatch = new Map<string, typeof pending>();
  for (const j of await storage.modelJobs.submitted())
    if (j.batch_id) byBatch.set(j.batch_id, [...(byBatch.get(j.batch_id) ?? []), j]);
  for (const [batchId, jobs] of byBatch) {
    if ((await port.status(batchId)) !== "ended") continue;
    const results = await port.results(batchId);
    for (const j of jobs) {
      const r = results.get(j.custom_id);
      const req = j.request as ModelRequest;
      if (!r?.ok) {
        await gw.settleHeld(batchHoldId(j.custom_id), 0);
        await storage.modelJobs.finish(j.custom_id, {
          status: "failed",
          result: null,
          error: r ? r.error : "missing_from_batch",
          cost_gbp: 0,
        });
        out.failed++;
        continue;
      }
      // A model the price table doesn't know (the fake, in sandbox and evals) is priced as the role's
      // configured model, so sandbox costs are real costs (graph plan G3: "real costs, fake demand").
      const roleModel = (models.roles as Record<string, { model: string } | undefined>)[req.role]
        ?.model;
      const price =
        models.prices[r.result.model] ?? (roleModel ? models.prices[roleModel] : undefined);
      const cost = price
        ? costGbp(r.result.usage, price, models.usd_to_gbp, {
            batch: true,
            cacheTtl: req.cache ?? null,
          })
        : 0;
      await gw.settleHeld(batchHoldId(j.custom_id), cost);
      await storage.modelJobs.finish(j.custom_id, {
        status: "done",
        result: r.result,
        error: null,
        cost_gbp: cost,
      });
      // The cost row names the ticket and agent too, so ticket and agent caps see batch spend.
      const m = await gw
        .label(req.meter ?? {}, `batch item ${req.prompt_id}`)
        .catch(() => req.meter ?? {});
      await storage.costEvents.add(
        tagCost({
          event_id: crypto.randomUUID(),
          at: now().toISOString(),
          run_id: m.run_id ?? j.run_id ?? null,
          graph_id: m.graph_id ?? null,
          graph_version: m.graph_version ?? null,
          node_id: m.node_id ?? null,
          task_id: m.task_id ?? null,
          opportunity_id: m.opportunity_id ?? null,
          revenue_path: m.revenue_path ?? null,
          shape_fingerprint: m.shape ?? null,
          mode: m.mode ?? "live",
          category: "model",
          unit: `batch:${j.node_ref}:${r.result.model}`,
          quantity: 1,
          unit_price_gbp: cost,
          amount_gbp: cost,
          price_table_version: models.price_table_version,
          synthetic: j.synthetic,
          dry_run: false,
          playbook: m.playbook ?? null,
          step_id: m.step_id ?? null,
          ticket_id: m.ticket_id ?? null,
          agent: m.playbook ? (agentForPlaybook(loadAgentsConfig(), m.playbook)?.id ?? null) : null,
          provider: r.result.model.startsWith("claude") ? "anthropic" : null,
        }),
      );
      out.finished++;
    }
  }
  return out;
}
