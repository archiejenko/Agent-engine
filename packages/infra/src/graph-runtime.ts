import {
  type GraphPolicy,
  type InfraConfig,
  loadInfraPricesConfig,
  type ModelsConfig,
  tagCost,
} from "@ae/config";
import { type CompiledGraph, type GraphNode, graphEventType } from "@ae/contracts";
import {
  type Bindings,
  GraphPausedError,
  type NodeContext,
  type NodeOutcome,
  newRunState,
  priceModelCall,
  type RunState,
  runGraph,
} from "@ae/graph";
import type { RunStore, Storage, StoredRunLog, StoredTask } from "@ae/storage";
import {
  type ActionContext,
  actionContextFor,
  endReasons,
  failReasons,
  recordAgentAction,
} from "./agent-actions.ts";
import { K, queuePaused } from "./controls.ts";
import { legacyBindings } from "./graph-legacy.ts";
import { isOfferReplyTask } from "./offer-reply.ts";
import type { PlaybookRunner } from "./runner.ts";
import { autonomousSend } from "./spot-check.ts";
import { scrubError } from "./tickets.ts";
import type { WorkflowDef, WorkflowPort, WorkflowStep } from "./workflow.ts";

/**
 * The graph runtime (graph plan, G2), behind GRAPH_ENGINE_ENABLED. ONE workflow definition, `graph_run`,
 * interprets any compiled graph (Cloudflare: GraphRunWorkflow; locally: the persisted-step engine):
 * - every node runs inside a named step (`${nodeId}#${iteration}`), so a replay never repeats work;
 * - role nodes are dispatched as `graph_node` jobs (the queue on Cloudflare) and the run waits for
 *   `gd-<run>-<node>-<iter>`; the job runs the SAME step code and records cost events;
 * - approvals wait for `ga-<run>-<node>-<iter>` (sent when Archie decides in Needs you). A timeout takes
 *   the safe default: nothing is sent, recorded as "defaulted" (rule 19);
 * - before every node: queue pause, the playbook's own kill switch, the graph's budget and the agent
 *   pool. Any of them pauses the run (and alerts); it resumes when cleared.
 * External tools still go through the tool registry: dry-run while the global kill switch is on, and
 * recorded before they run, so a retried step never repeats one (v2 rule 17).
 */
export const GRAPH_WORKFLOW = "graph_run";

export interface GraphRunParams {
  run_id: string;
  task_id: string;
  graph_id: string;
  version: number;
}

export interface GraphNodeJob {
  kind: "graph_node";
  run_id: string;
  task_id: string;
  graph_id: string;
  version: number;
  node_id: string;
  iteration: number;
  instance_id: string;
}

export interface GraphRuntimeDeps {
  storage: Storage;
  cfg: InfraConfig;
  policy: GraphPolicy;
  models: ModelsConfig;
  /** Per-run node runs and state (a RunState Durable Object per run on Cloudflare; SQLite locally). */
  runs: RunStore;
  runner: PlaybookRunner;
  /** Sends a graph_node job (the queue on Cloudflare; an in-process list locally). */
  dispatch(job: GraphNodeJob): Promise<void>;
  /** Price per call of a registered tool (cost events for free tools record zero). */
  toolPrice(tool: string): number;
  /** True when node spend is real money (a live model); the pool is enforced only then. */
  realSpend: boolean;
  /**
   * "sandbox" (graph plan G3): cost events are recorded as sandbox spend, never live, and a run stops at
   * the policy's per-attempt sandbox cap. Defaults to "live".
   */
  mode?: "live" | "sandbox";
  /**
   * v4 Phase 4b: runs the core nodes of a compiled OPPORTUNITY graph (`spec.opportunityId` set). Injected
   * by the app (`@ae/nodes` builds on this package, so it can't be imported here). Absent → an
   * opportunity graph fails at its first core node, before anything is sent.
   */
  opportunity?: OpportunityHost;
  /** External actions are simulated (rule 9). Shown on the live feed. Defaults to true. */
  dryRun?: boolean;
}

/** Writes one live-feed row; the feed never breaks the work (a refused row is only logged). */
async function feed(
  d: GraphRuntimeDeps,
  ctx: ActionContext,
  phase: "start" | "end" | "fail",
  o: Parameters<typeof recordAgentAction>[3],
): Promise<void> {
  try {
    const refused = await recordAgentAction(d.storage, ctx, phase, o);
    if (refused)
      console.warn(`live feed: ${ctx.graphId}.${ctx.nodeId} ${phase} refused: ${refused}`);
  } catch (e) {
    console.warn(
      `live feed: ${ctx.graphId}.${ctx.nodeId} ${phase} not written: ${(e as Error).message}`,
    );
  }
}

/**
 * What the runtime needs to host a compiled opportunity graph. Each core node keeps its own env inside
 * `bindings` (only send@1 gets the tool registry); the runtime adds the durable steps around them.
 */
