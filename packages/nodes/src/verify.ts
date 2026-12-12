import type { NodeResult } from "@ae/contracts";
import { askBatched, type BatchEnv, done, failed, norm, parseJson, waiting } from "./types.ts";

/**
 * verify@1 (skeptical second pass, batched, PLAN.md §3, guardrail 3). The model splits a text into its
 * factual claims and says which fact each rests on. CODE decides:
 * - a claim the model ties to no fact, or to a fact that isn't allowed, is rejected;
 * - a "supported" claim must contain its fact's key and appear in the text, or it's rejected (the model
 *   can't pass a claim the code can't match);
 * - independently of the model, every number and every "since/in <year>" in the text must appear in an
 *   allowed fact's statement, so a claim the model missed is still caught.
 * A verifier error is a fail (no send).
 */
export const VERIFY_PROMPT = {
  id: "verify",
  version: 1,
  system: `You check an outbound text against a list of allowed facts. List EVERY factual claim in the text
(anything about the company, its history, size, people, places, numbers, dates or achievements). For each,
give the exact words from the text and the fact_id it rests on, or null if no allowed fact supports it. Do
not judge style. Answer as JSON: {"claims":[{"text":"...","fact_id":"..." or null}]}.`,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["claims"],
    properties: {
      claims: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["text", "fact_id"],
          properties: {
            text: { type: "string" },
            fact_id: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        },
      },
    },
  },
};

export interface AllowedFact {
  fact_id: string;
  statement: string;
  key: string;
}
export interface VerifyOutput {
  passed: boolean;
  rejected: { text: string; why: string }[];
  claims: number;
}

/** The model-free sweep: numbers and years in the text must come from an allowed fact. */
export function unsupportedNumbers(
  text: string,
  facts: AllowedFact[],
  ignore: string[] = [],
): string[] {
  const allowed = facts.map((f) => f.statement).join(" ");
  let t = text;
  for (const x of ignore) t = t.split(x).join(" ");
  const out: string[] = [];
  for (const m of t.matchAll(/\b\d[\d,.]*\b/g)) {
    const n = m[0].replace(/[.,]$/, "");
    if (!allowed.includes(n)) out.push(n);
  }
  return [...new Set(out)];
}

export async function verifyNode(
  input: { text: string; facts: AllowedFact[]; ignore?: string[] },
  env: BatchEnv,
  attempt = 1,
): Promise<NodeResult<VerifyOutput>> {
  if (!input.text?.trim()) return failed("bad_input", "nothing to verify");
  const byId = new Map(input.facts.map((f) => [f.fact_id, f]));
  const r = await askBatched(env, "verify@1", attempt, {
    prompt_id: VERIFY_PROMPT.id,
    prompt_version: VERIFY_PROMPT.version,
    role: "verifier",
    system: VERIFY_PROMPT.system,
    user: `Allowed facts:\n${input.facts.map((f) => `- ${f.fact_id}: ${f.statement}`).join("\n")}\n\nText:\n${input.text}`,
    json_schema: VERIFY_PROMPT.schema,
    max_tokens: 1500,
  });
  if (r.status === "waiting") return waiting();
  if (r.status === "failed") return failed("verifier_error", r.error);
  const parsed = parseJson<{ claims: { text: string; fact_id: string | null }[] }>(r.result.text);
  if (!parsed?.claims)
    return failed("verifier_error", "answer wasn't the expected JSON", r.cost_gbp);

  const rejected: VerifyOutput["rejected"] = [];
  for (const c of parsed.claims) {
    if (!c.fact_id) rejected.push({ text: c.text, why: "no allowed fact supports it" });
    else {
      const f = byId.get(c.fact_id);
      if (!f) rejected.push({ text: c.text, why: `cites ${c.fact_id}, which isn't allowed` });
      else if (!norm(c.text).includes(norm(f.key)))
        rejected.push({ text: c.text, why: `doesn't match its fact ("${f.key}")` });
      else if (!norm(input.text).includes(norm(c.text)))
        rejected.push({ text: c.text, why: "isn't in the text" });
    }
  }
  for (const n of unsupportedNumbers(input.text, input.facts, input.ignore))
    rejected.push({ text: n, why: "a number or date no allowed fact contains" });
  const passed = rejected.length === 0;
  return passed
    ? done({ passed, rejected, claims: parsed.claims.length }, r.cost_gbp)
    : {
        status: "failed",
        failure: "unsupported_claim",
        detail: rejected.map((x) => `${x.text}: ${x.why}`).join("; "),
        cost_gbp: r.cost_gbp,
      };
}
