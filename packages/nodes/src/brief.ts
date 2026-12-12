import type { NodeResult } from "@ae/contracts";
import { BRIEF_FIELDS, buildBrief, type CompanyBrief } from "@ae/infra";
import { getVerifiedFacts } from "@ae/verification";
import {
  askBatched,
  type BatchEnv,
  done,
  failed,
  lanesFor,
  norm,
  parseJson,
  waiting,
} from "./types.ts";

/**
 * brief@1 (batched model work, PLAN.md §3). The deterministic core (`buildBrief`) picks verified facts and
 * writes one checkable statement per fact. The model only turns them into a few readable sentences, each
 * citing the fact ids it uses. Code then DROPS any sentence that cites nothing, cites a fact outside the
 * brief, doesn't contain the cited fact's key, or carries a number no cited statement contains.
 */
export const BRIEF_PROMPT = {
  id: "brief",
  version: 1,
  system: `You write a short factual brief about one UK company for a salesperson.
Use ONLY the numbered statements given. Write 2 to 4 sentences. Each sentence must say which statements it
uses, by fact_id, and must include the statement's key words unchanged. Add no other facts, numbers, dates,
names or opinions. Answer as JSON: {"sentences":[{"text":"...","fact_ids":["..."]}]}.`,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["sentences"],
    properties: {
      sentences: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["text", "fact_ids"],
          properties: {
            text: { type: "string" },
            fact_ids: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  },
};

export interface BriefSentence {
  text: string;
  fact_ids: string[];
}
export interface BriefOutput {
  company_brief: CompanyBrief;
  sentences: BriefSentence[];
  dropped: { text: string; why: string }[];
}

/** The code check on each sentence (also used by the brief eval). */
export function checkSentence(s: BriefSentence, brief: CompanyBrief): string | null {
  if (!s.fact_ids?.length) return "cites no fact";
  const byId = new Map(brief.facts.map((f) => [f.fact_id, f]));
  const cited = s.fact_ids.map((id) => byId.get(id));
  if (cited.some((f) => !f)) return "cites a fact that isn't in the brief";
  for (const f of cited)
    if (f && !norm(s.text).includes(norm(f.key))) return `doesn't contain "${f.key}"`;
  const allowed = cited.map((f) => f?.statement ?? "").join(" ");
  const nameFree = s.text.split(brief.company_name).join(" ");
  for (const m of nameFree.matchAll(/\b\d[\d,.]*\b/g))
    if (!allowed.includes(m[0].replace(/[.,]$/, "")))
      return `number "${m[0]}" isn't in a cited fact`;
  return null;
}

export async function briefNode(
  input: { business_id: string; as_of: string },
  env: BatchEnv,
): Promise<NodeResult<BriefOutput>> {
  const entity = input.business_id.match(/^gb-ch:([A-Z0-9]{8})$/i)?.[1]?.toUpperCase();
  if (!entity) return failed("bad_input", `not a UK business id: ${input.business_id}`);
  const facts = await getVerifiedFacts(env.storage, env.ctx, {
    entities: [entity],
    fields: [...BRIEF_FIELDS],
    minConfidence: 0.5,
    asOf: input.as_of,
    lanes: lanesFor(env.lane),
    caller: "playbook",
  });
  const company = buildBrief(entity, facts, new Date(input.as_of));
  if (!company.facts.length) return failed("no_usable_facts", "no verified facts to brief from");
  const statements = company.facts
    .map((f) => `- fact_id ${f.fact_id} (key: "${f.key}"): ${f.statement}`)
    .join("\n");
  const r = await askBatched(env, "brief@1", 1, {
    prompt_id: BRIEF_PROMPT.id,
    prompt_version: BRIEF_PROMPT.version,
    role: "writer",
    system: BRIEF_PROMPT.system,
    user: `Company: ${company.company_name}\nStatements:\n${statements}`,
    json_schema: BRIEF_PROMPT.schema,
    max_tokens: 1200,
  });
  if (r.status === "waiting") return waiting();
  if (r.status === "failed") return failed("model_error", r.error);
  const parsed = parseJson<{ sentences: BriefSentence[] }>(r.result.text);
  if (!parsed?.sentences)
    return failed("model_error", "answer wasn't the expected JSON", r.cost_gbp);
  const kept: BriefSentence[] = [];
  const dropped: BriefOutput["dropped"] = [];
  for (const s of parsed.sentences) {
    const why = checkSentence(s, company);
    if (why) dropped.push({ text: s.text, why });
    else kept.push(s);
  }
  if (!kept.length)
    return failed("all_sentences_dropped", dropped.map((d) => d.why).join("; "), r.cost_gbp);
  return done({ company_brief: company, sentences: kept, dropped }, r.cost_gbp);
}
