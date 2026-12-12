import type { NodeResult } from "@ae/contracts";
import { type CompanyBrief, checkDraft, type EmailDraft, WRITER_PROMPT } from "@ae/infra";
import { askBatched, type BatchEnv, done, failed, parseJson, waiting } from "./types.ts";

/**
 * write_message@1 (batched, PLAN.md §3). The writer prompt and channel template are the cached system
 * block; an arm changes only the offer line in the user turn, so the cache holds across arms. Code runs
 * the existing truth check and copy rules (`checkDraft`). A failing draft gets ONE retry with the
 * reasons; a second failure is recorded (`copy_rules_failed`), never sent on.
 */
export interface WriteInput {
  company_brief: CompanyBrief;
  offer: string;
  template: string;
  arm: string;
}

export async function writeMessageNode(
  input: WriteInput,
  env: BatchEnv,
): Promise<NodeResult<{ draft: EmailDraft; attempts: number }>> {
  if (!input.company_brief?.facts?.length)
    return failed("bad_input", "a brief with facts is needed");
  let cost = 0;
  let feedback = "";
  for (const attempt of [1, 2]) {
    const r = await askBatched(env, "write_message@1", attempt, {
      prompt_id: WRITER_PROMPT.id,
      prompt_version: WRITER_PROMPT.version,
      role: "writer",
      // Cached prefix: the writer's rules + the channel template (stable across arms and companies).
      system: `${WRITER_PROMPT.system}\n\nChannel template:\n${input.template}`,
      user: `Offer (${input.arm}): ${input.offer}\n\nBrief:\n${JSON.stringify(input.company_brief)}${feedback}`,
      max_tokens: 800,
    });
    if (r.status === "waiting") return waiting();
    if (r.status === "failed") return failed("model_error", r.error, cost);
    cost += r.cost_gbp;
    const draft = parseJson<EmailDraft>(r.result.text);
    const reasons = draft ? checkDraft(draft, input.company_brief) : ["answer wasn't JSON"];
    if (draft && reasons.length === 0) return done({ draft, attempts: attempt }, cost);
    feedback = `\n\nYour last draft failed these checks; fix them:\n- ${reasons.join("\n- ")}`;
    if (attempt === 2) return failed("copy_rules_failed", reasons.join("; "), cost);
  }
  return failed("copy_rules_failed", "unreachable", cost);
}
