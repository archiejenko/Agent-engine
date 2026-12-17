import type { AgentsConfig, InfraConfig } from "@ae/config";
import { agentForPlaybook, loadAgentsConfig, loadModelsConfig, tagCost } from "@ae/config";
import type { Department } from "@ae/config/departments";
import { type Role, ToolRegistration } from "@ae/contracts";
import {
  actionPolicy,
  canonicalBusinessId,
  checkAllocation,
  deniedToolAction,
  isLimitedPlaybook,
  type PolicyResult,
} from "@ae/guardrails";
import type { CostMeter } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import type { BudgetPort } from "./budget.ts";
import { externalActionsAllowed } from "./controls.ts";
import { bundledDepartments, departmentOfPlaybook } from "./departments/registry.ts";
import { KeyError, KeyFailedError, type KeyRing, scrub } from "./keys.ts";
import { taskMeter } from "./metered-model.ts";
import { type Hold, SpendGateway } from "./spend-gateway.ts";

/**
 * Tool registry. Every tool call goes through `call`, which enforces (in code, not prompts):
 * - the tool is listed for this playbook step;
 * - the role is allowed (only the operator may call external tools — guardrail 4);
 * - the task's lane is allowed (a licensed task can't call external/customer-serving tools — guardrail 1);
 * - kill switches: when external actions are off, external tools AND tools that spend money run in
 *   DRY-RUN (guardrail 7, rule 9);
 * - a tool whose price varies reserves its maximum on the budget before it runs and settles the real cost
 *   after (integrations I1);
 * - the outbound hard gate: a tool tagged `requires_allocation` acts on one business only when that
 *   business holds a campaign allocation Archie approved whose state allows the action. Checked before
 *   the dry-run decision, so an unallocated business is refused even while sends are simulated;
 * - per-tool rate limit; cost per call is added to the task;
 * - keys (v3 rule 20): a tool's declared keys are injected here on LIVE calls only, and every injected
 *   value is scrubbed from the result, the error and the call log before anyone else sees them.
 * A blocked call throws ToolBlockedError and is logged.
 */
export interface ToolContext {
  task: StoredTask;
  role: Role;
  step_tools: string[];
  /** Cost labels (step, graph run…); the registry writes one cost event per completed call. */
  meter?: CostMeter;
  /**
   * The business (and campaign) a per-business tool acts on. Tools tagged `requires_allocation` are
   * refused without an approved campaign allocation for it (PLAN-outbound.md §7).
   */
  allocation?: { business_id: string; opportunity_id?: string | null };
  /**
   * Departments step 2: Archie's recorded approval (owner_approvals id) for exactly this call. A call the
   * policy defers goes ahead with it. Without one, a send also looks for Archie's approval of the task's
   * draft card. A defaulted decision never counts (rule 19).
   */
  approval_id?: string;
}

/** The policy's verdict on one call, as recorded in the run log. */
export interface PolicyNote {
  verdict: "proceed" | "block" | "defer";
  rule: string;
  action: string;
  /** Set when a defer went ahead because Archie approved it. */
  approval_id?: string;
  /** Set when a defer went ahead because the call ran in dry run. */
  dry_run_continued?: boolean;
}

/** Decision types whose approval stands for a send by the same task: the draft cards. */
const DRAFT_DECISIONS = ["opportunity_draft", "draft"];
const SEND_ACTIONS = new Set(["send_reply_in_campaign", "send_campaign_email", "publish_external"]);
/** The options that approve, per decision type a tool call can be approved through. */
const APPROVING: Record<string, string[]> = {
  tool_call: ["approve"],
  tool_send: ["approve"],
  opportunity_draft: ["approve", "edit"],
  draft: ["approve", "edit"],
};

/** The decision source for one deferred call: the task, the tool and its exact arguments. */
export async function deferredCallRef(taskId: string, tool: string, args: unknown) {
  return `tool:${await effectKeyFor(taskId, tool, args, false)}`;
}

export interface ToolResult {
  result: unknown;
  /** Untrusted results (fetched pages, emails) never reach the operator role. */
  untrusted: boolean;
  dry_run: boolean;
}

