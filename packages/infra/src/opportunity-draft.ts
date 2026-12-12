import type { InfraConfig } from "@ae/config";
import type { DecisionOption, Storage, StoredTask } from "@ae/storage";
import {
  applyOfferReply,
  isOfferReplyTask,
  LINK_PLACEHOLDER,
  linkPreviewText,
  type OfferReplyState,
} from "./offer-reply.ts";
import { composeEmail } from "./outreach.ts";

/**
 * v4 Phase 4b: the opportunity draft card. A compiled opportunity graph waiting at its approval node
 * shows on Needs you as ONE `opportunity_draft` decision (per task) with exactly what would be sent:
 * recipient, subject, the body with the sender's footer, the compliance pack that passed it, the fact
 * check, and which signed opportunity it belongs to.
 *
 * Archie's answer goes through the one recorded-approval path (`decide`), then reaches the waiting run
 * as an event. The safe default is "reject": nothing is sent, and a defaulted card is recorded as
 * "defaulted", never as Archie's rejection (rule 19).
 */
export const DRAFT_CARD_TYPE = "opportunity_draft";

export interface OpportunityReview {
  draft: { subject: string; body: string } | null;
  comply_report: { allow: boolean; pack: string; blocked_by: string[] } | null;
  verify_report: unknown;
  company_brief: { company_name?: string; facts?: { statement: string }[] } | null;
  recipient: { email: string; recipient_type: string } | null;
  touch: {
    touch_id: string;
    opportunity_id: string;
    version: number;
    business_id: string;
    price_arm: string | null;
    holdout: boolean;
  } | null;
}

export const isOpportunityDraftTask = (t: StoredTask) =>
  !!(t.state as { opportunity_review?: unknown }).opportunity_review;

export const DRAFT_OPTIONS: DecisionOption[] = [
  {
    key: "approve",
    label: "Approve",
    effect: "sends this email (as a dry run while the kill switch is on)",
  },
  { key: "reject", label: "Reject", effect: "nothing is sent" },
];

/** What the card shows. Holdout membership is never shown (rule 22). */
export function draftCardContext(t: StoredTask, cfg: InfraConfig) {
  const st = t.state as {
    opportunity_review: OpportunityReview;
    awaiting?: unknown;
    opportunity_touch?: { config_hash: string; entity_id: string };
  };
  const r = st.opportunity_review;
  const s = cfg.sender;
  // An interested-reply card: the link doesn't exist until Archie approves, so the card shows its price.
  const offer = (t.state as { offer_reply?: OfferReplyState }).offer_reply ?? null;
  const shownBody = (b: string) =>
    offer ? b.split(LINK_PLACEHOLDER).join(linkPreviewText(offer)) : b;
  return {
    kind: offer ? "interested_reply" : "first_email",
    task_id: t.task_id,
    entity_id: st.opportunity_touch?.entity_id ?? null,
    playbook: t.playbook,
    awaiting: st.awaiting ?? null,
    opportunity: r.touch
      ? {
          opportunity_id: r.touch.opportunity_id,
          version: r.touch.version,
          config_hash: st.opportunity_touch?.config_hash ?? null,
          price_arm: r.touch.price_arm,
        }
      : null,
    email: r.draft
      ? {
          from: `${s.name} <${s.from_email}>`,
          to: r.recipient?.email ?? null,
          subject: r.draft.subject,
          // Exactly what send_email sends: the draft plus the sender's footer (opt-out, disclosures).
          body: composeEmail(shownBody(r.draft.body), cfg),
        }
      : null,
    comply: r.comply_report ? { allow: r.comply_report.allow, pack: r.comply_report.pack } : null,
    fact_check: r.verify_report ? "passed" : null,
    facts: (r.company_brief?.facts ?? []).map((f) => f.statement),
    ...(offer
      ? {
          reply_to: { from: offer.reply.from, subject: offer.reply.subject },
          checkout: {
            price_arm: offer.price_arm,
            setup_gbp: offer.setup_gbp,
            monthly_gbp: offer.monthly_gbp,
            made: "when you approve",
          },
        }
      : {}),
    cost_gbp: t.cost_gbp,
  };
}

/** The draft card's answer: the same pending-decision path as other drafts, plus "defaulted". */
export async function applyDraftCard(
  storage: Storage,
  taskId: string,
  option: string,
  o: {
    defaulted: boolean;
    edited: string | null;
    decideTask?: (
      taskId: string,
      d: "approve" | "edit" | "reject",
      text: string | null,
      o?: { defaulted?: boolean },
    ) => Promise<unknown>;
  },
): Promise<void> {
  const t0 = await storage.tasks.get(taskId);
  if (t0 && isOfferReplyTask(t0)) {
    // An interested reply: no run waits for it, so the answer is applied here, on either runtime.
    const d = o.defaulted
      ? "reject"
      : option === "reject"
        ? "reject"
        : o.edited
          ? "edit"
          : "approve";
    await applyOfferReply(storage, taskId, d, o.defaulted ? null : o.edited, {
      defaulted: o.defaulted,
    });
    return;
  }
  const choice = o.defaulted
    ? "reject"
    : option === "reject"
      ? "reject"
      : o.edited
        ? "edit"
        : "approve";
  const edited = o.defaulted ? null : o.edited;
  if (o.decideTask) {
    await o.decideTask(taskId, choice, edited, { defaulted: o.defaulted });
    return;
  }
  // On Workers the API can't reach the run: the runner applies it on its next tick.
  const t = await storage.tasks.get(taskId);
  if (t?.status === "awaiting_approval")
    await storage.tasks.update(taskId, {
      state: {
        ...t.state,
        pending_decision: {
          decision: choice,
          edited_text: edited,
          defaulted: o.defaulted,
          at: new Date().toISOString(),
        },
      },
    });
}
