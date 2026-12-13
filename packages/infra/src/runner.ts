import type { InfraConfig, ModelsConfig } from "@ae/config";
import type { Role } from "@ae/contracts";
import { assertAllocated } from "@ae/guardrails";
import { costGbp, type ModelClient } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { type BudgetPort, releaseStep, reserveForStep, settleStep } from "./budget.ts";
import { checkSpend, queuePaused, SpendCapError } from "./controls.ts";
import { playbooksPausedByKeys } from "./keys.ts";
import {
  type CostMode,
  guardedModel,
  meteredModel,
  taskMeter,
  withMeter,
} from "./metered-model.ts";
import type { LoadedPlaybook } from "./playbook.ts";
import type { ToolCallRecord, ToolRegistry, ToolResult } from "./tools.ts";

/**
 * The outbound hard gate for the older playbooks (PLAN-outbound.md §7): a playbook that writes to or
 * contacts one company runs none of its steps (no brief, no draft, no letter) unless that company is in
 * a campaign Archie approved. Checked in the one step executor, which the runner and both graph runtimes
 * share. The company is the last part of the task's source_ref (`entity:<number>`).
 */
export const OUTREACH_PLAYBOOK_ACTION: Readonly<Record<string, "write" | "letter">> = {
  sme_outreach: "write",
  sme_letter: "letter",
};

/**
 * Executes a task through its playbook: each role step gets ONLY the tools its step lists, outputs
 * are checked before continuing, a failed check retries the producing step once with the reason and
 * then stops for review, gates pause for Archie. Every step is logged with tokens and cost.
 */
export interface RoleStepContext {
  task: StoredTask;
  stepId: string;
  role: Role;
  /** Outputs of earlier steps, keyed by their output name. Never contains raw untrusted content. */
  inputs: Record<string, unknown>;
  /** Raw untrusted tool results from THIS step (never given to the operator). */
  tools: { call(name: string, args: unknown): Promise<ToolResult> };
  model: ModelClient;
  examples: { original: string; edited: string }[];
  retryReason: string | null;
  dryRunExternal?: boolean;
}

export interface RoleStepResult {
  output: unknown;
  model?: string | null;
  usage?: { input_tokens: number; output_tokens: number };
  check?: { passed: boolean; reasons: string[] };
}

export type RoleImpl = (ctx: RoleStepContext) => Promise<RoleStepResult>;

export interface PlaybookImpl {
  roles: Record<string, RoleImpl>;
  /** Text Archie sees at a gate, and how an edit replaces it. */
  gateItem(state: TaskState): unknown;
  applyEdit?(state: TaskState, edited: string): void;
}

export interface TaskState {
  next_step: number;
  outputs: Record<string, unknown>;
  retried: string[];
  attempts: number;
  awaiting?: { step_id: string; item: unknown; kind: "gate" | "check_failed" };
}

export interface RunnerDeps {
  storage: Storage;
  infra: InfraConfig;
  models: ModelsConfig;
  model: ModelClient;
  tools: ToolRegistry;
  playbooks: Map<string, LoadedPlaybook>;
  impls: Map<string, PlaybookImpl>;
  now?: () => Date;
  /** Hard budgets (v2 Phase 3): reserve before each step, settle at the real cost. */
  budget?: BudgetPort;
  /** Mode stamped on this runner's cost events ("sandbox" in a sandbox service). */
  costMode?: CostMode;
}

/** Graph tags for a role step: kept on the run log (first three) and on its cost events (all). */
export interface StepTags {
  graph_id: string;
  graph_version: number;
  node_id: string;
  run_id?: string;
  shape?: string;
  mode?: CostMode;
}

async function hash01(text: string): Promise<number> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return ((h[0] as number) * 256 + (h[1] as number)) / 65536;
}

const initialState = (): TaskState => ({ next_step: 0, outputs: {}, retried: [], attempts: 0 });

export class PlaybookRunner {
  /** Every model call this runner makes writes its own cost event (data layer plan, commit 0). */
  private readonly model: ModelClient;

  constructor(private readonly d: RunnerDeps) {
    const metered = meteredModel(d.model, {
      storage: d.storage,
      models: d.models,
      ...(d.costMode ? { mode: d.costMode } : {}),
      ...(d.now ? { now: d.now } : {}),
    });
    // Core build Phase 2: every model call holds its worst-case cost on the hard budget (task,
    // ticket, playbook, agent, global day) before it runs, and settles the real cost after.
    this.model = guardedModel(metered, {
      models: d.models,
      guard: async (meter, worst) => {
        const budget = this.d.budget;
        const task = meter.task_id ? await this.d.storage.tasks.get(meter.task_id) : null;
        if (!budget || !task) return null;
        const id = await reserveForStep(
          this.d.storage,
          this.d.infra,
          budget,
          task,
          worst,
          this.now(),
        );
        return {
          settle: (actual: number) =>
            settleStep(this.d.storage, budget, id, task, worst, actual).then(() => undefined),
        };
      },
    });
  }