export type ToolHandler = (
  args: unknown,
  env: {
    task: StoredTask;
    dryRun: boolean;
    keys?: Record<string, string>;
    /**
     * Queue the writes that record what the call did (data layer plan follow-up): the registry runs
     * them in ONE batch per database together with the effect's result and the call's cost event, or
     * writes none of them. A handler that throws has its queued writes discarded.
     */
    record: (fn: (s: Storage) => Promise<void>) => void;
  },
) => Promise<{
  result: unknown;
  untrusted?: boolean;
  /**
   * What this call really cost, for a tool that `spends` (an Actor run, a payment, or £0 when served
   * from the fetch cache). Ignored for other tools. The registry alerts if it's above the reserved max.
   */
  cost_gbp?: number;
}>;

export class ToolBlockedError extends Error {
  constructor(
    readonly tool: string,
    readonly reason: string,
  ) {
    super(`tool ${tool} blocked: ${reason}`);
  }
}

/**
 * Departments step 2: the action policy said `defer`. The call needs Archie: nothing was recorded or
 * attempted. A ToolBlockedError, so every caller that already stops safely on a refusal does the same here;
 * a department run turns `decision_request` into a decision and ends `deferred`.
 */
export class ToolDeferredError extends ToolBlockedError {
  constructor(
    tool: string,
    readonly decision_request: {
      tool: string;
      action: PolicyResult["action"];
      rule: string;
      department: string | null;
      department_level: number;
      task_id: string;
      amount_gbp: number;
    },
  ) {
    super(tool, `deferred to Archie: ${decision_request.rule}`);
    this.name = "ToolDeferredError";
  }
}

export interface ToolCallRecord {
  /** Departments step 2: the action policy's verdict (absent on calls refused before the policy). */
  policy?: PolicyNote;
  tool: string;
  args: unknown;
  result: unknown;
  blocked: boolean;
  error: string | null;
}

export class ToolRegistry {
  private readonly tools = new Map<string, { reg: ToolRegistration; handler: ToolHandler }>();
  private readonly recent = new Map<string, number[]>();
  readonly calls: ToolCallRecord[] = [];
  /** Where keys come from. Production always sets it; without it, tools get no keys (local fakes). */
  keys: KeyRing | null = null;
  /** Stamped on every tool cost event (models.json price_table_version). */
  priceTableVersion = loadModelsConfig().price_table_version;
  /**
   * Sandbox (graph plan G3): every external tool runs dry whatever the kill switches say, and no key is
   * ever injected. Set once, at construction of a sandbox service.
   */
  sandbox = false;
  /**
   * The hard budget (BudgetObject in production). A tool with `max_cost_gbp` can't run live without it:
   * its maximum is reserved here before the call (integrations I1).
   */
  budget: BudgetPort | null = null;
  /**
   * Core build Phase 2: the named agents (agents.json). Each playbook belongs to one agent; every cost
   * event is stamped with it so Archie sees cost per agent. Tool permissions stay per playbook step.
   */
  agents: AgentsConfig = loadAgentsConfig();
  /**
   * Departments step 2: the department specs the action policy reads (a task's playbook → agent →
   * department → autonomy_level and approval_threshold_gbp). A task in no department is judged at level 0
   * with a £0 threshold, the most restrictive.
   */
  departments: () => Promise<Map<string, Department>> = bundledDepartments;

  constructor(
    private readonly storage: Storage,
    private readonly cfg: InfraConfig,
    private readonly now: () => number = Date.now,
  ) {}

  register(reg: ToolRegistration, handler: ToolHandler) {
    const r = ToolRegistration.parse(reg); // contract guardrails (external ⇒ operator-only, no licensed)
    this.tools.set(r.name, { reg: r, handler });
  }

  get(name: string) {
    return this.tools.get(name)?.reg ?? null;
  }

