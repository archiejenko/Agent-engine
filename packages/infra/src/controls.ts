import type { InfraConfig } from "@ae/config";
import type { Autonomy } from "@ae/contracts";
import { assertAgentMay } from "@ae/guardrails";
import type { Storage } from "@ae/storage";
import { dailyCapProblems } from "@ae/verification";

/**
 * Kill switches, spend caps, queue pause and autonomy, stored in the controls table.
 * Kill switch ON = no external action may happen: external tools run in dry-run (recorded, not done).
 * The global switch defaults to ON until Archie turns it off (config: kill_switch_default_on).
 */
export const K = {
  global: "kill:global",
  playbook: (p: string) => `kill:playbook:${p}`,
  /**
   * A SAFETY pause of the task queue: Archie (dashboard, Telegram), the fixer, a low-runway card. It
   * stops paid work AND counts as a sending pause (Smartlead campaigns are paused, no launch starts).
   * Only `setQueuePaused` (and the fixer's pause-only storage) write it; a spend cap never does.
   */
  queuePaused: "queue:paused",
  /**
   * Departments step 2 go-live prerequisite (Archie, 2026-12-16): set by the policy probe
   * (departments/probe.ts) once its dry-run call's verdict is in the run log. Only the step 2 code writes
   * it, so its presence proves PR #8 is deployed and verdicts reach the run log. The dashboard refuses to
   * switch the global kill switch off until it exists.
   */
  policyVerdictSeen: "policy:dry_run_verdict_seen",
  /**
   * Review M1 (2026-12-14): a MONEY pause of the task queue, written only when a spend cap refuses a
   * call. Its own key, so a cap refusal can never overwrite or hide a safety pause. It stops paid work
   * (`queuePaused()` reads both keys) but is not a sending pause.
   */
  budgetPaused: "queue:budget_paused",
  autonomy: (p: string) => `autonomy:${p}`,
  spendTier: (p: string) => `spend_tier:${p}`,
  /** A temporary tier's expiry: { reverts_to, until_phase, by_date } (Archie, 2026-12-07). */
  spendTierExpiry: (p: string) => `spend_tier_expiry:${p}`,
  /** Set when a build phase's end is recorded (e.g. outbound_8). */
  phaseEnded: (phase: string) => `phase_ended:${phase}`,
  /**
   * The first-load lock (go-live, Archie 2026-12-12): written by `pnpm prod:first-load load` when it
   * starts, cleared once the load is verified. The same key as FIRST_LOAD_LOCK in
   * @ae/storage/first-load (a test pins them equal; that module can't be imported in the Worker).
   */
  firstLoadLock: "first_load:in_progress",
  /**
   * Core build Phase 3 (Archie's decision T2): Telegram on/off. Off until Archie has finished setup. Not
   * tied to the kill switch: /pause must not silence the alerts that matter most when things stop.
   */
  telegram: "telegram:enabled",
};

/**
 * Is a Companies House first load in progress? While it is, mapping refuses to run, whatever the
 * switches say, so nothing writes into the companies database as it fills. Returns the refusal text.
 */
export async function firstLoadInProgress(storage: Storage): Promise<string | null> {
  const lock = await storage.controls.get<{ load_id?: string; started_at?: string }>(
    K.firstLoadLock,
  );
  if (lock == null) return null;
  return `a Companies House first load is in progress (load ${lock.load_id ?? "?"}, started ${lock.started_at ?? "?"}): no mapping until it is verified`;
}

/** Has this phase's end been recorded? */
export async function phaseEnded(storage: Storage, phase: string): Promise<boolean> {
  return (await storage.controls.get<{ at: string }>(K.phaseEnded(phase))) != null;
}

/** Record a phase's end. Temporary spend tiers tied to it revert on their next read. */
export async function endPhase(storage: Storage, phase: string, by: string, at: string) {
  await storage.controls.set(K.phaseEnded(phase), { at }, by);
  await storage.alerts.raise("phase_ended", `${phase} ended (recorded by ${by})`, { by, phase });
}

export async function externalActionsAllowed(
  storage: Storage,
  cfg: InfraConfig,
  playbook: string,
): Promise<boolean> {
  const global = (await storage.controls.get<boolean>(K.global)) ?? cfg.kill_switch_default_on;
  const pb = (await storage.controls.get<boolean>(K.playbook(playbook))) ?? false;
  return !global && !pb;
}

