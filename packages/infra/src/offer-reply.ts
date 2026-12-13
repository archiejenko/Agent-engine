import {
  type InfraConfig,
  loadInfraConfig,
  loadOfferCopyConfig,
  loadProductsConfig,
  type OfferCopyConfig,
} from "@ae/config";
import { createOfferLink, offerLinkPreview } from "@ae/opportunity";
import type { DecisionOption, Storage, StoredTask } from "@ae/storage";
import { storageMailbox } from "./mailbox.ts";
import { composeEmail } from "./outreach.ts";
import { insertTaskWithTicket } from "./tickets.ts";

/**
 * An interested reply gets a reply with a checkout link (Archie, 2026-12-04, for Phase 5):
 * - when reply handling classifies a reply to an opportunity's email as interested (`positive`), a reply
 *   is drafted from Archie's wording (`offer-copy.json` → `replies`) for that email's price arm;
 * - it waits on the same "Email draft" card (`opportunity_draft`: approve / edit / reject);
 * - the checkout link is made ONLY when Archie approves (or approves an edit); rejecting, or a card that
 *   defaults, makes nothing and is recorded as such (rule 19);
 * - the approved reply, with its link, goes to the mailbox's Drafts for Archie to send. Nothing is sent
 *   by the engine (the post_reply playbook is L0: drafts only).
 * Making links by hand on the CRM company page stays available.
 */
export const LINK_PLACEHOLDER = "{checkout_link}";

export interface InterestedReply {
  /** The inbound message (mailbox id, or the provider's event id). */
  message_id: string;
  from: string;
  subject: string;
  received_at: string;
  touch_id: string;
  synthetic: boolean;
}

export interface OfferReplyState {
  touch_id: string;
  reply: { message_id: string; from: string; subject: string; received_at: string };
  price_arm: string | null;
  setup_gbp: number;
  monthly_gbp: number;
  /** Set once the card is answered. */
  result?:
    | { made: true; url: string; mail_draft_id: string; at: string }
    | { made: false; why: string; at: string };
}

export const isOfferReplyTask = (t: StoredTask) =>
  !!(t.state as { offer_reply?: unknown }).offer_reply;

export const OFFER_REPLY_OPTIONS: DecisionOption[] = [
  {
    key: "approve",
    label: "Approve",
    effect:
      "makes the checkout link and puts this reply, with the link, in the Inbox drafts for you to send",
  },
  { key: "reject", label: "Reject", effect: "no link is made and nothing is drafted" },
];

const reSubject = (s: string) => (/^re:/i.test(s.trim()) ? s.trim() : `Re: ${s.trim()}`);

/** What the card shows in place of the link, before it exists. */
export const linkPreviewText = (r: Pick<OfferReplyState, "setup_gbp" | "monthly_gbp">) =>
  `[checkout link: £${r.setup_gbp.toFixed(2)} setup, then £${r.monthly_gbp.toFixed(2)} a month; made when you approve]`;

/**
 * Drafts the reply for an interested answer and puts it on the Email draft card. Idempotent per inbound
 * message. Refused (with why, nothing made) when the touch can't take a checkout link yet (prices unset,
 * another route) or when there's no wording for its offer: the caller then falls back to the ordinary
 * reply draft.
 */
export async function draftOfferReply(
  storage: Storage,
  r: InterestedReply,
  o: { copy?: OfferCopyConfig; playbookVersion?: number } = {},
): Promise<{ task: StoredTask; created: boolean } | { refused: string }> {
  const p = await offerLinkPreview(storage, r.touch_id);
  if ("refused" in p) return p;
  if (await storage.suppressions.isSuppressed(r.from))
    return { refused: "the sender is on the suppression list" };
  const copy = (o.copy ?? loadOfferCopyConfig()).replies[p.offer_arm ?? ""];
  if (!copy) return { refused: `no reply wording for offer ${p.offer_arm ?? "(none)"}` };
  const entity = p.touch.business_id.replace(/^gb-ch:/, "");
  const offerReply: OfferReplyState = {
    touch_id: p.touch.touch_id,
    reply: {
      message_id: r.message_id,
      from: r.from,
      subject: r.subject,
      received_at: r.received_at,
    },
    price_arm: p.touch.price_arm,
    setup_gbp: p.setup_gbp,
    monthly_gbp: p.monthly_gbp,
  };
  const taskId = crypto.randomUUID();
  const stored = await insertTaskWithTicket(storage, {
    task_id: taskId,
    idempotency_key: `offer-reply:${r.message_id}`,
    playbook: "post_reply",
    playbook_version: o.playbookVersion ?? 1,
    revenue_path: "sme_outreach",
    source_ref: `reply:${r.message_id}:touch:${p.touch.touch_id}:entity:${entity}`,
    lane: "open",
    autonomy: "L0",
    status: "awaiting_approval",
    budget_gbp: 0,
    revenue_gbp: 0,
    cost_gbp: 0,
    priority: "outreach",
    state: {
      offer_reply: offerReply,
      opportunity_touch: {
        opportunity_id: p.touch.opportunity_id,
        version: p.touch.version,
        touch_id: p.touch.touch_id,
        entity_id: entity,
      },
      // The card reads this (the same "Email draft" card as a first email).
      opportunity_review: {
        draft: { subject: reSubject(r.subject), body: copy.body },
        comply_report: null,
        verify_report: null,
        company_brief: null,
        recipient: { email: r.from, recipient_type: "replied" },
        touch: {
          touch_id: p.touch.touch_id,
          opportunity_id: p.touch.opportunity_id,
          version: p.touch.version,
          business_id: p.touch.business_id,
          price_arm: p.touch.price_arm,
          holdout: p.touch.holdout,
        },
      },
      awaiting: { step_id: "offer_reply", kind: "gate", item: { touch_id: p.touch.touch_id } },
    },
    synthetic: r.synthetic,
  });
  return { task: stored, created: stored.task_id === taskId };
}