  private now() {
    return this.d.now ? this.d.now() : new Date();
  }

  private async load(taskId: string) {
    const task = await this.d.storage.tasks.get(taskId);
    if (!task) throw new Error(`task ${taskId} not found`);
    const pb = this.d.playbooks.get(task.playbook);
    const impl = this.d.impls.get(task.playbook);
    if (!pb || !impl) throw new Error(`playbook ${task.playbook} not loaded`);
    if (pb.spec.version !== task.playbook_version)
      throw new Error(
        `task needs ${task.playbook} v${task.playbook_version}, loaded v${pb.spec.version}`,
      );
    const state: TaskState = { ...initialState(), ...(task.state as Partial<TaskState>) };
    return { task, pb, impl, state };
  }

  /** Run until done, a gate, a failure, or a review stop. */
  async run(taskId: string): Promise<StoredTask> {
    if (await queuePaused(this.d.storage))
      throw new Error("queue is paused (spend cap or manual pause)");
    const { task, pb, impl, state } = await this.load(taskId);
    if (
      task.status === "done" ||
      task.status === "cancelled" ||
      task.status === "awaiting_approval"
    )
      return task;
    // v3 rule 20: a failing key pauses only the playbooks that depend on it. The task waits, untouched.
    const pausedBy = (await playbooksPausedByKeys(this.d.storage)).get(task.playbook);
    if (pausedBy) return task;
    await this.d.storage.tasks.update(task.task_id, { status: "running" });

    const steps = pb.spec.steps;
    try {
      while (state.next_step < steps.length) {
        const step = steps[state.next_step] as (typeof steps)[number];
        if ("gate" in step) {
          // Autonomy is set per playbook (never per run): L3 skips the gate; L2 gates a sample only.
          const sampled = (await hash01(task.task_id)) < this.d.infra.autonomy.l2_review_sample;
          if (
            state.outputs.approved === true ||
            task.autonomy === "L3" ||
            (task.autonomy === "L2" && !sampled)
          ) {
            state.next_step++;
            continue;
          }
          state.awaiting = { step_id: step.id, item: impl.gateItem(state), kind: "gate" };
          await this.d.storage.tasks.update(task.task_id, {
            status: "awaiting_approval",
            state: state as unknown as Record<string, unknown>,
          });
          return (await this.d.storage.tasks.get(task.task_id)) as StoredTask;
        }
        if (step.role === "operator" && task.autonomy === "L0") {
          // L0 = draft only: operator (acting) steps never run.
          state.outputs[step.output] = { skipped: "L0: draft only" };
          state.next_step++;
          continue;
        }
        // A passing step's advanced state is saved in the step's own end-of-step batch.
        let advanced = false;
        const res = await this.execStep(
          task,
          pb,
          impl,
          state,
          state.next_step,
          null,
          undefined,
          async (s, r) => {
            if (r.check && !r.check.passed) return;
            advanced = true;
            await s.tasks.update(task.task_id, {
              state: { ...state, next_step: state.next_step + 1 } as unknown as Record<
                string,
                unknown
              >,
            });
          },
        );
        if (advanced) {
          state.next_step++;
          continue;
        }
        if (res.check && !res.check.passed) {
          // Retry the step that produced the checked output, once, with the reasons.
          const producerIdx = state.next_step - 1;
          const producer = steps[producerIdx];
          if (producer && "role" in producer && !state.retried.includes(producer.id)) {
            state.retried.push(producer.id);
            await this.execStep(task, pb, impl, state, producerIdx, res.check.reasons.join("; "));
            const again = await this.execStep(task, pb, impl, state, state.next_step, null);
            if (again.check?.passed) {
              state.next_step++;
              continue;
            }
            res.check = again.check;
          }
          state.awaiting = {
            step_id: step.id,
            kind: "check_failed",
            item: { reasons: res.check?.reasons ?? [], draft: impl.gateItem(state) },
          };
          await this.d.storage.tasks.update(task.task_id, {
            status: "awaiting_approval",
            state: state as unknown as Record<string, unknown>,
          });
          await this.d.storage.alerts.raise(
            "check_failed",
            `Task ${task.task_id} failed its check twice; waiting for review`,
            res.check,
          );
          return (await this.d.storage.tasks.get(task.task_id)) as StoredTask;
        }
        state.next_step++;
        await this.d.storage.tasks.update(task.task_id, {
          state: state as unknown as Record<string, unknown>,
        });
      }
      await this.d.storage.tasks.update(task.task_id, {
        status: "done",
        state: state as unknown as Record<string, unknown>,
      });
    } catch (e) {
      const transient =
        !(e instanceof SpendCapError) && /timeout|ECONN|429|5\d\d/.test((e as Error).message);
      state.attempts++;
      const failed = !transient || state.attempts >= this.d.infra.max_attempts;
      await this.d.storage.tasks.update(task.task_id, {
        status: failed ? "failed" : "queued",
        error: (e as Error).message.slice(0, 500),
        state: state as unknown as Record<string, unknown>,
      });
      if (!failed) return (await this.d.storage.tasks.get(task.task_id)) as StoredTask;
    }
    return (await this.d.storage.tasks.get(task.task_id)) as StoredTask;
  }

