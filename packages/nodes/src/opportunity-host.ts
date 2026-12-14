import { type InfraConfig, loadOfferCopyConfig, type OfferCopyConfig } from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import type { NodeOutcome } from "@ae/graph";
import { canonicalJson, sha256Hex } from "@ae/graph";
import {
  BRIEF_FIELDS,
  buildBrief,
  type CompanyBrief,
  controlledDomains,
  type EmailDraft,
  externalActionsAllowed,
  type OpportunityHost,
  publishedAddress,
  runModelBatches,
  type SpendGateway,
  type ToolRegistry,
} from "@ae/infra";
import { pickArm } from "@ae/opportunity";
import type { BatchModelPort, CostMeter } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { getVerifiedFacts, type VerificationContext } from "@ae/verification";
import { complyNode } from "./comply.ts";
import {
  complyInputFor,
  opportunityBindings,
  type Recipient,
  type TouchInput,
} from "./graph-bindings.ts";
import { messageVersion } from "./origins.ts";
import { prepareOutboundTouch } from "./outbound-send.ts";

/**
 * v4 Phase 4b: hosts compiled opportunity graphs in the Workers runtime (and the local engine). The
 * runtime (`graph-runtime.ts`) owns the durable steps; this supplies the core nodes, each in its own env,
 * and Archie's decision on a draft. Built per app (`@ae/nodes` depends on `@ae/infra`, not the reverse).
 */
export interface OpportunityHostDeps {
  storage: Storage;
  cfg: InfraConfig;
  ctx: VerificationContext;
  now: () => Date;
  synthetic: boolean;
  tools: ToolRegistry;
  /** The Batch API port; null where the scheduled batch job is the only one that sends batches. */
  batch: BatchModelPort | null;
  meter?: CostMeter;
  /** Review fix 1+2: the service's spend gateway (shared budget) for Batch API holds. */
  gateway?: SpendGateway;
}

export function opportunityHost(d: OpportunityHostDeps): OpportunityHost {
  return {
    bindings(task: StoredTask) {
      return {
        async run(c) {
          // Dry-run while either kill switch is on (rule 9): recorded on comply's audit row.
          const dryRun = !(await externalActionsAllowed(d.storage, d.cfg, task.playbook));
          return opportunityBindings({
            storage: d.storage,
            cfg: d.cfg,
            ctx: d.ctx,
            now: d.now,
            synthetic: d.synthetic || task.synthetic,
            lane: task.lane,
            tools: d.tools,
            task,
            dryRun,
            ...(d.meter ? { meter: d.meter } : {}),
          }).run(c);
        },
      };
    },
    async batchTick() {
      if (d.batch)
        await runModelBatches(d.storage, d.batch, d.gateway ? { gateway: d.gateway } : {});
    },
    async decideDraft(task, inputs, decision, editedText): Promise<NodeOutcome> {
      const draft = inputs.draft as EmailDraft | undefined;
      if (decision === "reject") return { status: "rejected" };
      if (!draft) return { status: "rejected", reason: "no draft to approve" };
      if (decision === "approve" || !editedText)
        return { status: "done", writes: { approved: true, draft } };
      // Archie edited the body: the edit is sent only if comply still allows it (the same input as the
      // comply node, with the footer added). The subject is never edited here.
      const edited: EmailDraft = { ...draft, body: editedText.trim() };
      const r = await complyNode(
        complyInputFor(
          {
            cfg: d.cfg,
            now: d.now,
            dryRun: !(await externalActionsAllowed(d.storage, d.cfg, task.playbook)),
          },
          {
            draft: edited,
            recipient: inputs.recipient as Recipient,
            touch: inputs.touch as TouchInput,
            brief: inputs.company_brief as CompanyBrief | undefined,
          },
        ),
        {
          storage: d.storage,
          ctx: d.ctx,
          now: d.now,
          synthetic: d.synthetic || task.synthetic,
          lane: task.lane,
          run_id: task.task_id.replace(/-/g, "").padEnd(32, "0").slice(0, 32),
        },
      );
      if (r.status !== "done" || !r.output.allow)
        return {
          status: "rejected",
          reason: `the edited draft was blocked by comply: ${r.status === "done" ? r.output.blocked_by.join(", ") : r.status}`,
        };
      return { status: "done", writes: { approved: true, draft: edited } };
    },
  };
}

// ---- One touch: a company → the graph's initial state (deterministic, no model)

export interface TouchStart {
  touch_id: string;
  entity_id: string;
  inputs: Record<string, unknown>;
}

/** The deterministic touch id for a company under an opportunity version (one touch per company). */
export async function touchIdFor(c: OpportunityConfig, entityId: string): Promise<string> {
  const h = await sha256Hex(canonicalJson(["touch", c.opportunity_id, c.version, entityId]));
  return `ct_${h.slice(0, 24)}`;
}

/**
 * The initial state for one company's run of a compiled opportunity graph. Refuses (with why) when the
 * company has no verified role address on its own website or isn't a limited company: the graph's comply
 * node would block it anyway, so nothing is started for it. The price arm is drawn from a hash of the
 * company (stable, no model). The offer wording comes from `offer-copy.json`.
 */
