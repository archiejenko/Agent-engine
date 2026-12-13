import type { ModelsConfig } from "@ae/config";
import { agentForPlaybook, loadAgentsConfig, tagCost } from "@ae/config";
import { type CostMeter, costGbp, type ModelClient, type ModelRequest } from "@ae/ports";
import type { Storage } from "@ae/storage";

/**
 * The single point every agent-side model call passes through (data layer plan, commit 0). Each call
 * writes exactly one `cost_events` row the moment it returns, before the caller sees the answer, so the
 * cost tracker and spend caps never lag behind the money.
 *
 * - The amount uses the same formula the runner has always used (`costGbp` with the configured price,
 *   the fake model priced at its own entry), so cap totals don't change.
 * - A real model call costs money even while external actions run dry, so it's never `dry_run`.
 * - The fake model's calls are marked synthetic (no real money).
 * - Callers only label a call (`req.meter`); they never write cost rows themselves.
 */
const METERED = Symbol.for("ae.metered-model");

export type CostMode = NonNullable<CostMeter["mode"]>;

/**
 * Core build Phase 2: holds a call's WORST-CASE cost on the hard budget before it runs (the global day,
 * the ticket, the agent…), so a model call can never take spend past a cap. Returns null when there is
 * nothing to hold against (no budget connected). Throws when a cap refuses: the call doesn't run.
 */
export type ModelGuard = (
  meter: CostMeter,
  worstGbp: number,
) => Promise<{ settle: (actualGbp: number) => Promise<void> } | null>;

export interface MeterDeps {
  storage: Storage;
  models: ModelsConfig;
  /** The mode a call gets when its label doesn't say (the service's: "sandbox" in a sandbox). */
  mode?: CostMode;
  now?: () => Date;
}

export function priceOfCall(
  models: ModelsConfig,
  model: string,
  usage: { input_tokens: number; output_tokens: number },
) {
  const price = models.prices[model] ?? models.prices["fake-model"];
  return price ? costGbp(usage, price, models.usd_to_gbp) : 0;
}

/**
 * The most a request can cost: every input character as a third of a token (more than real text uses)
 * plus its full max_tokens of output, at the price of the model its role is configured to use (or the
 * dearest configured model when the role isn't listed).
 */
export function worstCaseGbp(models: ModelsConfig, req: ModelRequest): number {
  const roles = models.roles as Record<string, { model: string } | undefined>;
  const named = roles[req.role]?.model;
  const price =
    (named ? models.prices[named] : undefined) ??
    Object.values(models.prices).reduce((a, b) =>
      b.output_usd_per_mtok > a.output_usd_per_mtok ? b : a,
    );
  const chars = (req.system?.length ?? 0) + (req.user?.length ?? 0) + (req.untrusted?.length ?? 0);
  return price
    ? costGbp(
        { input_tokens: Math.ceil(chars / 3), output_tokens: req.max_tokens },
        price,
        models.usd_to_gbp,
      )
    : 0;
}

const providerOf = (model: string) =>
  model === "fake-model"
    ? "fake"
    : model.startsWith("claude")
      ? "anthropic"
      : model.startsWith("gemini")
        ? "google"
        : "other";

/**
 * Core build Phase 2: wraps a model so each call first holds its worst-case cost (`guard`) and settles
 * the real cost after; a refused hold throws and the call never runs. Kept apart from the meter (which
 * is applied once per service) so every caller that needs a hold gets one, however the model is wrapped.
 */
export function guardedModel(
  inner: ModelClient,
  d: { models: ModelsConfig; guard: ModelGuard },
): ModelClient {
  const wrapped: ModelClient = {
    name: inner.name,
    complete: async (req: ModelRequest) => {
      const hold = await d.guard(req.meter ?? {}, worstCaseGbp(d.models, req));
      let res: Awaited<ReturnType<ModelClient["complete"]>>;
      try {
        res = await inner.complete(req);
      } catch (e) {
        // No response: nothing was billed that we can see (the meter writes no cost row either).
        await hold?.settle(0);
        throw e;
      }
      await hold?.settle(priceOfCall(d.models, res.model, res.usage));
      return res;
    },
  };
  // A guarded model is still metered when its inner model is (the runner wraps a metered model).
  if (isMetered(inner)) Object.defineProperty(wrapped, METERED, { value: true });
  return wrapped;
}

export function isMetered(model: ModelClient): boolean {
  return (model as unknown as Record<symbol, boolean>)[METERED] === true;
}

