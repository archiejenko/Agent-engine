import type { NodeResult } from "@ae/contracts";
import { askBatched, type BatchEnv, done, failed, parseJson, waiting } from "./types.ts";

/**
 * resolve_adjudicate@1 (batched, PLAN.md §3). Only for quarantined close calls (≤5% of resolves). The
 * model sees STRUCTURED candidate data only (name, number, postcode, status) and picks one or none. Code
 * accepts only an id that is one of the candidates; anything else stays unmatched.
 */
export interface CandidateBusiness {
  entity_id: string;
  name: string;
  postcode: string | null;
  status: string | null;
  score: number;
}

export const ADJUDICATE_PROMPT = {
  id: "resolve_adjudicate",
  version: 1,
  system: `Decide which one candidate company (if any) is the same business as the record. Use only the
fields given. If none clearly matches, answer null. Answer as JSON {"entity_id": "..." or null, "reasoning": "..."}.`,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["entity_id", "reasoning"],
    properties: {
      entity_id: { anyOf: [{ type: "string" }, { type: "null" }] },
      reasoning: { type: "string" },
    },
  },
};

export async function adjudicateNode(
  input: {
    record: { name: string; postcode?: string | null; domain?: string | null };
    candidates: CandidateBusiness[];
  },
  env: BatchEnv,
): Promise<NodeResult<{ business_id: string }>> {
  if (input.candidates.length < 2)
    return failed("bad_input", "adjudication needs two or more candidates");
  const r = await askBatched(env, "resolve_adjudicate@1", 1, {
    prompt_id: ADJUDICATE_PROMPT.id,
    prompt_version: ADJUDICATE_PROMPT.version,
    role: "adjudicator",
    system: ADJUDICATE_PROMPT.system,
    user: JSON.stringify({ record: input.record, candidates: input.candidates }),
    json_schema: ADJUDICATE_PROMPT.schema,
    max_tokens: 300,
  });
  if (r.status === "waiting") return waiting();
  if (r.status === "failed") return failed("model_error", r.error);
  const p = parseJson<{ entity_id: string | null }>(r.result.text);
  const pick = p?.entity_id ? input.candidates.find((c) => c.entity_id === p.entity_id) : undefined;
  if (!pick)
    return failed("no_confident_match", "no candidate chosen (left quarantined)", r.cost_gbp);
  return done({ business_id: `gb-ch:${pick.entity_id}` }, r.cost_gbp);
}