  private async execStep(
    task: StoredTask,
    pb: LoadedPlaybook,
    impl: PlaybookImpl,
    state: TaskState,
    idx: number,
    retryReason: string | null,
    tags?: StepTags,
    /** Extra writes that belong in the step's end-of-step batch (the task's advanced state). */
    onCommit?: (s: Storage, res: RoleStepResult) => Promise<void>,
  ): Promise<RoleStepResult> {
    const step = pb.spec.steps[idx];
    if (!step || !("role" in step)) throw new Error(`step ${idx} is not a role step`);
    const roleImpl = impl.roles[step.id];
    if (!roleImpl) throw new Error(`no implementation for step ${step.id}`);
    const fresh = (await this.d.storage.tasks.get(task.task_id)) as StoredTask;
    const action = OUTREACH_PLAYBOOK_ACTION[fresh.playbook];
    if (action)
      await assertAllocated(this.d.storage, {
        business_id: String(fresh.source_ref.split(":").pop()),
        action,
      });
    await checkSpend(this.d.storage, this.d.infra, fresh, 0, this.now());

    const untrustedSeen: ToolCallRecord[] = [];
    const started = Date.now();
    const meter = taskMeter(fresh, step.id, {
      ...(tags
        ? {
            graph_id: tags.graph_id,
            graph_version: tags.graph_version,
            node_id: tags.node_id,
            run_id: tags.run_id ?? null,
            shape: tags.shape ?? null,
          }
        : {}),
      ...(tags?.mode ? { mode: tags.mode } : {}),
    });
    const ctx: RoleStepContext = {
      task: fresh,
      stepId: step.id,
      role: step.role,
      // The operator never receives raw fetched content: inputs are step OUTPUTS only, and
      // untrusted tool results are kept inside the step that fetched them.
      inputs: { ...state.outputs },
      tools: {
        call: async (name, args) => {
          const r = await this.d.tools.call(name, args, {
            task: fresh,
            role: step.role,
            step_tools: step.tools,
            meter,
          });
          if (r.untrusted)
            untrustedSeen.push({
              tool: name,
              args,
              result: "[untrusted content withheld from log]",
              blocked: false,
              error: null,
            });
          return r;
        },
      },
      model: withMeter(this.model, meter),
      examples: (await this.d.storage.examples.list(task.playbook, step.id, 3)).map((e) => ({
        original: e.original,
        edited: e.edited,
      })),
      retryReason,
    };
    // Core build Phase 2: no flat hold per step any more. Each model call inside the step holds its own
    // worst case (the meter's guard) and each paid tool its price or maximum (the registry), so the
    // budget is checked before every call, never after.
    const res: Awaited<ReturnType<typeof roleImpl>> = await roleImpl(ctx);
    const usage = res.usage ?? { input_tokens: 0, output_tokens: 0 };
    const price = res.model
      ? (this.d.models.prices[res.model] ?? this.d.models.prices["fake-model"])
      : undefined;
    const cost = price ? costGbp(usage, price, this.d.models.usd_to_gbp) : 0;
    state.outputs[step.output] = res.output;
    const calls = this.d.tools
      .drainCalls()
      .map((c) =>
        untrustedSeen.some((u) => u.tool === c.tool)
          ? { ...c, result: "[untrusted content withheld from log]" }
          : c,
      );
    // The end of the step is ONE batch per database (data layer plan, step 5): the budget settlement,
    // the task's cost and (via onCommit) its new state in core; the run log in telemetry. The call's
    // cost event was already written as the call returned, so the tracker never waits for this.
    await this.d.storage.unit(async (s) => {
      await s.runLog.append({
        task_id: task.task_id,
        step_id: retryReason ? `${step.id}` : step.id,
        role: step.role,
        model: res.model ?? null,
        tool_calls: calls as never,
        output: (res.output ?? null) as never,
        check_result: res.check ?? null,
        tokens: { input: usage.input_tokens, output: usage.output_tokens },
        cost_gbp: cost,
        duration_ms: Date.now() - started,
        timestamp: this.now().toISOString(),
        ...(tags
          ? { graph_id: tags.graph_id, graph_version: tags.graph_version, node_id: tags.node_id }
          : {}),
      });
      if (cost > 0) await s.tasks.addCost(task.task_id, cost);
      await onCommit?.(s, res);
    });
    // After the batch, so a cap hit can never throw away the step's own records. The daily caps
    // already see the cost event; the task budget adds this step's cost to the total read before it.
    if (cost > 0)
      await checkSpend(this.d.storage, this.d.infra, fresh, cost, this.now(), { recorded: true });
    return res;
  }

