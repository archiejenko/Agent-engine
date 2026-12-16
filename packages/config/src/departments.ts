import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { BUNDLED_DEPARTMENTS } from "./departments.generated.ts";
import {
  AgentId,
  type InfraConfig,
  loadInfraConfig,
  loadModelsConfig,
  type ModelsConfig,
} from "./index.ts";

/**
 * Departments plan (brain/build-reports/departments-plan.md), PR 1: the department spec.
 *
 * A department is one `departments/<name>/spec.md` in git: YAML front matter (validated here) plus nine
 * prose sections. The Worker has no filesystem, so `pnpm gen:departments` bundles the files into
 * departments.generated.ts (a test fails when the bundle is stale). Agents can never change a spec
 * (rule 14, CODEOWNERS): raising autonomy or spend is Archie's edit.
 *
 * Which agents a department runs is said ONCE, here (the spec's `agents`), not also in agents.json, so
 * the two can't drift.
 */

/** The nine sections every spec must have, in this order (Archie's prompt, layer 0). */
export const SPEC_SECTIONS = [
  "Identity and mission",
  "Responsibilities",
  "Data sources and tools",
  "How it decides",
  "Guardrails",
  "Task scope",
  "Scheduled loops",
  "Success metrics",
  "Self-improvement",
] as const;

/** Agents that serve the whole system and belong to no department (core build Phase 5). */
export const SYSTEM_AGENTS = ["watcher", "fixer"] as const;

/** The mid-run policies named in the prompt. Only `queue` is built (decision I); the others are refused. */
export const MID_RUN_POLICIES = ["queue", "fold", "interrupt"] as const;
const BUILT_MID_RUN: readonly string[] = ["queue"];

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A recurring schedule: daily at a London time, or every N minutes (≥ 5: the cron's tick). */
export const Recurrence = z.union([
  z
    .object({ every: z.literal("day"), at: z.string().regex(HHMM), tz: z.literal("Europe/London") })
    .strict(),
  z
    .object({
      every_minutes: z
        .number()
        .int()
        .min(5)
        .max(7 * 24 * 60),
    })
    .strict(),
]);
export type Recurrence = z.infer<typeof Recurrence>;

const ModelChoice = z
  .object({ provider: z.enum(["anthropic", "gemini"]), model: z.string().min(1) })
  .strict();

export const DepartmentSpec = z
  .object({
    department: z.string().regex(/^[a-z][a-z0-9_]{1,30}$/),
    version: z.number().int().positive(),
    title: z.string().min(1).max(60),
    agents: z.array(AgentId).min(1),
    /** The event kinds this department's inbox takes (e.g. reply_received). Each kind has one owner. */
    handles: z.array(z.string().regex(/^[a-z][a-z0-9_]{1,40}$/)).default([]),
    model: ModelChoice,
    role_models: z.record(z.string().min(1), ModelChoice).default({}),
    autonomy_level: z.number().int().min(0).max(3),
    spend: z
      .object({
        daily_spend_gbp: z.number().nonnegative(),
        approval_threshold_gbp: z.number().nonnegative(),
        assumed: z.boolean(),
      })
      .strict(),
    inbox: z
      .object({
        batch_window_s: z.number().int().min(0).max(300),
        max_batch: z.number().int().min(1).max(100),
        mid_run: z.enum(MID_RUN_POLICIES),
        max_attempts: z.number().int().min(1).max(10),
      })
      .strict(),
    followup: z
      .object({
        after_unanswered_reply_days: z.number().int().min(1).max(90),
        /** At most this many open follow-ups per task (set_followup refuses more). */
        max_open_per_task: z.number().int().min(1).max(10),
        /** set_followup refuses a due date further out than this. */
        max_days_ahead: z.number().int().min(1).max(365),
      })
      .strict(),
    /**
     * Departments step 3: memory. Tokens are estimated in code (4 characters ≈ 1 token). Every run loads
     * the facts files first, so they may use at most `facts_max_tokens` of the budget; lessons from Archie's
     * reject-with-reason on decision types in `lessons_from` are this department's; at most
     * `distill_per_tick` new lessons a tick get their "why" and "principle" written by a model.
     */
    memory: z
      .object({
        max_context_tokens: z.number().int().min(500).max(100_000),
        facts_max_tokens: z.number().int().min(100).max(50_000).default(2000),
        lessons_from: z.array(z.string().regex(/^[a-z][a-z0-9_]{1,40}$/)).default([]),
        distill_per_tick: z.number().int().min(0).max(20).default(3),
      })
      .strict(),
    /**
     * Departments step 3: the prose is Archie's to edit and sign. Until he does, it's a draft: code
     * treats it as a draft (agents don't load it as instructions).
     */
    prose: z
      .discriminatedUnion("status", [
        z.object({ status: z.literal("draft") }).strict(),
        z
          .object({
            status: z.literal("signed"),
            signed_by: z.literal("archie"),
            signed_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          })
          .strict(),
      ])
      .default({ status: "draft" }),
    schedules: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/),
            reason: z.string().min(1).max(200),
            recurrence: Recurrence,
          })
          .strict(),
      )
      .default([]),
  })
  .strict();