export interface OpportunityHost {
  /** Runs one subgraph or function node. A node still waiting for its model batch returns "waiting". */
  bindings(task: StoredTask): Bindings;
  /** Sends waiting model batches and collects answers (the scheduled batch job does the same). */
  batchTick(): Promise<void>;
  /**
   * Archie's decision on a draft at the approval node. "approve" passes the draft on; "edit" passes the
   * edited body on only if comply still allows it (re-checked here, deterministic); "reject" stops it.
   */
  decideDraft(
    task: StoredTask,
    inputs: Record<string, unknown>,
    decision: "approve" | "edit" | "reject",
    editedText: string | null,
  ): Promise<NodeOutcome>;
}

/** Initial state of an opportunity run: set on the task when the touch was started. */
export interface OpportunityTaskState {
  opportunity_inputs: Record<string, unknown>;
  opportunity_touch: {
    opportunity_id: string;
    version: number;
    config_hash: string;
    touch_id: string;
    entity_id: string;
  };
}

/**
 * A touch of a signed opportunity: only `startOpportunityTouch` creates tasks with opportunity inputs.
 * (Not the spec's `opportunityId`: planner graphs carry their idea card's id there too.)
 */
export const isOpportunityTask = (t: StoredTask) =>
  !!(t.state as Partial<OpportunityTaskState>).opportunity_inputs;

const NODE_TIMEOUT_MS = (p: GraphPolicy, n: GraphNode) =>
  Math.min(
    n.budget.maxDurationS + p.runtime.role_node_timeout_margin_s,
    p.runtime.role_node_timeout_max_s,
  ) * 1000;

export async function loadCompiled(
  storage: Storage,
  graphId: string,
  version: number,
): Promise<CompiledGraph> {
  const row = await storage.graphSpecs.get(graphId, version);
  if (!row?.compiled) throw new Error(`graph ${graphId}@${version} isn't compiled`);
  return row.compiled as CompiledGraph;
}

/** Agent pool: Archie's top-ups + realised profit (settled, non-test revenue − all real recorded costs). */
export async function poolBalance(storage: Storage): Promise<number> {
  const all = { from: "1970-01-01T00:00:00.000Z", to: "9999-12-31T00:00:00.000Z" };
  const topups = (await storage.poolEvents.list()).reduce((a, e) => a + e.amount_gbp, 0);
  const revenue = (await storage.revenueEvents.range(all))
    .filter((r) => !r.test_mode)
    .reduce((a, r) => a + r.amount_gbp, 0);
  const costs = (await storage.costEvents.range(all))
    .filter((c) => !c.synthetic)
    .reduce((a, c) => a + c.amount_gbp, 0);
  return topups + revenue - costs;
}

/** Why the next node may not run, or null. */
export async function pauseReason(
  d: GraphRuntimeDeps,
  task: StoredTask,
  compiled: CompiledGraph,
  runId: string,
  node: GraphNode,
): Promise<string | null> {
  if (await queuePaused(d.storage)) return "the task queue is paused";
  if ((await d.storage.controls.get<boolean>(K.playbook(task.playbook))) === true)
    return `${task.playbook}'s kill switch is on`;
  const run = await d.storage.graphRuns.get(runId);
  if (run && run.cost_so_far_gbp + node.budget.maxCostGbp > compiled.spec.budgetGbp + 1e-9)
    return `the graph's budget (£${compiled.spec.budgetGbp.toFixed(2)}) would be exceeded`;
  if (
    d.mode === "sandbox" &&
    run &&
    run.cost_so_far_gbp + node.budget.maxCostGbp > d.policy.sandbox.max_cost_per_attempt_gbp + 1e-9
  )
    return `the sandbox cap (£${d.policy.sandbox.max_cost_per_attempt_gbp.toFixed(2)} per attempt) would be exceeded`;
  if (
    d.realSpend &&
    node.budget.maxCostGbp > 0 &&
    (await poolBalance(d.storage)) < node.budget.maxCostGbp
  )
    return "the agent pool is empty";
  return null;
}

/**
 * What one finished step cost in real money (fake-model calls and dry-run tool calls are £0). The cost
 * EVENTS were already written at call time, by the metered model and the tool registry (data layer
 * plan, commit 0), so nothing is written here: this only totals the same calls for the node's result.
 */
export function stepCost(
  d: Pick<GraphRuntimeDeps, "models" | "toolPrice">,
  o: { entry: StoredRunLog; dry_run: boolean },
): number {
  let total = 0;
  if (o.entry.model && o.entry.model !== "fake-model")
    total += priceModelCall(
      o.entry.model,
      { input_tokens: o.entry.tokens.input, output_tokens: o.entry.tokens.output },
      d.models,
    ).total_gbp;
  if (!o.dry_run) for (const c of o.entry.tool_calls) if (!c.blocked) total += d.toolPrice(c.tool);
  return total;
}

/**
 * Alerts at 50 / 80 / 100% (policy) of a graph run's budget and of today's global daily cap, each once.
 * Live spend only: sandbox, probe and planner spend never count as live.
 */