  // ---- Task graph (graph plan, G1): converted playbooks run their role nodes through the SAME step
  // code as this runner. The interpreter owns control flow; these run one step or render one gate.

  /** Runs one role step of a task's playbook with exactly `inputs` (the node's declared reads). */
  async runStepForGraph(
    taskId: string,
    stepId: string,
    inputs: Record<string, unknown>,
    retryReason: string | null,
    tags: StepTags,
  ): Promise<RoleStepResult> {
    const { task, pb, impl } = await this.load(taskId);
    const idx = pb.spec.steps.findIndex((s) => s.id === stepId);
    if (idx < 0) throw new Error(`${task.playbook} has no step ${stepId}`);
    const state: TaskState = { ...initialState(), next_step: idx, outputs: { ...inputs } };
    return this.execStep(task, pb, impl, state, idx, retryReason, tags);
  }

  /** What Archie sees at a gate, and an edit applied, for a playbook's outputs (graph approval nodes). */
  gateForGraph(playbook: string, outputs: Record<string, unknown>, editedText?: string) {
    const impl = this.d.impls.get(playbook);
    if (!impl) throw new Error(`playbook ${playbook} has no implementation`);
    const state: TaskState = { ...initialState(), outputs: structuredClone(outputs) };
    const item = impl.gateItem(state);
    if (editedText !== undefined) impl.applyEdit?.(state, editedText);
    return { item, outputs: state.outputs };
  }

  /** Archie's decision at a gate: approve / edit / reject. Edits become playbook examples. */
  async decide(
    taskId: string,
    decision: "approve" | "edit" | "reject",
    editedText: string | null = null,
  ): Promise<StoredTask> {
    const { task, impl, state } = await this.load(taskId);
    if (task.status !== "awaiting_approval" || !state.awaiting)
      throw new Error(`task ${taskId} isn't waiting for approval`);
    if (decision === "edit" && !editedText) throw new Error("an edit needs the edited text");
    const awaiting = state.awaiting;
    await this.d.storage.approvals.add({
      task_id: task.task_id,
      step_id: awaiting.step_id,
      item_shown: awaiting.item,
      decision,
      edited_text: decision === "edit" ? editedText : null,
    });
    if (decision === "edit") {
      const original = JSON.stringify(impl.gateItem(state));
      impl.applyEdit?.(state, editedText as string);
      await this.d.storage.examples.add({
        playbook: task.playbook,
        step_id: "draft",
        task_id: task.task_id,
        original,
        edited: editedText as string,
      });
    }
    delete state.awaiting;
    if (decision === "reject") {
      await this.d.storage.tasks.update(task.task_id, {
        status: "cancelled",
        state: state as unknown as Record<string, unknown>,
      });
      return (await this.d.storage.tasks.get(task.task_id)) as StoredTask;
    }
    // Approve/edit: continue after the gate (a check_failed stop resumes at the gate itself).
    const gateIdx = (await this.load(taskId)).pb.spec.steps.findIndex(
      (s) => s.id === awaiting.step_id,
    );
    state.next_step =
      awaiting.kind === "gate"
        ? gateIdx + 1
        : (await this.load(taskId)).pb.spec.steps.findIndex((s) => "gate" in s) + 1;
    state.outputs.approved = true;
    await this.d.storage.tasks.update(task.task_id, {
      status: "queued",
      state: state as unknown as Record<string, unknown>,
    });
    return this.run(taskId);
  }

  /** Stuck tasks time out to failed with a reason. */
  async timeoutStuck(): Promise<number> {
    const cutoff = new Date(
      this.now().getTime() - this.d.infra.task_timeout_minutes * 60_000,
    ).toISOString();
    // Tasks owned by a workflow (claim fulfilment) wait for days by design: not stuck.
    const stuck = (await this.d.storage.tasks.stuck(cutoff)).filter(
      (t) => !(t.state as { workflow_instance?: string }).workflow_instance,
    );
    for (const t of stuck)
      await this.d.storage.tasks.update(t.task_id, {
        status: "failed",
        error: `timed out after ${this.d.infra.task_timeout_minutes} minutes`,
      });
    return stuck.length;
  }
}
