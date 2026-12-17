import {
  type AgentsConfig,
  agentForPlaybook,
  type InfraConfig,
  loadAgentsConfig,
  loadModelsConfig,
  loadSystemBudgetsConfig,
  type ModelsConfig,
  type SystemBudgetsConfig,
} from "@ae/config";
import { CLOSED_STATUSES } from "@ae/contracts";
import type { CostMeter, ModelClient, ModelRequest } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { isMetered, meteredModel, priceOfCall, worstCaseGbp } from "@ae/verification";
import {
  type BudgetPort,
  departmentScope,
  isExplore,
  LocalBudgetPort,
  playbookDailyCap,
  type ScopeLimit,
  scopesFor,
  spendTier,
} from "./budget.ts";
import { pauseQueueForBudget, SpendCapError } from "./controls.ts";
import { blockTicketForBudget } from "./tickets.ts";

/**
 * Review fix 1+2 (2026-12-14): the ONE spend gateway. Every model call (Claude, Gemini, the Batch API)
 * and every paid tool call reserves its WORST-CASE cost here before it runs, and settles the real cost
 * after. A refused reservation throws SpendCapError and the call never runs. The global daily cap is the
 * ceiling over everything.
 *
 * What a call is charged to, in this order (from its cost label, `req.meter`):
 * 1. its TASK: the task's budget, its ticket, the playbook's day, its agent's day, the global day (and the
 *    weekly explore share for exploratory work);
 * 2. else its TICKET: the ticket's cap (a closed ticket can spend nothing), the playbook's day, the
 *    agent's day, the global day;
 * 3. else a named SYSTEM budget (system-budgets.json): this month's system ticket (created on first use,
 *    capped at monthly_gbp; refused when used up), plus per_hour_gbp where set, plus the same day caps;
 * 4. else nothing: the call is REFUSED. There is no unreserved path.
 *
 * Only this file may wrap a raw model (the meter and the hold); an architecture test enforces it
 * (packages/infra/src/__tests__/spend-gateway.test.ts).
 */

const GATEWAY = Symbol("ae.spend-gateway");
const HOUR_MS = 3_600_000;

/** A call that names no task, ticket or system budget: refused, never run unreserved. */
export class UnchargedCallError extends SpendCapError {
  constructor(what: string) {
    super(
      `${what}: no task, ticket or system budget named on the call (req.meter); refused rather than run unreserved`,
    );
    this.name = "UnchargedCallError";
  }
}

export interface GatewayDeps {
  storage: Storage;
  infra: InfraConfig;
  models?: ModelsConfig;
  /** Absent: an in-process book. Its counter is always seeded from cost_events, so caps still hold. */
  budget?: BudgetPort | null;
  agents?: AgentsConfig;
  systems?: SystemBudgetsConfig;
  now?: () => Date;
  /** The mode a call gets when its label doesn't say ("sandbox" in a sandbox service). */
  mode?: CostMeter["mode"];
}

/** One held amount. Settle with the real cost, or release when nothing was spent. */
export interface Hold {
  id: string;
  amount: number;
  settle(actualGbp: number): Promise<void>;
  release(): Promise<void>;
}

/** Who a call is charged to, once resolved. */
interface Charge {
  task: StoredTask | null;
  ticket_id: string | null;
  playbook: string | null;
  system: string | null;
}

const dayKey = (d: Date) => d.toISOString().slice(0, 10);
const monthKey = (d: Date) => d.toISOString().slice(0, 7);
const hourStart = (d: Date) => `${d.toISOString().slice(0, 13)}:00:00.000Z`;

export const systemTicketSubject = (name: string, at: Date) => `system:${name}:${monthKey(at)}`;

/**
 * This month's ticket for a named system budget, created on first use (idempotent on its subject).
 * Its cap is the config's monthly figure; Archie can top it up through the normal ticket budget card.
 */
