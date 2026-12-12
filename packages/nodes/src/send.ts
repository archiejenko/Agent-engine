import type { NodeResult } from "@ae/contracts";
import { checkAllocation, isSuppressed } from "@ae/guardrails";
import { ToolBlockedError } from "@ae/infra";
import type { TouchRow } from "@ae/storage";
import { done, failed, type SendEnv } from "./types.ts";

/**
 * send@1 (the ONLY node with an external effect, PLAN.md §3). It never calls a model and never sees raw
 * fetched content. In order:
 * 0. the hard gate AGAIN at send time (PLAN-outbound.md §7): the business must hold an allocation in this
 *    campaign, approved by Archie, in a state that allows a send; and the campaign must still be inside
 *    its stage-1 test size (the burn check). An over-allocated campaign is refused and raised as ONE
 *    exception decision. Nothing is recorded for a refused business;
 * 1. suppression is checked AGAIN at send time (it may have changed since comply ran);
 * 2. a paused inbox (a breaker trip) queues nothing and sends nothing;
 * 3. the touch is recorded (once: the touch id is the key);
 * 4. the send goes through the tool registry's `send_email` as the operator: recorded before it runs and
 *    never repeated (rule 17), with every existing send check (`checkSend`, cooldown, sender identity),
 *    and dry-run under the kill switches (rule 9).
 */
export interface SendNodeInput {
  touch: Omit<
    TouchRow,
    "status" | "effect_key" | "dry_run" | "synthetic" | "sent_at" | "created_at"
  >;
  recipient: string;
  /** The approved draft and the send_email arguments it travels with. */
  send_args: {
    thread_id: string;
    attempt: number;
    entity_id: string;
    contact_source: string;
    company_type: string | null;
    company_domain: string | null;
    /** D10: the business's market and canonical id (send_email re-reads its domains from storage). */
    market?: "UK" | "US";
    business_id?: string;
    subject: string;
    body: string;
  };
}
export interface SendNodeOutput {
  touch_id: string;
  sent: boolean;
  dry_run: boolean;
}

