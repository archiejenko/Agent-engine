import type { InfraConfig } from "@ae/config";
import type { Storage } from "@ae/storage";
import { K } from "../controls.ts";
import { ticketForTask } from "../tickets.ts";
import { ToolRegistry } from "../tools.ts";

/**
 * Departments step 2 go-live prerequisite (Archie, 2026-12-16): "PR #8 (department policy) is deployed
 * and a dry run shows policy verdicts in the run log."
 *
 * Before outbound-go-live.md D4 nothing calls a tool while the global switch is ON (map cells need it
 * OFF), so this probe makes the one dry run the check needs. It runs a single harmless tool, typed
 * `publish_external`, through the real ToolRegistry under the outbound department's policy:
 * - only while the global kill switch is ON, so the call is a dry run by construction (rule 9);
 * - the tool does nothing (no network, no keys, no spend) and its task is synthetic, created already
 *   `cancelled` and never queued, so no runner picks it up; it hangs off the month's testing ticket;
 * - the call record, with its verdict, is written to `run_log`; then, only if the run log read back
 *   holds a verdict, it sets `policy:dry_run_verdict_seen`, which is what unlocks Go live.
 */
export const PROBE_TOOL = "policy_probe";
export const PROBE_PLAYBOOK = "sme_outreach";

export interface ProbeResult {
  ok: boolean;
  reason?: string;
  task_id?: string;
  verdict?: string;
  rule?: string;
  dry_run?: boolean;
}

export async function runPolicyProbe(
  storage: Storage,
  cfg: InfraConfig,
  now: () => Date = () => new Date(),
): Promise<ProbeResult> {
  const global = (await storage.controls.get<boolean>(K.global)) ?? cfg.kill_switch_default_on;
  if (!global)
    return { ok: false, reason: "the global switch is OFF; the probe only runs as a dry run" };
  const at = now().toISOString();
  const task_id = crypto.randomUUID();
  // ticket-routing.json files `probe:` work under the month's testing ticket.
  const ticket = await ticketForTask(
    { storage, now },
    { source_ref: "probe:policy", synthetic: true, actor: "policy probe" },
  );
  const task = await storage.tasks.insertIdempotent({
    task_id,
    idempotency_key: `policy_probe:${at}:${task_id}`,
    playbook: PROBE_PLAYBOOK,
    playbook_version: 1,
    revenue_path: "sme_outreach",
    source_ref: "probe:policy",
    lane: "open",
    autonomy: "L0",
    status: "cancelled",
    budget_gbp: 0,
    revenue_gbp: 0,
    cost_gbp: 0,
    priority: "internal",
    state: { probe: "departments step 2 go-live check" },
    synthetic: true,
    ticket_id: ticket.ticket_id,
  } as never);
  const reg = new ToolRegistry(storage, cfg, () => now().getTime());
  reg.register(
    {
      name: PROBE_TOOL,
      description: "Go-live check: a do-nothing call that shows the policy verdict in the run log",
      allowed_lanes: ["open"],
      external: true,
      serves_customer: false,
      allowed_roles: ["operator"],
      rate_limit_per_min: 10,
      cost_gbp_per_call: 0,
      action: "publish_external",
    },
    async () => ({ result: { probe: true } }),
  );
  const t0 = now().getTime();
  const r = await reg.call(PROBE_TOOL, {}, { task, role: "operator", step_tools: [PROBE_TOOL] });
  const calls = reg.drainCalls();
  await storage.runLog.append({
    task_id,
    step_id: "policy_probe",
    role: "operator",
    model: null,
    tool_calls: calls as never,
    output: { dry_run: r.dry_run === true },
    check_result: null,
    tokens: { input: 0, output: 0 },
    cost_gbp: 0,
    duration_ms: Math.max(0, now().getTime() - t0),
    timestamp: now().toISOString(),
  });
  // Read back: the marker is set only when the run log itself shows the verdict.
  const logged = (await storage.runLog.forTask(task_id)).at(-1)?.tool_calls.at(-1)?.policy;
  if (!logged?.verdict)
    return { ok: false, task_id, reason: "the run log holds no policy verdict" };
  await storage.controls.set(
    K.policyVerdictSeen,
    { at: now().toISOString(), verdict: logged.verdict, task_id },
    "policy probe (dry run)",
  );
  const p = calls.at(-1)?.policy;
  return {
    ok: true,
    task_id,
    verdict: p?.verdict,
    rule: p?.rule,
    dry_run: r.dry_run === true,
  };
}
