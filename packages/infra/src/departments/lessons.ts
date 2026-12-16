import { type Department, departmentForLessons } from "@ae/config/departments";
import type { ModelClient } from "@ae/ports";
import type { DecisionRow, Storage } from "@ae/storage";
import { addLesson, distillPending, syncCompanySources } from "../memory.ts";
import { bundledDepartments } from "./registry.ts";

/**
 * Departments step 3: Archie's reject-with-reason becomes a lesson for the department that learns from
 * that decision type (`memory.lessons_from` in its spec). Archie's words are kept verbatim; "what happened" is
 * built here from the card, so nothing from outside is copied in as instructions.
 *
 * Topics: the decision type, plus any `topics` the card's context names (e.g. "reply:price_objection").
 * A department run whose events name a matching topic loads the lesson.
 */
export function lessonTopics(x: DecisionRow): string[] {
  const ctx = (x.context ?? {}) as { topics?: unknown };
  const extra = Array.isArray(ctx.topics)
    ? ctx.topics.filter((t): t is string => typeof t === "string")
    : [];
  return [x.type, ...extra];
}

export function whatHappened(x: DecisionRow): string {
  const opts = x.options.map((o) => `${o.key} ("${o.label}")`).join(", ");
  const money =
    x.money_at_stake_gbp > 0 ? ` Money at stake: £${x.money_at_stake_gbp} (${x.money_kind}).` : "";
  return [
    `Archie rejected a ${x.type} card on ${(x.decided_at ?? x.created_at).slice(0, 10)}.`,
    `Card: ${x.summary.replace(/\s+/g, " ").trim().slice(0, 400)}`,
    `Options: ${opts}. Recommended: ${x.recommended}.${money}`,
  ].join("\n");
}

export async function lessonFromRejection(
  storage: Storage,
  x: DecisionRow,
  reason: string,
  at: string,
  departments?: Map<string, Department>,
): Promise<{ department: string; path: string; version: number; created: boolean } | null> {
  const dept = departmentForLessons(departments ?? (await bundledDepartments()), x.type);
  if (!dept) return null;
  const r = await addLesson(
    storage,
    dept,
    {
      what_happened: whatHappened(x),
      feedback: reason,
      topics: lessonTopics(x),
      decision_id: x.id,
    },
    {
      author: "archie (telegram)",
      at,
      untrusted: false,
      sources: [`decision:${x.id}`],
      labels: x.synthetic ? ["synthetic"] : [],
    },
  );
  return { department: dept, ...r };
}

/**
 * The departments job's memory pass (every 5 minutes), each part on its own so one failure doesn't stop
 * the others or the inbox runs:
 * 1. company/sources.md follows the source registry;
 * 2. a reason Archie gave whose lesson couldn't be saved at the time is saved now;
 * 3. up to `memory.distill_per_tick` new lessons per department get their "why" and "principle".
 */
export async function memoryTick(d: {
  storage: Storage;
  model: ModelClient;
  now: () => Date;
  departments?: Map<string, Department>;
}): Promise<Record<string, unknown>> {
  const at = d.now().toISOString();
  const depts = d.departments ?? (await bundledDepartments());
  const out: Record<string, unknown> = {};
  try {
    out.sources_updated = await syncCompanySources(d.storage, at);
  } catch (e) {
    out.sources_error = (e as Error).message.slice(0, 200);
  }
  const caught: string[] = [];
  try {
    for (const r of await d.storage.telegram.reasons.withoutLesson(10)) {
      const x = await d.storage.decisions.get(r.decision_id);
      if (!x || !r.reason) continue;
      const l = await lessonFromRejection(d.storage, x, r.reason, r.used_at ?? at, depts);
      // "-": no department learns from this type any more; marked so it isn't retried every tick.
      await d.storage.telegram.reasons.setLesson(r.prompt_message_id, l?.path ?? "-");
      if (l) caught.push(l.path);
    }
  } catch (e) {
    out.catch_up_error = (e as Error).message.slice(0, 200);
  }
  out.lessons_caught_up = caught;
  for (const dept of depts.values()) {
    try {
      out[`distilled:${dept.spec.department}`] = await distillPending(d.storage, d.model, dept, at);
    } catch (e) {
      out[`distill_error:${dept.spec.department}`] = (e as Error).message.slice(0, 200);
    }
  }
  return out;
}
