import { loadMissionStepsConfig, loadMissionsConfig, type MissionStepsConfig } from "@ae/config";
import { AgentAction, type AgentReason, type MissionStep, SECRET_VALUE } from "@ae/contracts";
import type { Storage } from "@ae/storage";

/**
 * The live feed writer (missions plan §2.5). Graph nodes listed in mission-steps.json write a `start`
 * row when they begin and an `end` (or `fail`) row when they finish, with 2–3 short structured reasons
 * built in code from what the node produced. Never raw model text, never fetched page text.
 *
 * Writing the feed must never break the work: a row that breaks the rules is refused and reported to
 * the caller (who logs it), and the node carries on.
 */

export interface ActionContext {
  graphId: string;
  nodeId: string;
  iteration: number;
  runId: string;
  taskId: string | null;
  entityId: string | null;
  /** The Companies House name (statutory data, not fetched content). */
  companyName: string | null;
  mission: { id: string; kind: "opportunity" | "experiment" } | null;
  synthetic: boolean;
  dryRun: boolean;
}

export interface NodeMapping {
  step: MissionStep;
  agent: string;
  action: string;
}

/** The mission step a graph node belongs to, or null (not on a mission's track). */
export function nodeMapping(
  graphId: string,
  nodeId: string,
  cfg: MissionStepsConfig = loadMissionStepsConfig(),
): NodeMapping | null {
  return cfg.nodes[graphId]?.[nodeId] ?? null;
}

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/** The action line: the node's template with the company's registered name. */
export function actionLine(template: string, companyName: string | null): string {
  const name = companyName?.trim() ? clip(companyName.trim(), 60) : "a company";
  return clip(template.replaceAll("{company}", name), 160);
}

const gbp = (n: number) =>
  n === 0 ? "£0" : n < 0.01 ? "under 1p" : `£${n.toFixed(n < 1 ? 3 : 2)}`;

/**
 * Reasons for a finished step, from structured facts about it (what it produced, what it cost, how a
 * check went). Built to fit the cap, 2–3 of them.
 */
export function endReasons(
  o: {
    wrote: string[];
    costGbp: number;
    dryRun: boolean;
    model?: string | null;
    tools?: string[];
    check?: { passed: boolean; failed?: number } | null;
    outcome?: "suppressed" | "cooldown" | "clear" | null;
  },
  maxChars: number = loadMissionsConfig().reason_max_chars,
): AgentReason[] {
  const out: AgentReason[] = [];
  if (o.check)
    out.push(
      o.check.passed
        ? { code: "check_passed", text: "Every claim matched a verified fact" }
        : {
            code: "check_failed",
            text: `${o.check.failed ?? 1} claim(s) didn't match a verified fact`,
          },
    );
  if (o.outcome === "suppressed")
    out.push({ code: "suppressed", text: "On the suppression list: not contacted" });
  if (o.outcome === "cooldown")
    out.push({ code: "cooldown", text: "Contacted in the last 90 days: not contacted again" });
  if (o.outcome === "clear")
    out.push({ code: "clear", text: "Not suppressed or recently contacted" });
  out.push({
    code: "wrote",
    text: o.wrote.length
      ? `Produced ${o.wrote.map((w) => w.replace(/_/g, " ")).join(", ")}`
      : "Finished without new output",
  });
  if (out.length < 3)
    out.push({ code: "cost", text: `Cost ${gbp(o.costGbp)}${o.dryRun ? " (dry run)" : ""}` });
  if (out.length < 3 && o.model) out.push({ code: "model", text: `Model: ${o.model}` });
  if (out.length < 3 && o.tools?.length)
    out.push({ code: "tools", text: `Used ${o.tools.join(", ")}` });
  return out.slice(0, 3).map((r) => ({ ...r, text: clip(r.text, maxChars) }));
}

/** A one-reason failure, from the error message with anything key-shaped hidden. */
export function failReasons(
  error: string,
  maxChars: number = loadMissionsConfig().reason_max_chars,
): AgentReason[] {
  const safe = error.replace(new RegExp(SECRET_VALUE.source, "g"), "[hidden]");
  return [{ code: "error", text: clip(safe || "The step failed", maxChars) }];
}

