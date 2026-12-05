import type { NodeResult } from "@ae/contracts";
import { type ComplyInput, checkSend } from "@ae/guardrails";
import { done, type NodeEnv } from "./types.ts";

/**
 * comply@1 (deterministic, PLAN.md §3 and §6.2). The market pack's rules over a draft and its recipient.
 * The suppression list is read inside `checkSend`, never taken from the caller; every outcome writes one
 * audit entry. Unknown recipient type blocks (UK), never "allow by default". A block is an output, not a
 * failure: the graph routes on `allow`.
 */
export interface ComplyNodeInput {
  check: Omit<ComplyInput, "suppressed" | "lane">;
  meta: {
    opportunity_id: string | null;
    touch_id: string | null;
    business_id: string | null;
    source_ids: string[];
    fact_ids: string[];
    dry_run: boolean;
  };
}
export interface ComplyOutput {
  allow: boolean;
  blocked_by: string[];
  reasons: string[];
  pack: string;
  basis: string | null;
  guardrail_hash: string;
}

export async function complyNode(
  input: ComplyNodeInput,
  env: NodeEnv,
): Promise<NodeResult<ComplyOutput>> {
  const r = await checkSend(
    env.storage,
    { ...input.check, lane: env.lane },
    { ...input.meta, synthetic: env.synthetic },
  );
  return done({
    allow: r.allow,
    blocked_by: r.blocked_by,
    reasons: r.results.filter((x) => !x.ok).map((x) => `${x.rule_id}: ${x.reason}`),
    pack: r.pack,
    basis: r.basis,
    guardrail_hash: r.guardrail_hash,
  });
}