export async function systemTicket(
  storage: Storage,
  name: string,
  now: Date,
  systems: SystemBudgetsConfig = loadSystemBudgetsConfig(),
  agents: AgentsConfig = loadAgentsConfig(),
): Promise<string> {
  const b = systems.budgets[name];
  if (!b) throw new UnchargedCallError(`unknown system budget "${name}"`);
  const subject = systemTicketSubject(name, now);
  const found = await storage.tickets.bySubject(subject, "task");
  if (found) return found.ticket_id;
  const ticket_id = `tkt_sys_${name}_${monthKey(now).replace("-", "")}`;
  await storage.tickets.insert({
    ticket_id,
    type: "task",
    title: `System budget: ${b.title} (${monthKey(now)})`.slice(0, 200),
    summary: `Model and paid calls with no task of their own are charged here (system-budgets.json "${name}"). Cap £${b.monthly_gbp.toFixed(2)} this month${b.per_hour_gbp ? `, at most £${b.per_hour_gbp.toFixed(2)} an hour` : ""}.`,
    priority: "normal",
    parent_ticket_id: null,
    created_by: "system",
    assigned_agent: agentForPlaybook(agents, b.playbook)?.id ?? null,
    subject_ref: subject,
    budget_cap_gbp: b.monthly_gbp,
    cost_to_serve_gbp: null,
    cost_to_serve_basis: null,
    cost_to_acquire_gbp: null,
    cost_to_acquire_basis: null,
    market: null,
    finding_key: null,
    synthetic: false,
    requires_approval: false,
    at: now.toISOString(),
    initial_status: "in_progress",
  });
  // Two callers racing: the insert is keyed on the ticket id, so both end on the same row.
  return (await storage.tickets.bySubject(subject, "task"))?.ticket_id ?? ticket_id;
}

export class SpendGateway {
  readonly budget: BudgetPort;
  readonly models: ModelsConfig;
  private readonly agents: AgentsConfig;
  private readonly systems: SystemBudgetsConfig;

  constructor(private readonly d: GatewayDeps) {
    this.budget = d.budget ?? new LocalBudgetPort();
    this.models = d.models ?? loadModelsConfig();
    this.agents = d.agents ?? loadAgentsConfig();
    this.systems = d.systems ?? loadSystemBudgetsConfig();
  }

  private now() {
    return this.d.now?.() ?? new Date();
  }

  /** Works out who pays from a cost label; refuses a label that names nobody. */
  private async charge(meter: CostMeter, what: string): Promise<Charge> {
    if (meter.task_id) {
      const task = await this.d.storage.tasks.get(meter.task_id);
      if (!task) throw new UnchargedCallError(`${what}: task ${meter.task_id} not found`);
      return {
        task,
        ticket_id: task.ticket_id ?? null,
        playbook: meter.playbook ?? task.playbook,
        system: null,
      };
    }
    if (meter.ticket_id) {
      // A call that also names a system keeps that system's hourly cap even when a ticket pays (the
      // label fills in the system ticket, and a caller may name its own ticket): conservative.
      if (meter.system && !this.systems.budgets[meter.system])
        throw new UnchargedCallError(`${what}: unknown system budget "${meter.system}"`);
      return {
        task: null,
        ticket_id: meter.ticket_id,
        playbook: meter.playbook ?? null,
        system: meter.system ?? null,
      };
    }
    if (meter.system) {
      const b = this.systems.budgets[meter.system];
      if (!b) throw new UnchargedCallError(`${what}: unknown system budget "${meter.system}"`);
      const ticket_id = await systemTicket(
        this.d.storage,
        meter.system,
        this.now(),
        this.systems,
        this.agents,
      );
      return {
        task: null,
        ticket_id,
        playbook: meter.playbook ?? b.playbook,
        system: meter.system,
      };
    }
    throw new UnchargedCallError(what);
  }

