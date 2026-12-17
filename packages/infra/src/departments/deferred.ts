import { type DecisionsConfig, loadDecisionsConfig } from "@ae/config";
import type { DecisionRow, Storage } from "@ae/storage";
import { deferredCallRef, type ToolDeferredError } from "../tools.ts";

const SENDS = new Set(["send_reply_in_campaign", "send_campaign_email", "publish_external"]);

/**
 * Departments step 2: turns a deferred tool call into ONE decision for Archie (the one decisions queue,
 * rule 18). A send becomes `tool_send` (Telegram may approve it only inside a campaign that has already
 * sent, as for draft cards: T1); anything else becomes `tool_call` (Telegram may approve it as a small
 * spend). The safe default is "reject": it spends and sends nothing (rule 19). Approving records an owner
 * approval bound to this task, tool and exact arguments; the next run's call finds it and goes ahead once.
 * Opening twice for the same call returns the decision already open.
 */
export async function openDeferredDecision(
  d: { storage: Storage; now?: () => Date; dcfg?: DecisionsConfig },
  e: ToolDeferredError,
  call: { args: unknown; opportunity_id?: string | null; synthetic?: boolean },
): Promise<DecisionRow> {
  const r = e.decision_request;
  const send = SENDS.has(r.action);
  const type = send ? "tool_send" : "tool_call";
  const now = d.now?.() ?? new Date();
  const hours = (d.dcfg ?? loadDecisionsConfig()).deadline_hours[type] ?? 72;
  return d.storage.decisions.open({
    type,
    source_ref: await deferredCallRef(r.task_id, r.tool, call.args),
    summary:
      `${r.department ?? "No department"} (level ${r.department_level}) wants to ${send ? "send" : "run"} ${r.tool}: ${r.rule}`.slice(
        0,
        300,
      ),
    money_at_stake_gbp: r.amount_gbp,
    money_kind: r.amount_gbp > 0 ? "estimated" : "none",
    options: [
      {
        key: "approve",
        label: send ? "Send it" : "Run it",
        effect: send ? "This one send goes out, once." : "This one call runs, once.",
      },
      { key: "reject", label: "Don't", effect: "Nothing is sent or spent." },
    ],
    recommended: "reject",
    safe_default: "reject",
    deadline: new Date(now.getTime() + hours * 3_600_000).toISOString(),
    context: { ...r, ...(call.opportunity_id ? { opportunity_id: call.opportunity_id } : {}) },
    synthetic: call.synthetic ?? false,
  });
}