export async function checkBudgetAlerts(
  d: Pick<GraphRuntimeDeps, "storage" | "cfg" | "policy">,
  runId: string,
  compiled: CompiledGraph,
  now = new Date(),
): Promise<string[]> {
  const raised: string[] = [];
  const seen = new Set((await d.storage.alerts.list({ limit: 1000 })).map((a) => a.message));
  const raise = async (msg: string, data: Record<string, unknown>) => {
    if (seen.has(msg)) return;
    await d.storage.alerts.raise("graph_budget", msg, data);
    seen.add(msg);
    raised.push(msg);
  };
  const run = await d.storage.graphRuns.get(runId);
  for (const t of d.policy.runtime.budget_alert_thresholds)
    if (run && run.cost_so_far_gbp >= t * compiled.spec.budgetGbp)
      await raise(
        `Graph run ${runId.slice(0, 8)} (${compiled.spec.graphId}) has used ${Math.round(t * 100)}% of its £${compiled.spec.budgetGbp.toFixed(2)} budget`,
        { run_id: runId, threshold: t },
      );
  const day = now.toISOString().slice(0, 10);
  const live = (
    await d.storage.costEvents.range({
      from: `${day}T00:00:00.000Z`,
      to: `${day}T23:59:59.999Z`,
      modes: ["live"],
    })
  )
    .filter((e) => !e.synthetic)
    .reduce((a, e) => a + e.amount_gbp, 0);
  const cap = d.cfg.caps.global_per_day_gbp;
  for (const t of d.policy.runtime.budget_alert_thresholds)
    if (cap > 0 && live >= t * cap)
      await raise(
        `Live spend today has reached ${Math.round(t * 100)}% of the £${cap.toFixed(2)} daily cap`,
        { day, threshold: t },
      );
  return raised;
}

/** Infra allocation for one node: its Workflow steps at the published rate. */
async function recordInfra(
  d: GraphRuntimeDeps,
  task: StoredTask,
  runId: string,
  compiled: CompiledGraph,
  node: GraphNode,
) {
  const rates = loadInfraPricesConfig();
  const step = rates.rates.workflow_step as { usd_per_unit: number };
  const qty = d.policy.limits.steps_per_node;
  const unit = step.usd_per_unit * d.models.usd_to_gbp;
  await d.storage.costEvents.add(
    tagCost({
      event_id: crypto.randomUUID(),
      at: new Date().toISOString(),
      run_id: runId,
      graph_id: compiled.spec.graphId,
      graph_version: compiled.spec.version,
      node_id: node.id,
      task_id: task.task_id,
      opportunity_id: null,
      revenue_path: task.revenue_path,
      shape_fingerprint: compiled.shapeFingerprint,
      mode: d.mode ?? "live",
      category: "infra",
      unit: "workflow_step",
      quantity: qty,
      unit_price_gbp: unit,
      amount_gbp: unit * qty,
      price_table_version: rates.price_table_version,
      synthetic: false,
      dry_run: true,
      playbook: task.playbook,
      step_id: null,
    }),
  );
}

/**
 * Every state value must fit one D1 row (2,000,000 bytes) and one Workflow step result (1 MiB), checked
 * against current Cloudflare docs on 2026-11-18. The policy cap (512 KiB) sits under both. A node that
 * writes more fails here, before anything is stored or passed on.
 */
export function assertStateSize(writes: Record<string, unknown>, maxBytes: number): void {
  for (const [k, v] of Object.entries(writes)) {
    const bytes = new TextEncoder().encode(JSON.stringify(v ?? null)).length;
    if (bytes > maxBytes)
      throw new Error(`state value "${k}" is ${bytes} bytes; the limit is ${maxBytes}`);
  }
}

/**
 * The graph_node job: runs ONE role node with the same step code as the old runner, records its costs,
 * then tells the run it's done. Idempotent: a duplicated job re-sends the stored result.
 */