export async function touchStartFor(
  d: {
    storage: Storage;
    ctx: VerificationContext;
    cfg: InfraConfig;
    now: () => Date;
    /** D11: the Article 14 notice page's live status (absent: named people stay off). */
    noticeStatus?: () => Promise<number | null>;
  },
  c: OpportunityConfig,
  entityId: string,
  o: { holdout: boolean; copy?: OfferCopyConfig },
): Promise<TouchStart | { refused: string }> {
  const asOf = d.now().toISOString();
  const facts = await getVerifiedFacts(d.storage, d.ctx, {
    entities: [entityId],
    fields: [...BRIEF_FIELDS],
    minConfidence: 0,
    asOf,
    lanes: [c.lane],
    caller: "playbook",
  });
  const brief = buildBrief(entityId, facts, d.now());
  const ct = brief.contact;
  if (!ct.email) return { refused: "no verified role address on the company's own website" };
  if (
    !ct.company_type ||
    !(c.segment.filters.company_types as readonly string[]).includes(ct.company_type)
  )
    return { refused: `company type ${ct.company_type ?? "unknown"} isn't in the segment` };
  const copies = (o.copy ?? loadOfferCopyConfig()).offers;
  const offers = c.arms.offer.filter((x) => copies[x]);
  if (offers.length === 0)
    return { refused: `no offer wording for ${c.arms.offer.join(", ") || "(none)"}` };
  const touch_id = await touchIdFor(c, entityId);
  // v4 Phase 5: the price (and offer) arm. The holdout keeps the stable hash of the company, outside
  // the bandit; every other touch is chosen by Thompson sampling on this opportunity's own outcomes
  // (real, non-holdout, recorded before now), seeded by the touch id.
  const pick = await pickArm(d.storage, c, {
    touch_id,
    holdout: o.holdout,
    asOf,
    hashHex: await sha256Hex(`${c.opportunity_id}:${entityId}`),
    offers,
    region: c.segment.region ?? (c.arms.region[0] as string),
  });
  const offerArm = pick.arm.offer;
  const copy = copies[offerArm] as NonNullable<(typeof copies)[string]>;
  const priceArm = pick.arm.price;
  const business_id = `gb-ch:${entityId}`;
  const recipient: Recipient = {
    email: ct.email,
    recipient_type: "corporate",
    company_type: ct.company_type,
    ch_matched: true,
    company_domain: ct.domain,
    contact_source: { source_id: ct.source, registered: true, harvested: false },
  };
  const touch: TouchInput = {
    touch_id,
    opportunity_id: c.opportunity_id,
    version: c.version,
    business_id,
    channel_id: c.channel.channel_id,
    inbox_id: null,
    market: c.segment.market,
    region: c.segment.region,
    arm_id: `${pick.arm.signal}×${offerArm}`,
    price_arm: priceArm,
    arm_policy: pick.policy,
    holdout: o.holdout,
  };
  // Outbound Phase 6 (PLAN-outbound.md §9): an enriched lead in this campaign sends to its verified
  // contact, from an inbox with capacity left today, and the touch carries origin, contact, offer, signals,
  // sources and (named person) the LIA reference. Anything that can't be sent now refuses the start.
  const enriched = (await d.storage.campaignAllocations.forBusiness(business_id)).find(
    (a) => a.opportunity_id === c.opportunity_id && a.state === "enriched",
  );
  if (enriched) {
    const noticeStatus = d.noticeStatus ? await d.noticeStatus() : null;
    const p = await prepareOutboundTouch(d.storage, enriched, {
      now: d.now(),
      lane: c.lane === "open" ? "open" : "paid_own_use",
      notice_status: noticeStatus,
    });
    if (!p.ok) return { refused: `outbound: ${p.reason}` };
    const t = p.input.touch;
    const contact = (await d.storage.contacts.forBusiness(business_id)).find(
      (x) => x.contact_id === t.contact_id,
    );
    recipient.email = p.input.recipient;
    recipient.kind = t.contact_kind ?? "role_address";
    recipient.email_verified = contact?.verify_result ?? null;
    recipient.contact_source = {
      source_id: p.input.send_args.contact_source,
      registered: true,
      harvested: false,
    };
    recipient.named =
      t.contact_kind === "named_person" && contact
        ? {
            source_id: contact.source_id,
            tool_id: contact.tool_id ?? "",
            fetched_at: contact.fetched_at,
            lia_ref: t.lia_ref ?? "",
            notice_status: noticeStatus,
            provider: contact.provider ?? null,
            confidence: contact.confidence,
            provider_verified: contact.provider_verified ?? null,
          }
        : null;
    // D10: comply re-checks the address against the business-controlled domains (from storage).
    recipient.controlled_domains = await controlledDomains(d.storage, business_id);
    recipient.published_by_business =
      (await publishedAddress(d.storage, business_id, p.input.recipient)) !== null;
    Object.assign(touch, {
      inbox_id: t.inbox_id,
      origin: t.origin ?? null,
      contact_id: t.contact_id,
      contact_kind: t.contact_kind ?? null,
      offer_id: t.offer_id ?? null,
      signal_ids: t.signal_ids ?? [],
      source_ids: t.source_ids ?? [],
      lia_ref: t.lia_ref ?? null,
    });
  }
  // Outbound Phase 4 (PLAN-outbound.md §4.4): signal priority. A business with a signal in the last 30
  // days gets the signal version of the message; otherwise (or after 30 days) the generic one. Rules only.
  const message_version = await messageVersion(d.storage, business_id, { now: d.now() });
  return {
    touch_id,
    entity_id: entityId,
    inputs: {
      business_id,
      message_version,
      as_of: asOf,
      recipient,
      touch,
      offer: copy.offer,
      template: copy.template,
      arm: priceArm,
    },
  };
}
