import type { NodeResult } from "@ae/contracts";
import { isSuppressed } from "@ae/guardrails";
import { ToolBlockedError } from "@ae/infra";
import type { TouchRow } from "@ae/storage";
import { done, failed, type SendEnv } from "./types.ts";

/**
 * send@1 (the ONLY node with an external effect, PLAN.md §3). It never calls a model and never sees raw
 * fetched content. In order:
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