export type DepartmentSpec = z.infer<typeof DepartmentSpec>;

export interface Department {
  spec: DepartmentSpec;
  /** sha256 of the whole spec file; recorded on every department run. */
  spec_hash: string;
  body: string;
  /** Each section's prose (empty until written). */
  sections: Record<(typeof SPEC_SECTIONS)[number], string>;
}

export class InvalidDepartmentSpecError extends Error {
  constructor(name: string, why: string) {
    super(`department spec ${name}: ${why}`);
    this.name = "InvalidDepartmentSpecError";
  }
}

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function providerOf(model: string): "anthropic" | "gemini" | null {
  if (model.startsWith("claude-")) return "anthropic";
  if (model.startsWith("gemini-")) return "gemini";
  return null;
}

/** Parses and checks one spec file. Throws InvalidDepartmentSpecError with every problem found. */
export async function parseDepartmentSpec(
  name: string,
  text: string,
  o: { models?: ModelsConfig; infra?: InfraConfig } = {},
): Promise<Department> {
  const bad = (why: string) => new InvalidDepartmentSpecError(name, why);
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw bad("no YAML front matter (--- ... ---)");
  let raw: unknown;
  try {
    raw = parseYaml(m[1] as string);
  } catch (e) {
    throw bad(`front matter isn't valid YAML: ${(e as Error).message}`);
  }
  const parsed = DepartmentSpec.safeParse(raw);
  if (!parsed.success)
    throw bad(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  const spec = parsed.data;
  const problems: string[] = [];
  if (spec.department !== name)
    problems.push(`department is "${spec.department}", folder is "${name}"`);
  for (const a of spec.agents)
    if ((SYSTEM_AGENTS as readonly string[]).includes(a))
      problems.push(`${a} is a system agent and belongs to no department`);
  if (new Set(spec.agents).size !== spec.agents.length) problems.push("an agent is listed twice");
  if (!BUILT_MID_RUN.includes(spec.inbox.mid_run))
    problems.push(
      `inbox.mid_run "${spec.inbox.mid_run}" isn't built yet (only: ${BUILT_MID_RUN.join(", ")})`,
    );
  const prices = (o.models ?? loadModelsConfig()).prices;
  for (const [where, c] of [
    ["model", spec.model] as const,
    ...Object.entries(spec.role_models).map(([r, c]) => [`role_models.${r}`, c] as const),
  ]) {
    if (!prices[c.model]) problems.push(`${where}: ${c.model} has no price in models.json`);
    if (providerOf(c.model) !== c.provider)
      problems.push(`${where}: ${c.model} isn't a ${c.provider} model`);
  }
  const global = (o.infra ?? loadInfraConfig()).caps.global_per_day_gbp;
  if (spec.spend.daily_spend_gbp > global + 1e-9)
    problems.push(
      `spend.daily_spend_gbp £${spec.spend.daily_spend_gbp} is above the global daily cap £${global}`,
    );
  if (new Set(spec.schedules.map((s) => s.id)).size !== spec.schedules.length)
    problems.push("two schedules share an id");
  if (spec.memory.facts_max_tokens >= spec.memory.max_context_tokens)
    problems.push("memory.facts_max_tokens must leave room under memory.max_context_tokens");

  // The nine sections, each exactly once, in order.
  const body = m[2] as string;
  const heads = [...body.matchAll(/^## (.+?)\s*$/gm)].map((h) => (h[1] as string).trim());
  const known = heads.filter((h) => (SPEC_SECTIONS as readonly string[]).includes(h));
  if (known.join("|") !== SPEC_SECTIONS.join("|"))
    problems.push(
      `sections must be, in order: ${SPEC_SECTIONS.join(", ")} (found: ${heads.join(", ") || "none"})`,
    );
  if (problems.length) throw bad(problems.join("; "));

  const sections = {} as Department["sections"];
  const parts = body.split(/^## (.+?)\s*$/m);
  for (let i = 1; i < parts.length; i += 2) {
    const h = (parts[i] as string).trim();
    if ((SPEC_SECTIONS as readonly string[]).includes(h))
      sections[h as (typeof SPEC_SECTIONS)[number]] = (parts[i + 1] ?? "").trim();
  }
  return { spec, spec_hash: await sha256(text), body, sections };
}

/**
 * Loads every department (from the bundle by default) and checks them together: each non-system agent
 * belongs to exactly one department.
 */
export async function loadDepartments(
  files: Record<string, string> = BUNDLED_DEPARTMENTS,
  o: { models?: ModelsConfig; infra?: InfraConfig; agentIds?: readonly string[] } = {},
): Promise<Map<string, Department>> {
  const out = new Map<string, Department>();
  for (const name of Object.keys(files).sort())
    out.set(name, await parseDepartmentSpec(name, files[name] as string, o));
  const owner = new Map<string, string>();
  for (const d of out.values())
    for (const a of d.spec.agents) {
      if (owner.has(a))
        throw new InvalidDepartmentSpecError(
          d.spec.department,
          `agent ${a} also belongs to ${owner.get(a)}`,
        );
      owner.set(a, d.spec.department);
    }
  const kinds = new Map<string, string>();
  for (const d of out.values())
    for (const k of d.spec.handles) {
      if (kinds.has(k))
        throw new InvalidDepartmentSpecError(
          d.spec.department,
          `event kind ${k} is also handled by ${kinds.get(k)}`,
        );
      kinds.set(k, d.spec.department);
    }
  const lessonTypes = new Map<string, string>();
  for (const d of out.values())
    for (const t of d.spec.memory.lessons_from) {
      if (lessonTypes.has(t))
        throw new InvalidDepartmentSpecError(
          d.spec.department,
          `lessons from ${t} decisions also go to ${lessonTypes.get(t)}`,
        );
      lessonTypes.set(t, d.spec.department);
    }
  const missing = (o.agentIds ?? AgentId.options).filter(
    (a) => !(SYSTEM_AGENTS as readonly string[]).includes(a) && !owner.has(a),
  );
  if (out.size > 0 && missing.length)
    throw new InvalidDepartmentSpecError("*", `agents in no department: ${missing.join(", ")}`);
  return out;
}

/** The department an agent works for, or null for a system agent. */
export function departmentOfAgent(depts: Map<string, Department>, agent: string): string | null {
  for (const d of depts.values())
    if ((d.spec.agents as string[]).includes(agent)) return d.spec.department;
  return null;
}

/** The department that learns from Archie's reasons on this decision type, or null. */
export function departmentForLessons(
  depts: Map<string, Department>,
  decisionType: string,
): string | null {
  for (const d of depts.values())
    if (d.spec.memory.lessons_from.includes(decisionType)) return d.spec.department;
  return null;
}

/** The department whose inbox takes this event kind, or null when none does. */
export function departmentForKind(depts: Map<string, Department>, kind: string): string | null {
  for (const d of depts.values()) if (d.spec.handles.includes(kind)) return d.spec.department;
  return null;
}