/**
 * Checks a row against the feed's rules. Returns the reason it's refused, or null. Rules: the contract
 * (2–3 reasons at end, none at start), known reason codes, every text within reason_max_chars, nothing
 * key-shaped anywhere.
 */
export function refuseAction(
  a: AgentAction,
  cfg: MissionStepsConfig = loadMissionStepsConfig(),
  maxChars: number = loadMissionsConfig().reason_max_chars,
): string | null {
  const parsed = AgentAction.safeParse(a);
  if (!parsed.success) return parsed.error.issues[0]?.message ?? "invalid action";
  for (const r of a.reasons) {
    if (!(r.code in cfg.reason_codes)) return `unknown reason code ${r.code}`;
    if (r.text.length > maxChars) return `reason longer than ${maxChars} characters`;
  }
  if ([a.action, ...a.reasons.map((r) => r.text)].some((t) => SECRET_VALUE.test(t)))
    return "key-shaped text";
  return null;
}

/** Builds and writes one row. Returns null when written or not applicable, else why it was refused. */
export async function recordAgentAction(
  storage: Storage,
  ctx: ActionContext,
  phase: "start" | "end" | "fail",
  o: { at: string; costGbp?: number; reasons?: AgentReason[]; quoteRef?: string | null },
): Promise<string | null> {
  const map = nodeMapping(ctx.graphId, ctx.nodeId);
  if (!map) return null;
  const row: AgentAction = {
    action_id: `${ctx.runId}:${ctx.nodeId}#${ctx.iteration}:${phase}`,
    at: o.at,
    run_id: ctx.runId,
    graph_id: ctx.graphId,
    node_id: ctx.nodeId,
    task_id: ctx.taskId,
    mission_id: ctx.mission?.id ?? null,
    mission_kind: ctx.mission?.kind ?? null,
    entity_id: ctx.entityId,
    step: map.step,
    agent: map.agent,
    phase,
    action: actionLine(map.action, ctx.companyName),
    reasons: phase === "start" ? [] : (o.reasons ?? []),
    quote_ref: o.quoteRef ?? null,
    cost_gbp: Math.max(0, o.costGbp ?? 0),
    synthetic: ctx.synthetic,
    dry_run: ctx.dryRun,
  };
  const refused = refuseAction(row);
  if (refused) return refused;
  await storage.agentActions.append(row);
  return null;
}

/**
 * Who and what a node run is about: its company (from the task's source_ref) and its mission (the
 * graph spec's opportunity, else the running experiment for its hypothesis). Reads only.
 */
export async function actionContextFor(
  storage: Storage,
  o: {
    graphId: string;
    version: number;
    specGraphId: string;
    runId: string;
    nodeId: string;
    iteration: number;
    task: { task_id: string; source_ref: string; synthetic: boolean } | null;
    dryRun: boolean;
  },
): Promise<ActionContext> {
  const spec = await storage.graphSpecs.get(o.graphId, o.version);
  let mission: ActionContext["mission"] = null;
  if (spec?.opportunity_id) mission = { id: spec.opportunity_id, kind: "opportunity" };
  else if (spec?.hypothesis_id) {
    const exp = (await storage.experiments.running()).find(
      (e) => e.hypothesis_id === spec.hypothesis_id,
    );
    if (exp) mission = { id: exp.id, kind: "experiment" };
  }
  const ref = o.task?.source_ref ?? "";
  const candidate = ref ? (ref.split(":").pop() ?? null) : null;
  const entity = candidate && /^[A-Z0-9]{8}$/.test(candidate) ? candidate : null;
  const name = entity ? ((await storage.entities.get(entity))?.name ?? null) : null;
  return {
    graphId: o.specGraphId,
    nodeId: o.nodeId,
    iteration: o.iteration,
    runId: o.runId,
    taskId: o.task?.task_id ?? null,
    entityId: entity,
    companyName: name,
    mission,
    synthetic: !!(o.task?.synthetic || spec?.synthetic),
    dryRun: o.dryRun,
  };
}