  /** The scopes a ticket- or system-charged call counts against (a task's come from scopesFor). */
  private async ticketScopes(c: Charge, now: Date): Promise<ScopeLimit[]> {
    const { storage, infra } = this.d;
    const day = `${dayKey(now)}T00:00:00.000Z`;
    const ex = infra.caps.exclude_steps;
    const t = c.ticket_id ? await storage.tickets.get(c.ticket_id) : null;
    const scopes: ScopeLimit[] = [
      {
        key: `ticket:${c.ticket_id}`,
        cap: !t || CLOSED_STATUSES.includes(t.status) ? 0 : t.budget_cap_gbp,
        seed_spent: await storage.costEvents.spendFor({
          ticket: c.ticket_id as string,
          excludeSteps: ex,
        }),
      },
      {
        key: `global:${dayKey(now)}`,
        cap: infra.caps.global_per_day_gbp,
        seed_spent: await storage.costEvents.spendSince(day, { excludeSteps: ex }),
      },
    ];
    if (c.playbook) {
      const tier = await spendTier(storage, c.playbook, now);
      scopes.push({
        key: `playbook:${c.playbook}:${dayKey(now)}`,
        cap: playbookDailyCap(infra, c.playbook, tier),
        seed_spent: await storage.costEvents.spendSince(day, {
          playbook: c.playbook,
          excludeSteps: ex,
        }),
      });
      const agent = agentForPlaybook(this.agents, c.playbook);
      if (agent)
        scopes.push({
          key: `agent:${agent.id}:${dayKey(now)}`,
          cap: agent.daily_cap_gbp,
          seed_spent: await storage.costEvents.spendFor({
            agent: agent.id,
            since: day,
            excludeSteps: ex,
          }),
        });
      const dept = await departmentScope(storage, infra, c.playbook, now);
      if (dept) scopes.push(dept);
    }
    const perHour = c.system ? this.systems.budgets[c.system]?.per_hour_gbp : undefined;
    if (c.system && perHour !== undefined)
      scopes.push({
        key: `system:${c.system}:hour:${hourStart(now).slice(0, 13)}`,
        cap: perHour,
        seed_spent: await storage.costEvents.spendFor({
          ticket: c.ticket_id as string,
          since: hourStart(now),
          excludeSteps: ex,
        }),
      });
    return scopes;
  }

  /**
   * Reserves `amount` against everything the label is charged to, all or nothing. Refused: the queue
   * pauses when a shared cap (global, playbook, agent, explore) is full; a full ticket is blocked for
   * budget; a full task or hourly cap stops only this call. Archie is alerted once per full scope.
   */
  async hold(
    meter: CostMeter,
    amount: number,
    o: { what: string; id?: string } = { what: "a paid call" },
  ): Promise<Hold> {
    const now = this.now();
    const c = await this.charge(meter, o.what);
    const scopes = c.task
      ? await scopesFor(this.d.storage, this.d.infra, c.task, now, this.agents)
      : await this.ticketScopes(c, now);
    const id = o.id ?? crypto.randomUUID();
    const task_id = c.task?.task_id ?? null;
    const playbook = c.playbook;
    const explore = c.task ? isExplore(c.task) : false;
    const r = await this.budget.reserve(id, amount, scopes);
    const { storage } = this.d;
    if (!r.ok) {
      await storage.budgetEvents.put({
        id,
        task_id,
        playbook,
        explore,
        reserved_gbp: amount,
        actual_gbp: null,
        status: "refused",
        reason: `${r.scope}: £${r.used.toFixed(2)} of £${r.cap.toFixed(2)} used`,
      });
      if (r.scope.startsWith("ticket:"))
        await blockTicketForBudget({ storage, now: () => now }, r.scope.slice("ticket:".length), {
          cap: r.cap,
          used: r.used,
          asked: amount,
          task_id: task_id ?? "",
        });
      else if (!r.scope.startsWith("task:") && !r.scope.startsWith("system:"))
        await pauseQueueForBudget(storage, "budget");
      // One alert per full scope and cap (the key carries the day, month or hour; a top-up re-arms it).
      const flag = `spend_refused:${r.scope}:${r.cap}`;
      if (!(await storage.controls.get<boolean>(flag))) {
        await storage.controls.set(flag, true, "budget");
        await storage.alerts.raise(
          "spend_cap",
          `Budget refused for ${playbook ?? c.system ?? "a call"}: ${r.scope} has £${Math.max(0, r.cap - r.used).toFixed(2)} left of £${r.cap.toFixed(2)}`,
          { task_id, ticket_id: c.ticket_id, system: c.system, scope: r.scope },
        );
      }
      throw new SpendCapError(`budget ${r.scope} full`);
    }
    await storage.budgetEvents.put({
      id,
      task_id,
      playbook,
      explore,
      reserved_gbp: amount,
      actual_gbp: null,
      status: "reserved",
      reason: null,
    });
    const settle = async (actual: number) => {
      const s = await this.budget.settle(id, actual);
      await storage.budgetEvents.put({
        id,
        task_id,
        playbook,
        explore,
        reserved_gbp: amount,
        actual_gbp: actual,
        status: actual > 0 ? "settled" : "released",
        reason:
          s.overrun > 0
            ? `cost £${actual.toFixed(4)} was above the £${amount.toFixed(4)} reserved`
            : null,
      });
      if (s.overrun > 0)
        await storage.alerts.raise(
          "budget_overrun",
          `${playbook ?? c.system ?? "a call"}: a call cost more than reserved`,
          { task_id, ticket_id: c.ticket_id, reserved: amount, actual },
        );
    };
    return { id, amount, settle, release: () => settle(0) };
  }