export async function runGraphNodeJob(
  d: GraphRuntimeDeps,
  job: GraphNodeJob,
  port: WorkflowPort,
  hooks: { crashAfterStep?: (job: GraphNodeJob) => boolean } = {},
): Promise<void> {
  const type = graphEventType("gd", job.run_id, job.node_id, job.iteration);
  // A job re-delivered after its run ended (and was archived) must never run the node again.
  if ((await d.storage.graphRuns.get(job.run_id))?.ended_at) return;
  const row = await d.runs.start(job.run_id, job.node_id, job.iteration);
  if (row.status === "done" || row.status === "failed") {
    await port.sendEvent(job.instance_id, type, row.recorded_model_output);
    return;
  }
  const compiled = await loadCompiled(d.storage, job.graph_id, job.version);
  const node = compiled.spec.nodes.find((n) => n.id === job.node_id) as GraphNode;
  const task = (await d.storage.tasks.get(job.task_id)) as StoredTask;
  const latest = new Map((await d.runs.latest(job.run_id)).map((v) => [v.key, v.value]));
  const inputs = Object.fromEntries(node.reads.map((k) => [k, latest.get(k)]));
  const before = (await d.storage.runLog.forTask(task.task_id)).length;
  const actx = await actionContextFor(d.storage, {
    graphId: job.graph_id,
    version: job.version,
    specGraphId: compiled.spec.graphId,
    runId: job.run_id,
    nodeId: job.node_id,
    iteration: job.iteration,
    task,
    dryRun: d.dryRun ?? true,
  });
  await feed(d, actx, "start", { at: new Date().toISOString() });
  // A node that throws (a tool down, a model error) is a recorded failure, not a lost job: its costs so
  // far are recorded and the run is told, so it can end as "failed" with the reason.
  let out: NodeOutcome | null = null;
  let failure: string | null = null;
  try {
    out = await legacyBindings(
      { storage: d.storage, cfg: d.cfg, runner: d.runner, mode: d.mode ?? "live" },
      task,
    ).run({
      runId: job.run_id,
      node,
      iteration: job.iteration,
      inputs,
      compiled,
    });
  } catch (e) {
    failure = `${node.id}: ${(e as Error).message}`;
  }
  if (!failure && hooks.crashAfterStep?.(job)) throw new Error("injected crash after the step ran");
  if (!failure && out?.status !== "done") failure = `role node ${node.id} didn't finish`;
  const log = (await d.storage.runLog.forTask(task.task_id)).slice(before);
  let cost = 0;
  for (const entry of log) cost += stepCost(d, { entry, dry_run: true });
  if (failure || out?.status !== "done") {
    const failed = { error: failure ?? "no result", cost_gbp: cost };
    await feed(d, actx, "fail", {
      at: new Date().toISOString(),
      costGbp: cost,
      reasons: failReasons(failed.error),
    });
    await d.runs.finish(job.run_id, job.node_id, job.iteration, {
      status: "failed",
      cost_gbp: cost,
      recorded_model_output: failed,
      error: failed.error,
    });
    await port.sendEvent(job.instance_id, type, failed);
    return;
  }
  assertStateSize(out.writes, d.policy.runtime.state_value_max_bytes);
  const lastCheck = [...log].reverse().find((e) => e.check_result)?.check_result ?? null;
  await feed(d, actx, "end", {
    at: new Date().toISOString(),
    costGbp: cost,
    reasons: endReasons({
      wrote: Object.keys(out.writes),
      costGbp: cost,
      dryRun: actx.dryRun,
      model: [...log].reverse().find((e) => e.model)?.model ?? null,
      tools: [...new Set(log.flatMap((e) => e.tool_calls.map((c) => c.tool)))],
      check: lastCheck
        ? { passed: lastCheck.passed, failed: lastCheck.passed ? 0 : lastCheck.reasons.length }
        : null,
    }),
  });
  const payload = { writes: out.writes, cost_gbp: cost };
  await d.runs.finish(job.run_id, job.node_id, job.iteration, {
    status: "done",
    cost_gbp: cost,
    recorded_model_output: payload,
  });
  await port.sendEvent(job.instance_id, type, payload);
}

/** A role node failed or never reported back: the run ends as "failed". */
export class GraphNodeFailedError extends Error {}

interface GraphTaskState {
  graph_run?: { run_id: string; instance_id: string; graph_id: string; version: number };
  awaiting?: { step_id: string; item: unknown; kind: "gate" | "check_failed" };
  [k: string]: unknown;
}