export async function sendNode(
  input: SendNodeInput,
  env: SendEnv,
): Promise<NodeResult<SendNodeOutput>> {
  const at = env.now().toISOString();
  const t = input.touch;
  const record = async (status: TouchRow["status"], dryRun: boolean) => {
    await env.storage.touches.add({
      ...t,
      status,
      effect_key: null,
      dry_run: dryRun,
      synthetic: env.synthetic,
    });
    await env.storage.touches.setStatus(t.touch_id, status);
  };
  const prior = await env.storage.touches.get(t.touch_id);
  if (prior && prior.status === "sent")
    return done({ touch_id: t.touch_id, sent: !prior.dry_run, dry_run: prior.dry_run });

  // Outbound Phase 6: a named-person send needs its contact and, in the UK, Archie's LIA reference, here
  // too (the schema checks the contact; the LIA is checked in code). D12: a US named contact needs no LIA;
  // comply and send_email check the people finder's verification and confidence instead.
  if (t.contact_kind === "named_person" && (!t.contact_id || (t.market !== "US" && !t.lia_ref)))
    return failed(
      "named_without_lia",
      "a named-person send needs its contact and a legitimate interests assessment reference",
    );
  const gate = await checkAllocation(env.storage, {
    business_id: t.business_id,
    opportunity_id: t.opportunity_id,
    action: "send",
  });
  if (!gate.allowed) return failed("not_allocated", gate.reason);
  const over = await overAllocated(env, t.opportunity_id, gate.allocation?.version ?? t.version);
  if (over) return failed("over_allocated", over);

  const suppressedBy = await isSuppressed(
    env.storage,
    { email: input.recipient, business_id: t.business_id },
    at,
  );
  if (suppressedBy) {
    await record("suppressed", true);
    return failed("suppressed_at_send", `on the suppression list (${suppressedBy})`);
  }
  if (t.inbox_id) {
    const inbox = (await env.storage.guardrails.inboxes.list(t.market)).find(
      (i) => i.inbox_id === t.inbox_id,
    );
    if (!inbox || inbox.health === "paused")
      return failed("breaker_tripped", `inbox ${t.inbox_id} is paused or unknown: nothing queued`);
  }

  try {
    const r = await env.tools.call(
      "send_email",
      { ...input.send_args, recipients: [input.recipient] },
      {
        task: env.task,
        role: "operator",
        step_tools: ["send_email"],
        meter: { node_id: "send@1" },
        allocation: { business_id: t.business_id, opportunity_id: t.opportunity_id },
      },
    );
    const res = r.result as { sent?: boolean; blocked?: string; dry_run?: boolean };
    if (res.blocked) {
      await record("blocked", r.dry_run);
      return failed("blocked", res.blocked);
    }
    await env.storage.touches.add({
      ...t,
      status: "sent",
      effect_key: null,
      dry_run: r.dry_run,
      synthetic: env.synthetic,
    });
    await env.storage.touches.setStatus(t.touch_id, "sent", { sent_at: at });
    // Lead burn: a real send uses the allocation up (a dry run burns nothing).
    if (!r.dry_run)
      await env.storage.campaignAllocations.setState(t.opportunity_id, t.business_id, "sent", {
        reason: `sent (touch ${t.touch_id})`,
        actor: "send@1",
        at,
      });
    return done(
      { touch_id: t.touch_id, sent: !r.dry_run, dry_run: r.dry_run },
      r.dry_run ? 0 : 0.001,
    );
  } catch (e) {
    if (e instanceof ToolBlockedError && /outcome is unknown/.test(e.reason))
      return failed("outcome_unknown", e.reason);
    // The registry's courtesy rate limit refused it BEFORE anything ran: nothing is recorded, so a later
    // retry starts clean (v4 Phase 4b; the hosted runtime waits a minute and tries again).
    if (e instanceof ToolBlockedError && e.reason === "rate limit")
      return failed("rate_limited", "send_email's per-minute limit: try again shortly");
    if (e instanceof ToolBlockedError) {
      await record("blocked", true);
      return failed("blocked", e.reason);
    }
    // We can't tell whether the provider sent it: the effect is "unknown" and a person settles it.
    return failed("outcome_unknown", (e as Error).message);
  }
}

/**
 * The burn check: real sends in this campaign have reached its stage-1 test size. Returns why, after
 * opening ONE exception decision for the campaign (record-only; the send is already refused).
 */
async function overAllocated(
  env: SendEnv,
  opportunityId: string,
  version: number,
): Promise<string | null> {
  const row = await env.storage.portfolio.opportunities.get(opportunityId, version);
  const cfg = row?.config as { kind?: string; campaign?: { stage_gate?: { sends?: number } } };
  const cap = cfg?.kind === "outbound_campaign" ? cfg.campaign?.stage_gate?.sends : undefined;
  if (!cap) return null;
  const sent = (await env.storage.campaignAllocations.forOpportunity(opportunityId)).filter((a) =>
    ["sent", "cooling", "exhausted"].includes(a.state),
  ).length;
  if (sent < cap) return null;
  const ref = `campaign:${opportunityId}`;
  if (!(await env.storage.decisions.openFor("outbound_overallocation", ref)))
    await env.storage.decisions.open({
      type: "outbound_overallocation",
      source_ref: ref,
      summary: `Campaign ${opportunityId} has used its ${cap}-send stage test. Further sends are refused until a new stage is approved with its results.`,
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [{ key: "noted", label: "Noted", effect: "Nothing changes: sends stay refused." }],
      recommended: "noted",
      safe_default: "noted",
      deadline: new Date(env.now().getTime() + 72 * 3_600_000).toISOString(),
      context: { opportunity_id: opportunityId, cap, sent },
      synthetic: env.synthetic,
    });
  return `campaign ${opportunityId} has used its ${cap}-send stage test`;
}
