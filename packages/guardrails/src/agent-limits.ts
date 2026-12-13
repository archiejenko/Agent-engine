/**
 * Core build Phase 5 (Archie, 2026-12-13): what the watcher and the fixer may NEVER do.
 *
 * In plain English: the watcher spots problems and the fixer applies a small set of safe, pre-written
 * fixes (pausing things, mostly). Neither of them may ever:
 * - start or resume sending, or resume the task queue;
 * - create or launch a campaign;
 * - raise any budget, cap, spend tier, pool or autonomy level;
 * - approve or decide any ticket or decision;
 * - change a guardrail or any kill switch.
 *
 * This is enforced in code at the action layer: every function that does one of these things calls
 * `assertAgentMay(actor, action)` first, and it throws for the watcher or the fixer before anything
 * changes. A static test checks those functions keep calling it, and that every action below is
 * guarded somewhere. Agents can't change this file (rule 14, CODEOWNERS).
 */

/** Every action class on the deny-list. Adding a new kind of action means adding it here and guarding it. */
export const DENIED_ACTIONS = [
  "send_start",
  "send_resume",
  "queue_resume",
  "campaign_create",
  "campaign_launch",
  "budget_raise",
  "cap_raise",
  "spend_tier_raise",
  "pool_topup",
  "autonomy_raise",
  "decide",
  "ticket_approve",
  "guardrail_change",
  "kill_switch_change",
] as const;
export type DeniedAction = (typeof DENIED_ACTIONS)[number];

/** The agents the deny-list binds (from packages/config/src/agents.json). */
export const LIMITED_AGENTS = ["watcher", "fixer"] as const;

/** Playbook names the watcher and fixer run under (the tool registry refuses deny-listed tools for these). */
export const LIMITED_PLAYBOOKS = ["_watcher", "_fixer"] as const;

/**
 * Tools that perform a deny-listed action. The tool registry refuses them for the watcher's and the
 * fixer's playbooks, whatever their arguments.
 */
export const DENIED_TOOLS: Readonly<Record<string, DeniedAction>> = {
  send_email: "send_start",
  send_letter: "send_start",
  post_reply: "send_start",
  claim_publish: "send_start",
  charge: "budget_raise",
};

export class AgentLimitError extends Error {
  constructor(
    readonly actor: string,
    readonly action: DeniedAction,
  ) {
    super(`${actor} may not ${action.replace(/_/g, " ")} (agent deny-list, Phase 5)`);
    this.name = "AgentLimitError";
  }
}

/**
 * Whether an actor string names the watcher or the fixer. Actors look like "watcher", "fixer",
 * "agent:watcher" or "watcher:<run>"; Archie's are "archie", an email, or "archie (telegram)".
 */
export function isLimitedAgent(actor: string | null | undefined): boolean {
  const a = (actor ?? "").trim().toLowerCase();
  return LIMITED_AGENTS.some(
    (n) => a === n || a === `agent:${n}` || a.startsWith(`${n}:`) || a === `_${n}`,
  );
}

/** Throws AgentLimitError when the watcher or the fixer tries a deny-listed action. Does nothing else. */
export function assertAgentMay(actor: string | null | undefined, action: DeniedAction): void {
  if (isLimitedAgent(actor)) throw new AgentLimitError(String(actor), action);
}

/** Whether a playbook belongs to the watcher or the fixer. */
export const isLimitedPlaybook = (playbook: string) =>
  (LIMITED_PLAYBOOKS as readonly string[]).includes(playbook);

/** For the tool registry: the deny-listed action a playbook's tool call would be, if any. */
export function deniedToolAction(playbook: string, tool: string): DeniedAction | null {
  if (!(LIMITED_PLAYBOOKS as readonly string[]).includes(playbook)) return null;
  return DENIED_TOOLS[tool] ?? null;
}