/** The graph_run workflow definition. */
export function graphRunWorkflow(d: GraphRuntimeDeps): WorkflowDef<GraphRunParams, unknown> {
  return {
    name: GRAPH_WORKFLOW,
    playbook: "graph",
    run: async (p, step: WorkflowStep, wctx) => {
      const compiled = await loadCompiled(d.storage, p.graph_id, p.version);
      const task = (await d.storage.tasks.get(p.task_id)) as StoredTask;
      const entity = task.source_ref.match(/entity:([^:]+)$/)?.[1] ?? "";
      const opp = isOpportunityTask(task);
      const oppState = task.state as Partial<OpportunityTaskState>;
      const rs0: RunState = newRunState(
        p.run_id,
        compiled,
        opp ? (oppState.opportunity_inputs as Record<string, unknown>) : { entity_ref: entity },
      );
      await step.do("init", async () => {
        await d.runs.putMany(
          Object.entries(rs0.values).map(([k, v]) => ({
            run_id: p.run_id,
            key: k,
            iteration: 0,
            value: v,
            untrusted: false,
            lane: compiled.lane,
            written_by: "input",
          })),
        );
        await d.storage.graphRuns.update(p.run_id, {
          status: "running",
          instance_id: wctx.instanceId,
        });
        return true;
      });
      let pauses = 0;
      const legacy = legacyBindings(
        { storage: d.storage, cfg: d.cfg, runner: d.runner, mode: d.mode ?? "live" },
        task,
      );
      const persist = async (
        ctx: NodeContext,
        writes: Record<string, unknown>,
        extraCost: number,
      ) => {
        // One call (one transaction) to the run's Durable Object, then one core batch: the run's cost
        // and the node's infra cost event (data layer plan, step 5).
        await d.runs.putMany(
          Object.entries(writes).map(([k, v]) => ({
            run_id: p.run_id,
            key: k,
            iteration: ctx.iteration,
            value: v,
            untrusted: !!compiled.spec.state[k]?.untrusted,
            lane: compiled.lane,
            written_by: ctx.node.id,
          })),
        );
        await d.storage.unit(async (s) => {
          if (extraCost) await s.graphRuns.addCost(p.run_id, extraCost);
          await recordInfra({ ...d, storage: s }, task, p.run_id, compiled, ctx.node);
        });
        await checkBudgetAlerts(d, p.run_id, compiled);
      };

      const bindings: Bindings = {
        beforeNode: async (ctx) => {
          const key = `${ctx.node.id}#${ctx.iteration}`;
          const why = await step.do(`pre:${key}:${pauses}`, () =>
            pauseReason(d, task, compiled, p.run_id, ctx.node),
          );
          if (why) {
            await step.do(`paused:${key}:${pauses}`, async () => {
              await d.storage.graphRuns.update(p.run_id, { status: "paused", pause_reason: why });
              await d.storage.alerts.raise(
                "graph_paused",
                `Graph run ${p.run_id.slice(0, 8)} paused before ${ctx.node.id}: ${why}`,
                { run_id: p.run_id },
              );
              return true;
            });
            throw new GraphPausedError(why);
          }
        },
        run: async (ctx): Promise<NodeOutcome> => {
          const n = ctx.node;
          const key = `${n.id}#${ctx.iteration}`;
          if (opp && (n.kind === "subgraph" || n.kind === "function"))
            return runOpportunityNode(d, step, task, ctx, persist);
          if (opp && n.kind === "approval")
            return approveOpportunityDraft(d, step, task, compiled, ctx, persist);
          if (n.kind === "role") {
            await step.do(`dispatch:${key}`, async () => {
              await d.dispatch({
                kind: "graph_node",
                run_id: p.run_id,
                task_id: p.task_id,
                graph_id: p.graph_id,
                version: p.version,
                node_id: n.id,
                iteration: ctx.iteration,
                instance_id: wctx.instanceId,
              });
              return true;
            });
            const ev = await step.waitForEvent<{
              writes?: Record<string, unknown>;
              cost_gbp: number;
              error?: string;
            }>(
              `node:${key}`,
              graphEventType("gd", p.run_id, n.id, ctx.iteration),
              NODE_TIMEOUT_MS(d.policy, n),
            );
            if (!ev) throw new GraphNodeFailedError(`node ${key} didn't report back in time`);
            if (ev.error || !ev.writes) {
              await step.do(`post:${key}`, async () => {
                await d.storage.graphRuns.addCost(p.run_id, ev.cost_gbp);
                return true;
              });
              throw new GraphNodeFailedError(ev.error ?? `node ${key} returned nothing`);
            }
            const writes = ev.writes;
            await step.do(`post:${key}`, async () => {
              await persist(ctx, writes, ev.cost_gbp);
              return true;
            });
            return { status: "done", writes };
          }
          if (n.kind === "function") {
            const out = await step.do(`${key}`, async () => {
              const actx = await actionContextFor(d.storage, {
                graphId: p.graph_id,
                version: p.version,
                specGraphId: compiled.spec.graphId,
                runId: p.run_id,
                nodeId: n.id,
                iteration: ctx.iteration,
                task,
                dryRun: d.dryRun ?? true,
              });
              await feed(d, actx, "start", { at: new Date().toISOString() });
              const r = await legacy.run(ctx);
              if (r.status === "done")
                await feed(d, actx, "end", {
                  at: new Date().toISOString(),
                  reasons: endReasons({
                    wrote: Object.keys(r.writes),
                    costGbp: 0,
                    dryRun: actx.dryRun,
                  }),
                });
              else if (r.status === "rejected")
                await feed(d, actx, "fail", {
                  at: new Date().toISOString(),
                  reasons: failReasons(r.reason ?? "Stopped by a deterministic check"),
                });
              return r;
            });
            if (out.status === "done")
              await step.do(`post:${key}`, async () => {
                await persist(ctx, out.writes, 0);
                return true;
              });
            return out;
          }
          if (n.kind === "approval") {
            const item = await step.do(`ask:${key}`, async () => {
              const asked = await legacy.run(ctx);
              const it = asked.status === "waiting" ? asked.item : null;
              const kind =
                (n.config as { kind?: string }).kind === "check_failed" ? "check_failed" : "gate";
              const fresh = (await d.storage.tasks.get(task.task_id)) as StoredTask;
              await d.storage.tasks.update(task.task_id, {
                status: "awaiting_approval",
                state: {
                  ...(fresh.state as GraphTaskState),
                  awaiting: {
                    step_id: kind === "check_failed" ? n.id.replace(/_review$/, "") : n.id,
                    item: it,
                    kind,
                  },
                  graph_waiting: { node_id: n.id, iteration: ctx.iteration },
                },
              });
              await d.storage.graphRuns.update(p.run_id, { status: "waiting" });
              return it;
            });
            const ev = await step.waitForEvent<{
              decision: "approve" | "edit" | "reject";
              edited_text?: string | null;
            }>(
              `approval:${key}`,
              graphEventType("ga", p.run_id, n.id, ctx.iteration),
              d.policy.runtime.approval_timeout_days * 86_400_000,
            );
            const outcome = await step.do(`decided:${key}`, async (): Promise<NodeOutcome> => {
              await d.storage.graphRuns.update(p.run_id, { status: "running" });
              const fresh = (await d.storage.tasks.get(task.task_id)) as StoredTask;
              const st = { ...(fresh.state as GraphTaskState) };
              delete st.awaiting;
              delete st.graph_waiting;
              await d.storage.tasks.update(task.task_id, { status: "running", state: st });
              if (!ev)
                return { status: "rejected", reason: "defaulted: no decision before the deadline" };
              return approvalOutcome(
                d,
                task,
                compiled,
                n,
                ctx.inputs,
                item,
                ev.decision,
                ev.edited_text ?? null,
              );
            });
            if (outcome.status === "done")
              await step.do(`post:${key}`, async () => {
                await persist(ctx, outcome.writes, 0);
                return true;
              });
            return outcome;
          }
          throw new Error(`${n.kind} nodes aren't run by the G2 runtime yet`);
        },
      };

      let rs = rs0;
      let failure: string | null = null;
      for (;;) {
        try {
          rs = await runGraph(compiled, bindings, rs);
        } catch (e) {
          if (!(e instanceof GraphNodeFailedError)) throw e;
          failure = e.message;
          break;
        }
        if (rs.status !== "paused") break;
        pauses++;
        await step.sleep(`paused #${pauses}`, 5 * 60_000);
        rs.status = "running";
        await step.do(`resumed #${pauses}`, async () => {
          await d.storage.graphRuns.update(p.run_id, { status: "running", pause_reason: null });
          return true;
        });
      }
      if (failure) {
        const why = failure;
        return step.do("finish", async () => {
          // A node failed (or never reported back): the run and task fail with the reason, and Archie is
          // told. Nothing after the failed node ran.
          await d.storage.graphRuns.update(p.run_id, {
            status: "failed",
            ended_at: new Date().toISOString(),
            // Core build Phase 2: the run keeps its last error, with anything key-like removed.
            error: scrubError(why),
          });
          await d.runs.close(p.run_id);
          await d.storage.tasks.update(task.task_id, { status: "failed", error: scrubError(why) });
          await d.storage.alerts.raise(
            "graph_failed",
            `${task.playbook} graph run failed: ${scrubError(why)}`,
            {
              run_id: p.run_id,
              task_id: task.task_id,
            },
          );
          return { status: "failed" };
        });
      }
      return step.do("finish", async () => {
        // done → task done; rejected (by Archie, or defaulted) or stopped (outreach not allowed) → cancelled.
        const ended = new Date().toISOString();
        await d.storage.graphRuns.update(p.run_id, {
          status: rs.status === "done" ? "done" : "failed",
          ended_at: ended,
        });
        // The run's hot state is archived (one object per run) and its store emptied.
        await d.runs.close(p.run_id);
        const reason =
          rs.status === "stopped" ? `stopped at ${rs.stoppedAt}: outreach not allowed` : null;
        await d.storage.tasks.update(task.task_id, {
          status: rs.status === "done" ? "done" : "cancelled",
          ...(reason ? { error: reason } : {}),
        });
        return { status: rs.status };
      });
    },
  };
}

