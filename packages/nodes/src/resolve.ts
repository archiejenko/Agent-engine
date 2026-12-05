import { loadVerificationConfig } from "@ae/config";
import type { NodeResult } from "@ae/contracts";
import { type RecordToResolve, resolveEntity } from "@ae/verification";
import { done, failed, type NodeEnv } from "./types.ts";

/**
 * resolve_entity@1 (deterministic, PLAN.md §3). Matches a raw reference to one business by company
 * number or by score. A close call (two candidates within the margin, or a score in the middle band) is
 * QUARANTINED with its candidates, never guessed: only resolve_adjudicate@1 may decide it.
 */
export interface ResolveOutput {
  business_id: string;
  method: string;
  status: "matched" | "quarantined";
  candidates: { entity_id: string; score: number }[];
}

export async function resolveEntityNode(
  input: { raw_ref: RecordToResolve; market: "UK" | "US" },
  env: NodeEnv,
): Promise<NodeResult<ResolveOutput>> {
  if (input.market !== "UK")
    return failed("bad_input", "only the UK registry is connected (US packs arrive in Phase 6)");
  if (!input.raw_ref?.name?.trim() && !input.raw_ref?.company_number)
    return failed("bad_input", "a name or a company number is needed");
  // No adjudicator here, deliberately: this node never calls a model.
  const r = await resolveEntity(env.storage, input.raw_ref, loadVerificationConfig().resolution);
  if (r.outcome === "matched")
    return done({
      business_id: `gb-ch:${r.entity_id}`,
      method: r.method,
      status: "matched",
      candidates: [],
    });
  const candidates = r.candidates.map((c) => ({ entity_id: c.entity_id, score: c.score }));
  if (!candidates.length) return failed("no_candidate", "no candidate business");
  return done({ business_id: "", method: "quarantine", status: "quarantined", candidates });
}