  /** Read-only listing of every registration (the graph layer's node library export). */
  list(): ToolRegistration[] {
    return [...this.tools.values()].map((t) => t.reg).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Called on a guardrail breach (a call outside the rules), before the call is refused. */
  onBreach:
    | ((d: { playbook: string; task_id: string; tool: string; reason: string }) => Promise<void>)
    | null = null;

  /**
   * Departments step 2: the owner approval that lets a deferred call go ahead, or null. It must be Archie's
   * recorded answer (never a defaulted decision, rule 19), choose an approving option, and be for exactly
   * this call: a `tool_call` decision about this task, tool and arguments, or, for a send, the task's own
   * draft card. Repeats stay safe: an external call is still recorded once (rule 17).
   */
  private async approvalFor(
    ctx: ToolContext,
    name: string,
    args: unknown,
    action: string,
  ): Promise<string | null> {
    const ref = await deferredCallRef(ctx.task.task_id, name, args);
    const ok = async (approvalId: string): Promise<boolean> => {
      const a = await this.storage.ownerApprovals.get(approvalId);
      if (a?.kind !== "decision") return false;
      const v = (a.value ?? {}) as { decision_id?: unknown; option?: unknown };
      if (typeof v.decision_id !== "string") return false;
      const x = await this.storage.decisions.get(v.decision_id);
      if (x?.status !== "decided" || x.approval_id !== approvalId) return false;
      if (x.chosen_option !== v.option || x.chosen_option === x.safe_default) return false;
      if (!(APPROVING[x.type] ?? []).includes(x.chosen_option as string)) return false;
      if (x.type === "tool_call" || x.type === "tool_send") return x.source_ref === ref;
      return SEND_ACTIONS.has(action) && x.source_ref === `task:${ctx.task.task_id}`;
    };
    if (ctx.approval_id) return (await ok(ctx.approval_id)) ? ctx.approval_id : null;
    const tool = await this.storage.decisions.decidedFor(["tool_call", "tool_send"], ref);
    if (tool?.approval_id && (await ok(tool.approval_id))) return tool.approval_id;
    if (!SEND_ACTIONS.has(action)) return null;
    const card = await this.storage.decisions.decidedFor(
      DRAFT_DECISIONS,
      `task:${ctx.task.task_id}`,
    );
    return card?.approval_id && (await ok(card.approval_id)) ? card.approval_id : null;
  }

  async call(name: string, args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const t = this.tools.get(name);
    const refuse = async (reason: string, breach: boolean, policy?: PolicyNote): Promise<never> => {
      this.calls.push({
        tool: name,
        args,
        result: null,
        blocked: true,
        error: reason,
        ...(policy ? { policy } : {}),
      });
      if (breach && this.onBreach)
        await this.onBreach({
          playbook: ctx.task.playbook,
          task_id: ctx.task.task_id,
          tool: name,
          reason,
        });
      throw new ToolBlockedError(name, reason);
    };
    if (!t) return refuse("not registered", true);
    const { reg } = t;
    // Phase 5 deny-list: a task under the watcher's or fixer's playbook may not call any tool that acts
    // externally or performs a deny-listed action (send, charge…), whatever the step lists.
    const denied =
      deniedToolAction(ctx.task.playbook, name) ??
      (isLimitedPlaybook(ctx.task.playbook) && reg.external ? "send_start" : null);
    if (denied)
      await refuse(`the ${ctx.task.playbook} playbook may not ${denied.replace(/_/g, " ")}`, true);
    if (!ctx.step_tools.includes(name)) await refuse("not listed for this playbook step", true);
    if (!reg.allowed_roles.includes(ctx.role))
      await refuse(`role ${ctx.role} may not call it`, true);
    if (!reg.allowed_lanes.includes(ctx.task.lane))
      await refuse(`lane ${ctx.task.lane} not allowed`, true);
    if (ctx.task.lane === "licensed" && (reg.external || reg.serves_customer))
      await refuse("licensed tasks can't act externally or serve customers", true);
    if (ctx.task.lane === "paid_own_use" && reg.serves_customer)
      await refuse("paid_own_use tasks can't serve customers (own outreach only)", true);
    if (reg.requires_allocation) {
      const fromArgs =
        reg.business_arg && args && typeof args === "object"
          ? (args as Record<string, unknown>)[reg.business_arg]
          : undefined;
      const named = typeof fromArgs === "string" && fromArgs.trim() ? fromArgs : null;
      const business = ctx.allocation?.business_id ?? named;
      if (!business) await refuse("names no business, so the allocation gate can't clear it", true);
      if (
        named &&
        ctx.allocation &&
        canonicalBusinessId(named) !== canonicalBusinessId(ctx.allocation.business_id)
      )
        await refuse("its arguments name a different business from the allocation", true);
      const gate = await checkAllocation(this.storage, {
        business_id: business as string,
        opportunity_id: ctx.allocation?.opportunity_id ?? null,
        action: reg.requires_allocation,
      });
      if (!gate.allowed)
        await refuse(
          `allocation gate: ${reg.requires_allocation} ${business}: ${gate.reason}`,
          true,
        );
    }
    // Rule 9: acting outside AND spending money are both external actions, so both run dry while the
    // kill switches are on, and always in the sandbox.
    const dryRun =
      reg.external || reg.spends
        ? this.sandbox || !(await externalActionsAllowed(this.storage, this.cfg, ctx.task.playbook))
        : false;
    // Departments step 2: proceed / block / defer, before anything is recorded, reserved or attempted
    // (rate window, effects, keys, budget). The checks below still apply after a proceed.
    // - block: refused, always.
    // - defer: goes ahead only with Archie's recorded approval of this call (or of the task's draft card,
    //   for a send). In DRY RUN a defer is recorded and the dry run carries on: nothing real happens, and
    //   the run log shows what would have waited for Archie. Paid calls still meet the spend caps.
    const dept = departmentOfPlaybook(await this.departments(), ctx.task.playbook);
    const amount = reg.max_cost_gbp ?? reg.cost_gbp_per_call;
    const verdict = actionPolicy({
      department_level: dept?.spec.autonomy_level ?? 0,
      action: reg.action,
      amount_gbp: amount,
      approval_threshold_gbp: dept?.spec.spend.approval_threshold_gbp ?? 0,
      // Only reached after the allocation gate above has cleared this business.
      in_approved_campaign: reg.requires_allocation !== undefined,
    });
    const policy: PolicyNote = { ...verdict };
    if (verdict.verdict === "block") await refuse(`action policy: ${verdict.rule}`, true, policy);
    if (verdict.verdict === "defer") {
      const approval = await this.approvalFor(ctx, name, args, verdict.action);
      if (approval) policy.approval_id = approval;
      else if (dryRun) policy.dry_run_continued = true;
      else {
        const e = new ToolDeferredError(name, {
          tool: name,
          action: verdict.action,
          rule: verdict.rule,
          department: dept?.spec.department ?? null,
          department_level: dept?.spec.autonomy_level ?? 0,
          task_id: ctx.task.task_id,
          amount_gbp: amount,
        });
        this.calls.push({
          tool: name,
          args,
          result: null,
          blocked: true,
          error: e.message,
          policy,
        });
        throw e;
      }
    }
    const window = (this.recent.get(name) ?? []).filter((x) => this.now() - x < 60_000);
    if (window.length >= reg.rate_limit_per_min) await refuse("rate limit", false);
    window.push(this.now());
    this.recent.set(name, window);

    // Every live spending call reserves against the hard budget first (task, playbook tier, GLOBAL day,
    // explore). A fixed-price tool reserves its listed price, a variable one its maximum. Without the
    // budget there is nothing to hold it against, so it can't run live: the global daily cap is the
    // ceiling for every paid call, whatever a playbook's spend tier says (core build, 2026-12-12).
    const hold = reg.max_cost_gbp ?? reg.cost_gbp_per_call;
    if (reg.spends && !dryRun && !this.budget)
      await refuse("no budget to reserve this call's cost against", false);
    // Departments step 2 (P3): a paid call in dry run still meets the spend caps. It holds what it would
    // cost against every cap (department day included) and lets go at once: nothing is spent, but a day
    // that is already full refuses it, exactly as a live call would be refused.
    if (reg.spends && dryRun && this.budget && !this.sandbox && hold > 0) {
      const probe = await new SpendGateway({
        storage: this.storage,
        infra: this.cfg,
        budget: this.budget,
        now: () => new Date(this.now()),
      }).hold({ task_id: ctx.task.task_id }, hold, { what: `paid tool ${name} (dry run)` });
      await probe.release();
    }
    // Keys: injected for live calls only (a dry run touches no provider). A failing or missing key is
    // refused here, before anything is recorded or attempted.
    let injected: { keys: Record<string, string>; secrets: string[] } | null = null;
    if (reg.keys?.length && !dryRun && this.keys && !this.sandbox) {
      try {
        injected = await this.keys.forTool(reg.keys);
      } catch (e) {
        if (e instanceof KeyError) await refuse(e.message, false);
        throw e;
      }
    }
    const secrets = injected?.secrets ?? [];
    // No repeated external actions (v2 rule 17): an external call is recorded BEFORE it runs. A retried
    // or resumed step with the same task, tool and arguments gets the first result back, or is refused
    // while the first attempt's outcome is unknown (until a person checks, or the tool confirms it didn't
    // happen). A dry run and a live run of the same call are different effects.
    // A variable-cost call (an Actor run, a payment) is recorded the same way: a crash after the provider
    // ran it and before its result was saved must never run (and pay for) it again (integrations I2 fix).
    let effectKey: string | null = null;
    if (reg.external || reg.max_cost_gbp !== undefined) {
      effectKey = await effectKeyFor(ctx.task.task_id, name, args, dryRun);
      const prior = await this.storage.effects.get(effectKey);
      if (prior?.status === "done") {
        this.calls.push({
          tool: name,
          args,
          result: prior.result,
          blocked: false,
          error: null,
          policy,
        });
        // Handed back marked exactly as the first call was (an outside response stays untrusted).
        return { result: prior.result, untrusted: prior.untrusted, dry_run: prior.dry_run };
      }
      if (prior && prior.status !== "not_happened")
        await refuse(
          `an earlier attempt's outcome is unknown (${prior.status}); not repeating it until someone checks`,
          false,
        );
      if (prior?.status === "not_happened")
        await this.storage.effects.finish(effectKey, "unknown", null, "retrying");
      else
        await this.storage.effects.start({
          key: effectKey,
          task_id: ctx.task.task_id,
          tool: name,
          dry_run: dryRun,
          // Kept so an unknown outcome can be explained and settled without a second call.
          args: scrub(args, secrets),
        });
    }
    // Variable cost: reserve the most this call can cost before it runs (all-or-nothing across the task,
    // playbook, day and explore scopes). A refusal pauses the queue and alerts, like any cap.
    // Review fix 1+2: through the ONE spend gateway, the same hold every model call takes.
    let reservation: Hold | null = null;
    if (reg.spends && !dryRun && this.budget) {
      try {
        reservation = await new SpendGateway({
          storage: this.storage,
          infra: this.cfg,
          budget: this.budget,
          now: () => new Date(this.now()),
        }).hold({ task_id: ctx.task.task_id }, hold, { what: `paid tool ${name}` });
      } catch (e) {
        if (effectKey)
          await this.storage.effects.finish(effectKey, "not_happened", null, (e as Error).message);
        throw e;
      }
    }
    // What the tool reported (provider message id…), kept if recording it afterwards fails.
    let reported: unknown = null;
    // What this call cost, once the tool said so (kept for the failure path below).
    let knownPrice: number | null = null;
    try {
      const recorded: ((s: Storage) => Promise<void>)[] = [];
      const raw = await t.handler(args, {
        task: ctx.task,
        dryRun,
        ...(injected ? { keys: injected.keys } : {}),
        record: (fn) => {
          recorded.push(fn);
        },
      });
      const out = { ...raw, result: scrub(raw.result, secrets) };
      reported = out.result;
      const untrusted = out.untrusted ?? false;
      // The price of this call. A spending tool may report what it really cost (a variable-cost run, or
      // £0 when served from the fetch cache); without a report, the listed price (or the maximum).
      const reportedCost = Number.isFinite(raw.cost_gbp)
        ? Math.max(0, raw.cost_gbp as number)
        : null;
      const price = reg.spends
        ? (reportedCost ?? reg.max_cost_gbp ?? reg.cost_gbp_per_call)
        : reg.cost_gbp_per_call;
      if (reservation) {
        await reservation.settle(price);
        reservation = null;
      }
      if (injected && this.keys) for (const k of reg.keys ?? []) await this.keys.used(k, true);
      // After the call: the effect's result, the task cost and the call's cost event in ONE batch
      // (data layer plan, step 5), so none can be written without the others. The effect's start was
      // recorded on its own before the call ran (rule 17).
      // One cost event per completed call, written now (data layer plan, commit 0). A dry-run call
      // didn't incur its price: recorded as dry_run at £0, so it never counts as live spend.
      knownPrice = price;
      await this.storage.unit(async (s) => {
        for (const fn of recorded) await fn(s);
        if (effectKey) await s.effects.finish(effectKey, "done", out.result, null, untrusted);
        if (price > 0) await s.tasks.addCost(ctx.task.task_id, price);
        await s.costEvents.add(tagCost(this.costEvent(ctx, name, price, dryRun)));
      });
      this.calls.push({
        tool: name,
        args,
        result: out.result,
        blocked: false,
        error: null,
        policy,
      });
      return { result: out.result, untrusted, dry_run: dryRun };
    } catch (e) {
      // A tool that refuses BEFORE acting throws ToolBlockedError: nothing happened, a retry may run.
      // A provider that refused the key (KeyFailedError) did nothing either; the key is marked failing.
      // Any other error: we can't tell whether the action happened, so a person must check.
      const message = scrub((e as Error).message, secrets);
      // The reservation: released when nothing happened; otherwise kept as spent at the maximum, because
      // we can't tell what the provider charged (never under-count money).
      if (reservation) {
        if (e instanceof ToolBlockedError || e instanceof KeyFailedError)
          await reservation.release();
        else await reservation.settle(hold);
      }
      // A spending tool that failed after it may have reached the provider (a timeout, a lost response,
      // a crash while saving): its price is recorded as spent, at what it reported or else its maximum
      // (or listed price), because we can't tell what was charged. Never under-count money.
      if (
        reg.spends &&
        !dryRun &&
        !(e instanceof ToolBlockedError || e instanceof KeyFailedError)
      ) {
        const spent = knownPrice ?? reg.max_cost_gbp ?? reg.cost_gbp_per_call;
        if (spent > 0)
          await this.storage
            .unit(async (s) => {
              await s.tasks.addCost(ctx.task.task_id, spent);
              await s.costEvents.add(tagCost(this.costEvent(ctx, name, spent, false)));
            })
            .catch(() => undefined); // the original error matters more; budgets already hold it
      }
      if (e instanceof KeyFailedError && this.keys)
        await this.keys.used(e.key, false, message, secrets);
      if (effectKey)
        await this.storage.effects.finish(
          effectKey,
          e instanceof ToolBlockedError || e instanceof KeyFailedError ? "not_happened" : "unknown",
          reported,
          message,
        );
      this.calls.push({ tool: name, args, result: null, blocked: false, error: message, policy });
      if (secrets.length === 0) throw e;
      if (e instanceof KeyFailedError) throw new KeyFailedError(e.key, message);
      if (e instanceof ToolBlockedError)
        throw new ToolBlockedError(e.tool, scrub(e.reason, secrets));
      throw new Error(message);
    }
  }

  /**
   * One cost event per completed call (data layer plan, commit 0). A dry-run call didn't incur its
   * price: recorded as dry_run at £0, so it never counts as live spend.
   */
  private costEvent(ctx: ToolContext, name: string, price: number, dryRun: boolean) {
    const m = { ...taskMeter(ctx.task, null), ...(ctx.meter ?? {}) };
    const agents = this.agents;
    return {
      // Core build Phase 2: which ticket, named agent and provider this cost was for.
      ticket_id: ctx.task.ticket_id ?? null,
      agent: agentForPlaybook(agents, ctx.task.playbook)?.id ?? null,
      provider: this.tools.get(name)?.reg.provider ?? "internal",
      event_id: crypto.randomUUID(),
      at: new Date(this.now()).toISOString(),
      run_id: m.run_id ?? null,
      graph_id: m.graph_id ?? null,
      graph_version: m.graph_version ?? null,
      node_id: m.node_id ?? null,
      task_id: ctx.task.task_id,
      opportunity_id: m.opportunity_id ?? null,
      revenue_path: m.revenue_path ?? null,
      shape_fingerprint: m.shape ?? null,
      mode: m.mode ?? (this.sandbox ? ("sandbox" as const) : ("live" as const)),
      category: "tool" as const,
      unit: `call:${name}`,
      quantity: 1,
      unit_price_gbp: price,
      amount_gbp: dryRun ? 0 : price,
      price_table_version: this.priceTableVersion,
      synthetic: m.synthetic === true,
      dry_run: dryRun,
      playbook: m.playbook ?? null,
      step_id: m.step_id ?? null,
      // Outbound Phase 5: per-business spend (the "never contacted" panel).
      business_id: ctx.allocation ? canonicalBusinessId(ctx.allocation.business_id) : null,
    };
  }

  drainCalls(): ToolCallRecord[] {
    return this.calls.splice(0);
  }
}

/** Stable key for one external call: task + tool + canonical arguments + dry-run flag. */
export async function effectKeyFor(taskId: string, tool: string, args: unknown, dryRun: boolean) {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v as object)
              .sort()
              .map((k) => [k, canon((v as Record<string, unknown>)[k])]),
          )
        : v;
  const bytes = new TextEncoder().encode(JSON.stringify(canon(args)) ?? "null");
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${taskId}:${tool}:${dryRun ? "dry" : "live"}:${hash}`;
}