type Persist = (
  ctx: NodeContext,
  writes: Record<string, unknown>,
  extraCost: number,
) => Promise<void>;

/**
 * A core node of an opportunity graph, inside durable steps. Each attempt is its own named step, so a
 * replay returns the recorded outcome and never runs the node (or its send) again. A node waiting for
 * its model batch sleeps, runs a batch tick and tries again, up to the policy's rounds; then the run
 * fails with nothing sent.
 */
async function runOpportunityNode(
  d: GraphRuntimeDeps,
  step: WorkflowStep,
  task: StoredTask,
  ctx: NodeContext,
  persist: Persist,
): Promise<NodeOutcome> {
  const host = d.opportunity;
  const key = `${ctx.node.id}#${ctx.iteration}`;
  if (!host) throw new GraphNodeFailedError(`${key}: no opportunity host on this runtime`);
  const rounds = d.policy.runtime.batch_wait_max_rounds;
  const limitRounds = d.policy.runtime.rate_limit_wait_max_rounds;
  let limited = 0;
  for (let a = 0; a <= rounds + limitRounds; a++) {
    const out = await step.do(
      `${key}@${a}`,
      async (): Promise<NodeOutcome | { status: "error"; error: string }> => {
        try {
          return await host.bindings(task).run(ctx);
        } catch (e) {
          return { status: "error", error: `${ctx.node.id}: ${(e as Error).message}` };
        }
      },
    );
    if (out.status === "error") throw new GraphNodeFailedError(out.error);
    if (out.status === "waiting" && out.kind === "rate_limit") {
      // Refused by a tool's per-minute limit before it ran (nothing happened): wait, then try again.
      if (++limited > limitRounds)
        throw new GraphNodeFailedError(
          `${key}: still rate-limited after ${limitRounds} waits; nothing was sent`,
        );
      await step.sleep(`limit:${key}@${a}`, 60_000);
      continue;
    }
    if (out.status === "waiting" && out.kind === "model_batch") {
      if (a - limited >= rounds) break;
      await step.sleep(`batch:${key}@${a}`, d.policy.runtime.batch_wait_s * 1000);
      await step.do(`tick:${key}@${a}`, async () => {
        await host.batchTick();
        return true;
      });
      continue;
    }
    if (out.status === "waiting")
      throw new GraphNodeFailedError(
        `${key} waited on ${out.kind}, which this runtime can't answer`,
      );
    if (out.status === "done") {
      assertStateSize(out.writes, d.policy.runtime.state_value_max_bytes);
      await step.do(`post:${key}`, async () => {
        await persist(ctx, out.writes, out.costGbp ?? 0);
        return true;
      });
    }
    return out;
  }
  throw new GraphNodeFailedError(
    `${key}: its model batch didn't answer after ${rounds} checks (${(rounds * d.policy.runtime.batch_wait_s) / 3600} h); nothing was sent`,
  );
}