export async function setKillSwitch(
  storage: Storage,
  scope: "global" | { playbook: string },
  on: boolean,
  by: string,
) {
  // Phase 5 deny-list: the watcher and fixer never touch a kill switch (either way).
  assertAgentMay(by, "kill_switch_change");
  const key = scope === "global" ? K.global : K.playbook(scope.playbook);
  await storage.controls.set(key, on, by);
  await storage.alerts.raise(
    "kill_switch",
    scope === "global"
      ? `Sending ${on ? "stopped for everything (dry run)" : "turned LIVE"} by ${by}`
      : `${scope.playbook}: own switch ${on ? "stopped" : "turned on"} by ${by}`,
    { by },
  );
}

/**
 * Pauses or resumes the task queue. Pausing is always allowed (it stops work); resuming is on the
 * Phase 5 deny-list, so the watcher and fixer can never resume it. The one writer for routes and
 * Telegram's /resume.
 */
export async function setQueuePaused(storage: Storage, paused: boolean, by: string) {
  if (!paused) assertAgentMay(by, "queue_resume");
  await storage.controls.set(K.queuePaused, paused, by);
  // Archie's resume clears a spend-cap pause too (one "resume" button, as before review M1).
  if (!paused && (await storage.controls.get<boolean>(K.budgetPaused)))
    await storage.controls.set(K.budgetPaused, false, by);
}

/**
 * Review M1: the ONLY writer for a spend-cap pause. Never touches `queue:paused`, so a safety pause
 * already in force keeps its value and its author.
 */
export async function pauseQueueForBudget(storage: Storage, by: "budget" | "spend_cap") {
  await storage.controls.set(K.budgetPaused, true, by);
}

/** Is paid work paused, for any reason (a safety pause or a spend cap)? */
export async function queuePaused(storage: Storage): Promise<boolean> {
  return (
    (await storage.controls.get<boolean>(K.queuePaused)) === true ||
    (await storage.controls.get<boolean>(K.budgetPaused)) === true
  );
}

/** Is the queue under a SAFETY pause (anything but a spend cap)? A sending pause (review M1). */
export async function queueSafetyPaused(storage: Storage): Promise<boolean> {
  return (await storage.controls.get<boolean>(K.queuePaused)) === true;
}

export async function playbookAutonomy(
  storage: Storage,
  playbook: string,
  fallback: Autonomy,
): Promise<Autonomy> {
  return (await storage.controls.get<Autonomy>(K.autonomy(playbook))) ?? fallback;
}

export class SpendCapError extends Error {}

/**
 * Spend caps (guardrail 6): per task (its budget), per playbook per day, global per day.
 * Hitting a cap pauses the queue and raises an alert.
 */
export async function checkSpend(
  storage: Storage,
  cfg: InfraConfig,
  task: { task_id: string; playbook: string; budget_gbp: number; cost_gbp: number },
  extraGbp: number,
  now = new Date(),
  o: { recorded?: boolean } = {},
): Promise<void> {
  // `recorded`: the cost is already in cost_events (written at call time), so the daily sums include
  // it and only the task budget still needs `extraGbp` added.
  const problems: string[] = [];
  if (task.cost_gbp + extraGbp > task.budget_gbp + 1e-9)
    problems.push(`task budget £${task.budget_gbp.toFixed(2)}`);
  problems.push(
    ...(await dailyCapProblems(storage, cfg.caps, task.playbook, {
      now,
      extraGbp: o.recorded ? 0 : extraGbp,
    })),
  );
  if (problems.length) {
    if (!problems[0]?.startsWith("task budget")) await pauseQueueForBudget(storage, "spend_cap");
    await storage.alerts.raise("spend_cap", `Spend cap hit: ${problems.join(", ")}`, {
      task_id: task.task_id,
      playbook: task.playbook,
    });
    throw new SpendCapError(problems.join(", "));
  }
}

/**
 * Why the global switch must not go OFF yet (null = it may). Departments step 2 prerequisite: a dry run
 * must have recorded a policy verdict in the run log first (outbound-go-live.md D4).
 */
export async function goLiveRefusal(storage: Storage): Promise<string | null> {
  const seen = await storage.controls.get<{ at: string }>(K.policyVerdictSeen);
  return seen
    ? null
    : "PR #8 (department policy) must be deployed and a dry run must show policy verdicts in the run log before sending can go live (outbound-go-live.md D4)";
}