/**
 * Archie's answer on an interested-reply card. Approve (or an edit) makes the checkout link now and
 * puts the reply with the link in the mailbox's Drafts; reject or a default makes nothing. Answered
 * once: a second answer changes nothing.
 */
export async function applyOfferReply(
  storage: Storage,
  taskId: string,
  decision: "approve" | "edit" | "reject",
  edited: string | null,
  o: { defaulted: boolean; by?: string; now?: Date; cfg?: InfraConfig },
): Promise<OfferReplyState["result"] | null> {
  const t = await storage.tasks.get(taskId);
  if (!t || t.status !== "awaiting_approval" || !isOfferReplyTask(t)) return null;
  const st = t.state as {
    offer_reply: OfferReplyState;
    opportunity_review: { draft: { subject: string; body: string } };
  } & Record<string, unknown>;
  const now = o.now ?? new Date();
  const finish = async (
    result: NonNullable<OfferReplyState["result"]>,
    status: "done" | "cancelled" | "failed",
  ) => {
    const { awaiting: _a, ...rest } = st;
    await storage.tasks.update(taskId, {
      status,
      state: { ...rest, offer_reply: { ...st.offer_reply, result } },
    });
    return result;
  };
  if (!o.defaulted)
    await storage.approvals.add({
      task_id: taskId,
      step_id: "offer_reply",
      item_shown: { draft: st.opportunity_review.draft, price: linkPreviewText(st.offer_reply) },
      decision,
      edited_text: decision === "edit" ? edited : null,
    });
  if (o.defaulted || decision === "reject")
    return finish(
      {
        made: false,
        why: o.defaulted ? "defaulted: no decision before the deadline" : "rejected by Archie",
        at: now.toISOString(),
      },
      "cancelled",
    );
  // Checked again at approval: they may have opted out since the card opened.
  if (await storage.suppressions.isSuppressed(st.offer_reply.reply.from))
    return finish(
      { made: false, why: "the sender is now on the suppression list", at: now.toISOString() },
      "failed",
    );
  const link = await createOfferLink(storage, {
    touch_id: st.offer_reply.touch_id,
    created_by: o.by ?? "archie",
    now,
  });
  if ("refused" in link)
    return finish({ made: false, why: link.refused, at: now.toISOString() }, "failed");
  const url = `${loadProductsConfig().claim_site.base_url}/claim/offer/${link.token}`;
  const text = (decision === "edit" && edited ? edited : st.opportunity_review.draft.body).trim();
  // An edit that dropped the placeholder still gets the link, at the end.
  const body = text.includes(LINK_PLACEHOLDER)
    ? text.split(LINK_PLACEHOLDER).join(url)
    : `${text}\n\n${url}`;
  const entity = (st.opportunity_touch as { entity_id?: string } | undefined)?.entity_id ?? null;
  const draft = await storageMailbox(storage).createDraft({
    to: st.offer_reply.reply.from,
    subject: st.opportunity_review.draft.subject,
    body: composeEmail(body, o.cfg ?? loadInfraConfig()),
    in_reply_to: st.offer_reply.reply.message_id,
    entity_id: entity,
    task_id: taskId,
    author: "archie (approved interested-reply card)",
  });
  return finish({ made: true, url, mail_draft_id: draft.id, at: now.toISOString() }, "done");
}