/**
 * The approval node of an opportunity graph: the task waits on the Needs-you queue as an
 * `opportunity_draft` decision showing the exact email. Archie's answer arrives as the run's event
 * (`sendGraphDecision`). No answer by the deadline, or a defaulted decision, sends nothing and is
 * recorded as "defaulted", never as Archie's decision (rule 19).
 */
async function approveOpportunityDraft(
  d: GraphRuntimeDeps,
  step: WorkflowStep,
  task: StoredTask,
  compiled: CompiledGraph,
  ctx: NodeContext,
  persist: Persist,
): Promise<NodeOutcome> {
  const n = ctx.node;
  const key = `${n.id}#${ctx.iteration}`;
  const host = d.opportunity;
  if (!host) throw new GraphNodeFailedError(`${key}: no opportunity host on this runtime`);
  // The card and an edit's re-check need more than the node's declared reads (recipient, touch, the
  // comply and fact-check reports): the run's current state, read from its run store.
  const runValues = async () =>
    Object.fromEntries((await d.runs.latest(ctx.runId)).map((v) => [v.key, v.value])) as Record<
      string,
      unknown
    >;
  // Archie's lock (2026-12-04): only once the ladder has the send node at S2 or above does a draft skip
  // the card, and only one that comply allowed and the checker passed, on a live run, not a holdout
  // touch or an interested reply. It's recorded as sent without review (never as Archie's approval),
  // and a seeded 20% go on a Sample review card after they're sent (spot-check.ts).
  const auto = await step.do(`autonomy:${key}`, async () => {
    const v = await runValues();
    const fresh = (await d.storage.tasks.get(task.task_id)) as StoredTask;
    const a = await autonomousSend(d.storage, {
      mode: d.mode ?? "live",
      offerReply: isOfferReplyTask(fresh),
      touch: (v.touch ?? null) as Parameters<typeof autonomousSend>[1]["touch"],
      comply_report: v.comply_report as { allow?: boolean } | null,
      verify_report: v.verify_report as { passed?: boolean } | null,
    });
    if (!a) return null;
    await d.storage.tasks.update(task.task_id, {
      state: {
        ...(fresh.state as GraphTaskState),
        opportunity_review: {
          draft: ctx.inputs.draft ?? null,
          comply_report: v.comply_report ?? null,
          verify_report: v.verify_report ?? null,
          company_brief: v.company_brief ?? null,
          recipient: v.recipient ?? null,
          touch: v.touch ?? null,
          autonomy: { ...a, at: new Date().toISOString() },
        },
      },
    });
    return a;
  });
  if (auto) {
    const sent = await step.do(
      `auto:${key}`,
      async (): Promise<NodeOutcome> =>
        host.decideDraft(task, { ...(await runValues()), ...ctx.inputs }, "approve", null),
    );
    if (sent.status === "done")
      await step.do(`post:${key}`, async () => {
        await persist(ctx, sent.writes, 0);
        return true;
      });
    return sent;
  }
  const item = await step.do(`ask:${key}`, async () => {
    const v = await runValues();
    const it = { draft: ctx.inputs.draft ?? null };
    const fresh = (await d.storage.tasks.get(task.task_id)) as StoredTask;
    await d.storage.tasks.update(task.task_id, {
      status: "awaiting_approval",
      state: {
        ...(fresh.state as GraphTaskState),
        awaiting: { step_id: n.id, item: it, kind: "gate" },
        graph_waiting: { node_id: n.id, iteration: ctx.iteration },
        opportunity_review: {
          draft: ctx.inputs.draft ?? null,
          comply_report: v.comply_report ?? null,
          verify_report: v.verify_report ?? null,
          company_brief: v.company_brief ?? null,
          recipient: v.recipient ?? null,
          touch: v.touch ?? null,
        },
      },
    });
    await d.storage.graphRuns.update(ctx.runId, { status: "waiting" });
    return it;
  });
  const ev = await step.waitForEvent<{
    decision: "approve" | "edit" | "reject";
    edited_text?: string | null;
    defaulted?: boolean;
  }>(
    `approval:${key}`,
    graphEventType("ga", ctx.runId, n.id, ctx.iteration),
    d.policy.runtime.approval_timeout_days * 86_400_000,
  );
  const outcome = await step.do(`decided:${key}`, async (): Promise<NodeOutcome> => {
    await d.storage.graphRuns.update(ctx.runId, { status: "running" });
    const fresh = (await d.storage.tasks.get(task.task_id)) as StoredTask;
    const st = { ...(fresh.state as GraphTaskState) };
    delete st.awaiting;
    delete st.graph_waiting;
    await d.storage.tasks.update(task.task_id, { status: "running", state: st });
    if (!ev || ev.defaulted)
      return { status: "rejected", reason: "defaulted: no decision before the deadline" };
    const edited = ev.decision === "edit" ? (ev.edited_text ?? null) : null;
    await d.storage.approvals.add({
      task_id: task.task_id,
      step_id: n.id,
      item_shown: item,
      decision: ev.decision,
      edited_text: edited,
      graph_id: compiled.spec.graphId,
      graph_version: compiled.spec.version,
      node_id: n.id,
    });
    const out = await host.decideDraft(
      task,
      { ...(await runValues()), ...ctx.inputs },
      ev.decision,
      edited,
    );
    if (ev.decision === "edit" && edited)
      await d.storage.examples.add({
        playbook: task.playbook,
        step_id: "draft",
        task_id: task.task_id,
        original: JSON.stringify((item as { draft: unknown }).draft),
        edited,
      });
    return out;
  });
  if (outcome.status === "done")
    await step.do(`post:${key}`, async () => {
      await persist(ctx, outcome.writes, 0);
      return true;
    });
  return outcome;
}

