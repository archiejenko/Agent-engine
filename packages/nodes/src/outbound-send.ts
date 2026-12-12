import { loadSendRulesConfig, type SendRulesConfig } from "@ae/config";
import type { CampaignAllocation, Market } from "@ae/contracts";
import { canonicalBusinessId, packFor, pickInbox } from "@ae/guardrails";
import type { Storage, TouchRow } from "@ae/storage";
import { precheckContact } from "./contacts.ts";
import { inboxLimits } from "./email-provider.ts";
import type { SendNodeInput } from "./send.ts";

/**
 * Outbound Phase 6 (PLAN-outbound.md §9, step 1): from an enriched lead to the input of send@1.
 *
 * - Capacity is read from the inboxes by the sender's own rule (warm-up limit, capped by the provider's,
 *   minus today's queued leads). A paused inbox (a breaker trip) has none.
 * - Every send carries its origin, contact (and kind), offer, the signals and sources behind it, and for a
 *   named person the LIA reference. A named person without an LIA is refused here AND again in send@1.
 * - The address must still be verified valid and pass the comply pre-check at send time (both re-read).
 * Nothing here sends or spends: it only builds the touch. Deterministic, no model.
 */

export interface InboxCapacity {
  inbox_id: string;
  provider: string | null;
  health: "warming" | "ok" | "paused";
  /** Today's limit: the lower of our warm-up limit and the provider's own; 0 when paused. */
  daily_limit: number;
  sent_today: number;
  left_today: number;
}

/**
 * Each inbox's sends left today, by the SAME rule the Smartlead sender uses when it queues a lead
 * (`inboxLimits`: our warm-up limit, capped by Smartlead's, 0 when a breaker paused it; minus the leads
 * queued from it since midnight UTC). So the inbox a touch names is the one the sender would pick.
 */
export async function inboxCapacity(
  storage: Storage,
  market: Market,
  now: Date,
): Promise<InboxCapacity[]> {
  const limits = await inboxLimits(
    { storage, api: null, now: () => now, synthetic: false },
    market,
  );
  const rows = await storage.guardrails.inboxes.list(market);
  return limits.map((l) => {
    const i = rows.find((r) => r.inbox_id === l.inbox_id);
    return {
      inbox_id: l.inbox_id,
      provider: i?.provider ?? null,
      health: i?.health ?? "paused",
      daily_limit: l.limit,
      sent_today: l.sent_today,
      left_today: Math.max(0, l.limit - l.sent_today),
    };
  });
}

/** The inbox with the most sends left today (ties: lowest id), as the sender picks; null when none. */
export async function sendingInbox(
  storage: Storage,
  market: Market,
  now: Date,
): Promise<InboxCapacity | null> {
  const caps = await inboxCapacity(storage, market, now);
  const pick = pickInbox(caps.map((c) => ({ ...c, limit: c.daily_limit })));
  return pick ? (caps.find((c) => c.inbox_id === pick.inbox_id) ?? null) : null;
}

const sha = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .slice(0, 12)
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");

export type PreparedSend =
  | {
      ok: true;
      input: Omit<SendNodeInput, "send_args"> & {
        send_args: Omit<SendNodeInput["send_args"], "subject" | "body" | "thread_id" | "attempt">;
      };
      report_id: string;
    }
  | { ok: false; reason: string };

/**
 * Builds the touch for an enriched lead's first email. Refuses (with the reason the cockpit counts) when
 * the lead isn't enriched, has no report, its address isn't valid, a named person has no LIA, the
 * pre-check fails, or no inbox has capacity left today.
 */
export async function prepareOutboundTouch(
  storage: Storage,
  a: CampaignAllocation,
  o: {
    now: Date;
    cfg?: SendRulesConfig;
    lane?: "open" | "paid_own_use";
    basis?: TouchRow["basis"];
    step?: number;
    /** D11: the Article 14 notice page's live status (absent: named people stay off). */
    notice_status?: number | null;
  },
): Promise<PreparedSend> {
  const cfg = o.cfg ?? loadSendRulesConfig();
  const id = canonicalBusinessId(a.business_id);
  if (a.state !== "enriched") return { ok: false, reason: `not_enriched:${a.state}` };
  const report = (await storage.outboundReports.forBusiness(id)).find(
    (r) => r.opportunity_id === a.opportunity_id,
  );
  if (!report) return { ok: false, reason: "no_report" };
  const contact = (await storage.contacts.forBusiness(id)).find(
    (c) => c.contact_id === report.contact_id,
  );
  if (!contact?.email) return { ok: false, reason: "no_contact" };
  if (contact.verify_result !== "valid")
    return { ok: false, reason: `not_verified:${contact.verify_result ?? "unchecked"}` };
  const business = await storage.vault.businesses.get(id);
  if (!business) return { ok: false, reason: "no_business" };
  // UK named people need the LIA (D11); a US named contact needs none (D12: comply checks the finder).
  const ukNamed = contact.kind === "named_person" && business.market === "UK";
  if (ukNamed && !cfg.lia_ref) return { ok: false, reason: "no_lia" };
  const pre = await precheckContact(storage, {
    business_id: id,
    contact,
    lane: o.lane ?? "paid_own_use",
    now: o.now,
    cfg,
    notice_status: o.notice_status ?? null,
  });
  if (!pre.allow) return { ok: false, reason: `comply:${pre.blocked_by.join(",")}` };
  const inbox = await sendingInbox(storage, business.market, o.now);
  if (!inbox) return { ok: false, reason: "no_capacity" };
  const step = o.step ?? 1;
  const signals = await storage.originSignals.valuesFor(id);
  return {
    ok: true,
    report_id: report.report_id,
    input: {
      touch: {
        touch_id: `tch_${await sha(`${a.opportunity_id}|${id}|${step}`)}`,
        opportunity_id: a.opportunity_id,
        version: a.version,
        node_run_id: null,
        business_id: id,
        contact_id: contact.contact_id,
        channel_id: "cold_email",
        inbox_id: inbox.inbox_id,
        market: business.market,
        region: business.region,
        arm_id: null,
        price_arm: null,
        holdout: false,
        basis: o.basis ?? "corporate_b2b",
        compliance_pack: packFor(business.market).ref,
        origin: a.origin,
        contact_kind: contact.kind,
        offer_id: report.offer_id,
        signal_ids: signals.map((s) => s.definition_id),
        source_ids: [contact.source_id, contact.verifier_source_id].filter((x): x is string => !!x),
        lia_ref: ukNamed ? cfg.lia_ref : null,
        // D10: why this address may be written to, with the provenance of its domain or listing.
        address_basis:
          pre.basis === "business_published_address"
            ? "business_published_address"
            : "business_controlled_domain",
        domain_provenance: pre.provenance,
      },
      recipient: contact.email,
      send_args: {
        entity_id: id.replace(/^gb-ch:/i, ""),
        contact_source: contact.source_id,
        company_type: business.company_type,
        company_domain: business.primary_domain,
        market: business.market,
        business_id: id,
      },
    },
  };
}