  /**
   * Settles a hold taken earlier under a known id (a Batch API item: held at submit, settled when its
   * result is collected, maybe on a later tick). Unknown ids settle nothing.
   */
  async settleHeld(id: string, actual: number): Promise<void> {
    const s = await this.budget.settle(id, actual);
    await this.d.storage.budgetEvents.put({
      id,
      task_id: null,
      playbook: null,
      explore: false,
      reserved_gbp: 0,
      actual_gbp: actual,
      status: actual > 0 ? "settled" : "released",
      reason: s.overrun > 0 ? `cost £${actual.toFixed(4)} was above what was held` : null,
    });
  }

  /** The label a call is metered under once charged: the ticket and playbook filled in. */
  async label(meter: CostMeter, what: string): Promise<CostMeter> {
    const c = await this.charge(meter, what);
    return {
      ...meter,
      ticket_id: meter.ticket_id ?? c.ticket_id,
      playbook: meter.playbook ?? c.playbook,
    };
  }

  /**
   * A raw model, made safe to call: each call is charged (refused if it names nobody), holds its worst
   * case first, writes its cost event when it returns, and settles the real cost. Wrapping a gateway
   * model again returns it unchanged.
   */
  model(raw: ModelClient): ModelClient {
    if (isGatewayModel(raw)) return raw;
    if (isMetered(raw))
      throw new Error(
        `spend gateway: "${raw.name}" is already metered but not guarded; pass the raw client instead`,
      );
    const metered = meteredModel(raw, {
      storage: this.d.storage,
      models: this.models,
      ...(this.d.mode ? { mode: this.d.mode } : {}),
      ...(this.d.now ? { now: this.d.now } : {}),
    });
    const wrapped: ModelClient = {
      name: raw.name,
      complete: async (req: ModelRequest) => {
        const what = `model call ${req.prompt_id}`;
        const meter = await this.label(req.meter ?? {}, what);
        const sent = { ...req, meter };
        const hold = await this.hold(meter, worstCaseGbp(this.models, sent), { what });
        let res: Awaited<ReturnType<ModelClient["complete"]>>;
        try {
          res = await metered.complete(sent);
        } catch (e) {
          // No response: nothing billed that we can see (the meter wrote no cost row either).
          await hold.release();
          throw e;
        }
        await hold.settle(priceOfCall(this.models, res.model, res.usage));
        return res;
      },
    };
    Object.defineProperty(wrapped, GATEWAY, { value: true });
    // Still metered (callers check this before trusting the ledger).
    Object.defineProperty(wrapped, Symbol.for("ae.metered-model"), { value: true });
    return wrapped;
  }
}

/** True for a model built by SpendGateway.model (charged, held and metered on every call). */
export function isGatewayModel(m: ModelClient): boolean {
  return (m as unknown as Record<symbol, boolean>)[GATEWAY] === true;
}

/** The id a Batch API item holds its reservation under, from submit until its result is collected. */
export const batchHoldId = (customId: string) => `batch:${customId}`;