/** Archie's decision at an approval node: the same records as PlaybookRunner.decide. */
async function approvalOutcome(
  d: GraphRuntimeDeps,
  task: StoredTask,
  compiled: CompiledGraph,
  node: GraphNode,
  inputs: Record<string, unknown>,
  item: unknown,
  decision: "approve" | "edit" | "reject",
  editedText: string | null,
): Promise<NodeOutcome> {
  const cfg = node.config as { playbook: string; kind?: string };
  await d.storage.approvals.add({
    task_id: task.task_id,
    step_id: cfg.kind === "check_failed" ? node.id.replace(/_review$/, "") : node.id,
    item_shown: item,
    decision,
    edited_text: decision === "edit" ? editedText : null,
    graph_id: compiled.spec.graphId,
    graph_version: compiled.spec.version,
    node_id: node.id,
  });
  if (decision === "reject") return { status: "rejected" };
  const writes: Record<string, unknown> = { approved: true };
  if (decision === "edit" && editedText) {
    const before = d.runner.gateForGraph(cfg.playbook, inputs);
    const after = d.runner.gateForGraph(cfg.playbook, inputs, editedText);
    for (const k of node.writes)
      if (k !== "approved" && k in after.outputs) writes[k] = after.outputs[k];
    await d.storage.examples.add({
      playbook: task.playbook,
      step_id: "draft",
      task_id: task.task_id,
      original: JSON.stringify(before.item),
      edited: editedText,
    });
  }
  return { status: "done", writes };
}

/** Archie's decision on a graph-run task reaches its workflow as an event. */
export async function sendGraphDecision(
  storage: Storage,
  port: WorkflowPort,
  task: StoredTask,
  decision: "approve" | "edit" | "reject",
  editedText: string | null,
  o: { defaulted?: boolean } = {},
): Promise<boolean> {
  const st = task.state as GraphTaskState & {
    graph_waiting?: { node_id: string; iteration: number };
  };
  if (!st.graph_run || !st.graph_waiting) return false;
  await port.sendEvent(
    st.graph_run.instance_id,
    graphEventType("ga", st.graph_run.run_id, st.graph_waiting.node_id, st.graph_waiting.iteration),
    {
      decision,
      edited_text: editedText,
      ...(o.defaulted ? { defaulted: true } : {}),
    },
  );
  void storage;
  return true;
}
