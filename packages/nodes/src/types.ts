import type { Lane, NodeResult } from "@ae/contracts";
import type { ToolRegistry } from "@ae/infra";
import { batchedCall, customIdFor } from "@ae/infra";
import type { CostMeter, ModelClient, ModelRequest, ModelResult, WebFetcher } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import type { VerificationContext } from "@ae/verification";

/**
 * What a node gets to work with (v4 Phase 3). The types ARE the guardrail:
 * - `NodeEnv` (every deterministic node: detect_signal, resolve_entity, comply, measure) has no model;
 * - `BatchEnv` nodes reach the model only through the batched model-jobs queue (never a direct call);
 * - `RealtimeEnv` (handle_reply only) holds a model for urgent work;
 * - `SendEnv` (send only) holds the tool registry and the task it acts for, and no model.
 * A static test also checks the deterministic files import no model code.
 */
export interface NodeEnv {
  storage: Storage;
  ctx: VerificationContext;
  now: () => Date;
  synthetic: boolean;
  /** The lane of the work (task or opportunity): facts above it are never read. */
  lane: Lane;
  /** The graph run this node runs in (for model-job custom ids and cost labels). */
  run_id: string;
}

export interface BatchEnv extends NodeEnv {
  meter?: CostMeter;
}

export interface RealtimeEnv extends NodeEnv {
  model: ModelClient;
  meter?: CostMeter;
}

/**
 * Outbound Phase 4: icp_research and list_build hold the Gemini model (grounding tools only) and, for
 * icp_research, a page fetcher whose text is used ONLY to check evidence quotes (untrusted data, never
 * sent back to a model as instructions). No tool registry: they can't act.
 */
export interface GroundedEnv extends NodeEnv {
  gemini: ModelClient;
  web?: WebFetcher;
  meter?: CostMeter;
}

/**
 * Outbound Phase 5: contacts_find, verify_email and report hold the tool registry for their own tools only
 * (each call names the business, so the allocation gate checks it) and, for report, a page fetcher for the
 * business's own home page. No model: they're deterministic.
 */
export interface ToolsEnv extends NodeEnv {
  tools: ToolRegistry;
  task: StoredTask;
  web?: WebFetcher;
}

export interface SendEnv extends NodeEnv {
  tools: ToolRegistry;
  task: StoredTask;
}

const ORDER: Record<Lane, number> = { open: 0, paid_own_use: 1, licensed: 2 };
/** The lanes work in `lane` may read: its own and every less restrictive one. */
export const lanesFor = (lane: Lane): Lane[] =>
  (["open", "paid_own_use", "licensed"] as Lane[]).filter((l) => ORDER[l] <= ORDER[lane]);

export const done = <O>(output: O, cost_gbp = 0): NodeResult<O> => ({
  status: "done",
  output,
  cost_gbp,
});
export const failed = <O>(failure: string, detail: string, cost_gbp = 0): NodeResult<O> => ({
  status: "failed",
  failure,
  detail,
  cost_gbp,
});
export const waiting = <O>(on = "event:model_batch"): NodeResult<O> => ({
  status: "waiting",
  on,
  cost_gbp: 0,
});

/** Parses a model's JSON answer; null when it isn't JSON (a recorded failure for the caller). */
export function parseJson<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      return JSON.parse(m[0]) as T;
    } catch {
      return null;
    }
  }
}

/**
 * One batched model call for one node attempt: queued once, answered once (never paid twice). The
 * system prompt is cached for an hour (batches can take that long).
 */
export async function askBatched(
  env: BatchEnv,
  nodeRef: string,
  attempt: number,
  req: Omit<ModelRequest, "urgency" | "cache" | "meter">,
): Promise<
  | { status: "done"; result: ModelResult; cost_gbp: number }
  | { status: "failed"; error: string }
  | { status: "waiting" }
> {
  const custom_id = await customIdFor(env.run_id, nodeRef, attempt);
  return batchedCall(
    env.storage,
    {
      ...req,
      urgency: "batch",
      cache: "1h",
      meter: { ...(env.meter ?? {}), run_id: env.run_id, synthetic: env.synthetic },
    },
    { custom_id, run_id: env.run_id, node_ref: nodeRef, attempt, synthetic: env.synthetic },
  );
}

/** Normalises whitespace and case, for "does this text appear in that text" checks done in code. */
export const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