/** Wraps a model so every call writes its cost event. Wrapping twice is a no-op. */
export function meteredModel(inner: ModelClient, d: MeterDeps): ModelClient {
  if (isMetered(inner)) return inner;
  const wrapped: ModelClient = {
    name: inner.name,
    complete: async (req: ModelRequest) => {
      const m = req.meter ?? {};
      const res = await inner.complete(req);
      const amount = priceOfCall(d.models, res.model, res.usage);
      await d.storage.costEvents.add(
        tagCost({
          event_id: crypto.randomUUID(),
          at: (d.now?.() ?? new Date()).toISOString(),
          run_id: m.run_id ?? null,
          graph_id: m.graph_id ?? null,
          graph_version: m.graph_version ?? null,
          node_id: m.node_id ?? null,
          task_id: m.task_id ?? null,
          opportunity_id: m.opportunity_id ?? null,
          revenue_path: m.revenue_path ?? null,
          shape_fingerprint: m.shape ?? null,
          mode: m.mode ?? d.mode ?? "live",
          category: "model",
          unit: "model_call",
          quantity: 1,
          unit_price_gbp: amount,
          amount_gbp: amount,
          price_table_version: d.models.price_table_version,
          synthetic: res.model === "fake-model" || m.synthetic === true,
          dry_run: false,
          playbook: m.playbook ?? null,
          step_id: m.step_id ?? null,
          ticket_id: m.ticket_id ?? null,
          agent: m.playbook ? (agentForPlaybook(loadAgentsConfig(), m.playbook)?.id ?? null) : null,
          provider: providerOf(res.model),
        }),
      );
      return res;
    },
  };
  Object.defineProperty(wrapped, METERED, { value: true });
  return wrapped;
}

/** The same model, with `meter` filled in on every request (a caller's labels win over these). */
export function withMeter(model: ModelClient, meter: CostMeter): ModelClient {
  const labelled: ModelClient = {
    name: model.name,
    complete: (req: ModelRequest) =>
      model.complete({ ...req, meter: { ...meter, ...(req.meter ?? {}) } }),
  };
  if (isMetered(model)) Object.defineProperty(labelled, METERED, { value: true });
  return labelled;
}

/**
 * The portfolio opportunity a task works for: its `opportunity_touch` (touches and interested replies),
 * else its source ref (`opportunity:<id>@<version>:…`, or the Phase 2 `opportunity:<id>:…`).
 */
export function opportunityOfTask(task: {
  source_ref: string;
  state?: Record<string, unknown>;
}): string | null {
  const ot = task.state?.opportunity_touch as { opportunity_id?: unknown } | undefined;
  if (typeof ot?.opportunity_id === "string" && ot.opportunity_id) return ot.opportunity_id;
  return task.source_ref.match(/^opportunity:([^:@]+)/)?.[1] ?? null;
}

/** Cost labels for a task step. */
export function taskMeter(
  task: {
    task_id: string;
    ticket_id?: string | null;
    playbook: string;
    revenue_path: string;
    source_ref: string;
    synthetic?: boolean;
    state?: Record<string, unknown>;
  },
  step_id: string | null,
  extra: CostMeter = {},
): CostMeter {
  return {
    task_id: task.task_id,
    ticket_id: task.ticket_id ?? null,
    playbook: task.playbook,
    step_id,
    revenue_path: task.revenue_path,
    opportunity_id: opportunityOfTask(task),
    synthetic: task.synthetic === true,
    ...extra,
  };
}

/**
 * The website extractor's fallback (2026-11-27): try `primary` (Gemini 4 Hydrogen); if a call errors,
 * or returns text that isn't a JSON object when a JSON schema was asked for, try once more; then use
 * `fallback` (Claude) for that request. Both clients must already be metered, so EVERY attempt that
 * returned a response writes its own cost event: a failed Hydrogen attempt still cost money. A request
 * that errored before any response cost nothing and writes nothing.
 */
export function withFallback(
  primary: ModelClient,
  fallback: ModelClient,
  o: { retries?: number; onFallback?: (reason: string) => void } = {},
): ModelClient {
  if (!isMetered(primary) || !isMetered(fallback))
    throw new Error("withFallback: both models must be metered, so every attempt is on the ledger");
  const tries = 1 + (o.retries ?? 1);
  const wrapped: ModelClient = {
    name: `${primary.name}→${fallback.name}`,
    complete: async (req: ModelRequest) => {
      let reason = "";
      for (let i = 0; i < tries; i++) {
        try {
          const r = await primary.complete(req);
          if (!req.json_schema || isJsonObject(r.text)) return r;
          reason = "invalid JSON";
        } catch (e) {
          reason = (e as Error).message.slice(0, 200);
        }
      }
      o.onFallback?.(reason);
      return fallback.complete(req);
    },
  };
  Object.defineProperty(wrapped, METERED, { value: true });
  return wrapped;
}

function isJsonObject(text: string): boolean {
  try {
    const v = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v);
  } catch {
    return false;
  }
}
