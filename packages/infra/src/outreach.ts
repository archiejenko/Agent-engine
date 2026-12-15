import {
  type InfraConfig,
  legalDetailsArePlaceholders,
  loadMarketPacksConfig,
  loadSendRulesConfig,
  type SendRulesConfig,
  tradingDisclosure,
} from "@ae/config";
import type { EmailSender, Inbox } from "@ae/ports";
import type { EffectRow, Storage, StoredTask } from "@ae/storage";
import { contactBlock, recordContactBlocked } from "./contact.ts";
import {
  controlledDomains,
  type DomainProvenance,
  freeMailDomains,
  publishedAddress,
} from "./controlled-domain.ts";
import { recordOutcome } from "./ledger.ts";
import { receiveEmail } from "./mailbox.ts";
import type { SuppressFn } from "./suppress-port.ts";
import type { ToolRegistry } from "./tools.ts";

/**
 * Outreach sending (Phase 5) with every guardrail in code (guardrail 5):
 * - one global suppression list (address or whole domain);
 * - UK rules: the sender is identified and an opt-out is included — both appended here, never by a model;
 *   sends where the recipient type is unknown are blocked (only corporate subscribers: companies with a
 *   corporate company type, at a role-based address on a business-controlled domain, never free-mail);
 * - decision D10 (Archie, 2026-12-07): "business-controlled" = the business's website domain, or the
 *   domain of an email/website it publishes on its own listing (provenance read from storage, recorded
 *   on the result). US (CAN-SPAM): a free-mail address only when it is the one the business publishes on
 *   its own listing and is verified valid (basis business_published_address);
 * - decision D11: a named person only when the LIA reference is set, the Article 14 notice page answers
 *   200, the business is a UK Companies House-matched corporate subscriber and the address is verified
 *   valid with provenance; otherwise role addresses only, as before;
 * - per-source contact policy: max recipients per send, max attempts without a reply, min days between;
 * - kill switch on → dry run (outbox only); no real sending domain configured → refuse real sends.
 * Refusals are recorded in the outbox as "blocked" with the reason.
 */
export interface SendArgs {
  thread_id: string;
  attempt: number;
  entity_id: string;
  recipients: string[];
  contact_source: string;
  company_type: string | null;
  company_domain: string | null;
  subject: string;
  body: string;
  /** D10: the business's market (absent = UK, the stricter rules) and canonical id. */
  market?: "UK" | "US";
  business_id?: string;
}

export interface SendCheck {
  reason: string | null;
  address_basis: "business_controlled_domain" | "business_published_address" | null;
  provenance: DomainProvenance[];
}

const ROLE = /^(info|hello|enquiries|enquiry|contact|sales|office|admin|team)@/i;

export function composeEmail(body: string, cfg: InfraConfig): string {
  const s = cfg.sender;
  return `${body.trim()}\n\n${s.name}\n${s.company}, ${s.address}\n\n${s.opt_out_text}\n\n${tradingDisclosure(s)}`;
}

export async function checkSend(
  storage: Storage,
  cfg: InfraConfig,
  a: SendArgs,
  now = Date.now(),
  o: { noticeStatus?: number | null; sendRules?: SendRulesConfig } = {},
): Promise<string | null> {
  return (await checkSendDetail(storage, cfg, a, now, o)).reason;
}

/** The send check with what it relied on (D10's basis and provenance), recorded on the send's result. */
export async function checkSendDetail(
  storage: Storage,
  cfg: InfraConfig,
  a: SendArgs,
  now = Date.now(),
  o: { noticeStatus?: number | null; sendRules?: SendRulesConfig } = {},
): Promise<SendCheck> {
  const no = (reason: string): SendCheck => ({ reason, address_basis: null, provenance: [] });
  const rules = o.sendRules ?? loadSendRulesConfig();
  const market = a.market ?? "UK";
  const businessId =
    a.business_id ?? (/^[A-Z0-9]{8}$/i.test(a.entity_id) ? `gb-ch:${a.entity_id}` : a.entity_id);
  const free = new Set(freeMailDomains());
  const domainOf = (e: string) => e.split("@").pop()?.toLowerCase() ?? "";
  const stored = await storage.contacts.forBusiness(businessId);
  const contactOf = (r: string) => stored.find((c) => c.email?.toLowerCase() === r.toLowerCase());
  const listing = new Set(rules.listing_sources);
  // D12: in the US, an address the business publishes on its own listing is a business address,
  // named or not.
  const usPublished = (r: string) =>
    market === "US" &&
    stored.some((c) => c.email?.toLowerCase() === r.toLowerCase() && listing.has(c.source_id));
  const isNamed = (r: string) => {
    if (usPublished(r)) return false;
    const c = contactOf(r);
    return c ? c.kind === "named_person" : !ROLE.test(r);
  };
  const usNamed = usNamedRule();
  // D11 (UK) / D12 (US): the named-person rules, every condition re-read here (never from the caller).
  const namedBlock = (r: string): string | null => {
    const c = contactOf(r);
    if (market === "US") {
      if (c?.verify_result !== "valid") return "not verified valid";
      if (!c.source_id || !c.tool_id || !c.provider || !c.fetched_at) return "no provenance";
      if (!usNamed.sources.includes(c.source_id))
        return `not from a people finder (${c.source_id})`;
      if (c.provider_verified !== true)
        return "the people finder didn't check the mailbox (pattern-guessed or unverified)";
      return c.confidence >= usNamed.min
        ? null
        : `the people finder's confidence ${c.confidence} is below ${usNamed.min}`;
    }
    if (!rules.lia_ref) return "no LIA reference";
    if (o.noticeStatus !== 200) return "the Article 14 notice page isn't live";
    if (market !== "UK" || !/^gb-ch:/i.test(businessId))
      return "needs a UK Companies House-matched corporate subscriber";
    if (c?.verify_result !== "valid") return "not verified valid";
    if (!c.source_id || !c.tool_id || !c.fetched_at) return "no provenance";
    return null;
  };
  // treg_people (the people finder) has no policy of its own: named people go only via D11, under the
  // same limits as an address from the company's website.
  const policy =
    cfg.outreach.contact_policy[a.contact_source] ??
    (a.recipients.length > 0 && a.recipients.every((r) => isNamed(r) && namedBlock(r) === null)
      ? cfg.outreach.contact_policy.company_website
      : undefined);
  if (!policy) return no(`no contact policy for source ${a.contact_source}`);
  if (a.recipients.length === 0) return no("no recipient");
  if (a.recipients.length > policy.max_recipients_per_send)
    return no(`too many recipients (${a.recipients.length} > ${policy.max_recipients_per_send})`);
  if (
    market === "UK" &&
    (!a.company_type || !cfg.outreach.corporate_company_types.includes(a.company_type))
  ) {
    return no(
      `recipient type unknown or not a corporate subscriber (company type ${a.company_type ?? "unknown"}): needs prior consent`,
    );
  }
  // D10: business-controlled domains from storage, plus the website domain the caller names (its own
  // primary domain, as every caller before D10 passed it).
  const domains = await controlledDomains(storage, businessId, {
    listingSources: rules.listing_sources,
  });
  const website = a.company_domain?.toLowerCase().replace(/^www\./, "") ?? null;
  if (website && !free.has(website) && !domains.some((d) => d.domain === website))
    domains.push({ domain: website, source: "send_args", field: "company_domain", fetched_at: "" });
  const provenance: DomainProvenance[] = [];
  let basis: SendCheck["address_basis"] = "business_controlled_domain";
  for (const r of a.recipients) {
    if (await storage.suppressions.isSuppressed(r)) return no(`${r} is on the suppression list`);
    const d = domainOf(r);
    if (free.has(d)) {
      if (market === "UK")
        return no(`${r} is a personal mail address (free-mail is never emailed in the UK)`);
      const pub = await publishedAddress(storage, businessId, r, {
        listingSources: rules.listing_sources,
      });
      if (!pub) return no(`${r} is a personal mail address the business doesn't publish`);
      if (contactOf(r)?.verify_result !== "valid")
        return no(`${r}: a published personal address must be verified valid`);
      provenance.push(pub);
      basis = "business_published_address";
    } else {
      const own = domains.find((x) => x.domain === d);
      if (!own)
        return no(
          `${r} isn't on a business-controlled domain (its own domain: website or listing)`,
        );
      provenance.push(own);
      // D12: a US address the business publishes on its own listing records that basis.
      if (usPublished(r)) basis = "business_published_address";
    }
    if (isNamed(r)) {
      const why = namedBlock(r);
      if (why) return no(`${r} isn't a role-based business address (named people are off: ${why})`);
    }
    const history = (await storage.outbox.forRecipient(r)).filter((m) => m.status !== "blocked");
    if (history.length >= policy.max_attempts_without_reply)
      return no(`${r}: already contacted ${history.length} times without a reply`);
    const last = history.at(-1);
    if (last && now - Date.parse(last.created_at) < policy.min_days_between * 86_400_000)
      return no(`${r}: contacted less than ${policy.min_days_between} days ago`);
  }
  return { reason: null, address_basis: basis, provenance };
}

/**
 * D12: the US named-contact rule's parameters, from the newest US pack (market-packs.json), so comply and
 * send_email read one threshold. Missing rule = nothing passes (confidence must reach 1, no sources).
 */
function usNamedRule(): { min: number; sources: string[] } {
  const cfg = loadMarketPacksConfig();
  const pack = cfg.packs
    .filter((p) => p.market === "US" && p.region === null)
    .sort((a, b) => b.version - a.version)[0];
  const rule = cfg.rules.find(
    (r) => pack?.compliance_rule_ids.includes(r.rule_id) && r.check_fn === "us_named_contact",
  );
  const p = (rule?.params ?? {}) as {
    min_provider_confidence?: number;
    people_finder_sources?: string[];
  };
  return {
    min: typeof p.min_provider_confidence === "number" ? p.min_provider_confidence : 1,
    sources: p.people_finder_sources ?? [],
  };
}

export function registerOutreachTools(
  registry: ToolRegistry,
  deps: {
    storage: Storage;
    cfg: InfraConfig;
    email: EmailSender;
    now?: () => number;
    /** D11: the Article 14 notice page's live status; absent = named people stay off (fail closed). */
    noticeStatus?: () => Promise<number | null>;
    sendRules?: SendRulesConfig;
  },
) {
  registry.register(
    {
      name: "send_email",
      action: "send_campaign_email",
      description: "Send an approved outreach email (operator only). Guardrails enforced in code.",
      // Our own outreach, never a customer deliverable: data bought for our own use (paid_own_use, e.g.
      // research found with Exa) may feed it (v4 decision 1, integrations I2 fix). Licensed data never
      // can (the contract refuses external tools on that lane). Customer tools stay open-only.
      allowed_lanes: ["open", "paid_own_use"],
      external: true,
      serves_customer: false,
      allowed_roles: ["operator"],
      rate_limit_per_min: 30,
      cost_gbp_per_call: 0,
      // The sending provider's key, injected by the registry on live sends only (v3 rule 20).
      keys: ["SMARTLEAD_API_KEY"],
      // The hard gate (PLAN-outbound.md §7): only to a business in an approved campaign.
      requires_allocation: "send",
      business_arg: "entity_id",
    },
    async (args, { task, dryRun, record, keys }) => {
      const a = args as SendArgs;
      const now = deps.now?.() ?? Date.now();
      const sender = deps.cfg.sender.from_email;
      const body = composeEmail(a.body, deps.cfg);
      const detail = await checkSendDetail(deps.storage, deps.cfg, a, now, {
        noticeStatus: deps.noticeStatus ? await deps.noticeStatus() : null,
        ...(deps.sendRules ? { sendRules: deps.sendRules } : {}),
      });
      let reason = detail.reason;
      if (!reason) {
        reason = await contactBlock(deps.storage, deps.cfg, a.entity_id, {
          now: new Date(now),
          taskId: task.task_id,
          threadId: a.thread_id,
        });
        if (reason) {
          const why = reason;
          record((s) => recordContactBlocked(s, a.entity_id, "sme_outreach", why));
        }
      }
      if (!reason && !dryRun && sender.endsWith(".invalid"))
        reason = "no real sending domain configured";
      if (!reason && !dryRun && legalDetailsArePlaceholders(deps.cfg.sender))
        reason = "company number / registered office are still placeholders";
      const recipient = a.recipients.join(",");
      if (reason) {
        const blocked = reason;
        record(async (s) => {
          await s.outbox.add({
            task_id: task.task_id,
            thread_id: a.thread_id,
            attempt: a.attempt,
            entity_id: a.entity_id,
            recipient,
            sender,
            subject: a.subject,
            body,
            status: "blocked",
            reason: blocked,
            synthetic: task.synthetic,
          });
        });
        return { result: { sent: false, blocked: reason } };
      }
      const r = await deps.email.send(
        {
          to: recipient,
          from: sender,
          subject: a.subject,
          body,
          task_id: task.task_id,
          actor: task.playbook,
          headers: { "List-Unsubscribe": `<mailto:${sender}?subject=unsubscribe>` },
          ref: `${a.thread_id}#${a.attempt}`,
          business_id:
            a.business_id ??
            (/^[A-Z0-9]{8}$/i.test(a.entity_id) ? `gb-ch:${a.entity_id}` : a.entity_id),
        },
        dryRun,
        keys,
      );
      // Everything that records the send goes in ONE batch with the effect's result and the cost
      // event (the registry runs it), or nothing is written: the effect then stays unknown and rule 17
      // refuses to send again until someone checks.
      const id = crypto.randomUUID();
      record((s) => recordSend(s, deps.cfg, { a, task, dryRun, id, now, sender, recipient, body }));
      // D10: what made the address sendable is recorded with the effect (basis and provenance).
      return {
        result: {
          sent: !dryRun,
          dry_run: dryRun,
          outbox_id: id,
          provider_id: r.id,
          address_basis: detail.address_basis,
          domain_provenance: detail.provenance,
        },
      };
    },
  );
}

/**
 * What records one send: the outbox row, the "sent" outcome and the follow-up. Used by the send itself
 * (in the registry's after-call batch) and by "mark as sent" on an unknown send, so both write the same
 * rows.
 */
export async function recordSend(
  s: Storage,
  cfg: InfraConfig,
  x: {
    a: SendArgs;
    task: StoredTask;
    dryRun: boolean;
    id: string;
    now: number;
    sender: string;
    recipient: string;
    body: string;
  },
) {
  const { a, task } = x;
  await s.outbox.add({
    id: x.id,
    task_id: task.task_id,
    thread_id: a.thread_id,
    attempt: a.attempt,
    entity_id: a.entity_id,
    recipient: x.recipient,
    sender: x.sender,
    subject: a.subject,
    body: x.body,
    status: x.dryRun ? "dry_run" : "sent",
    reason: null,
    synthetic: task.synthetic,
  });
  // Outcome ledger: one "sent" per email (a dry run is recorded as one and never learned from).
  await recordOutcome(s, cfg, {
    event: "sent",
    entity_id: a.entity_id,
    task,
    source: "outbox",
    dedupe_key: `sent:outbox:${x.id}`,
    dry_run: x.dryRun,
  });
  const policy = cfg.outreach.contact_policy[a.contact_source];
  if (policy && a.attempt < policy.max_attempts_without_reply)
    await s.followups.schedule({
      thread_id: a.thread_id,
      attempt: a.attempt + 1,
      entity_id: a.entity_id,
      opportunity_id: a.thread_id.startsWith("opportunity:")
        ? a.thread_id.slice("opportunity:".length)
        : null,
      due_at: new Date(
        x.now + Math.max(policy.min_days_between, cfg.outreach.followup_days) * 86_400_000,
      ).toISOString(),
    });
}

/**
 * "Mark as sent" for a send whose outcome was unknown (its after-call batch failed): writes the
 * missing outbox row, outcome and follow-up AND settles the effect as done, in one batch. The provider
 * is never called again.
 */
export async function settleUnknownSend(
  storage: Storage,
  cfg: InfraConfig,
  e: EffectRow,
  o: { now?: number } = {},
) {
  const a = e.args as SendArgs | null;
  if (!a?.recipients?.length)
    throw new Error("this send has no recorded arguments to rebuild from");
  const task = await storage.tasks.get(e.task_id);
  if (!task) throw new Error(`no task ${e.task_id}`);
  const reported = (e.result ?? {}) as { outbox_id?: string; provider_id?: string };
  const id = reported.outbox_id ?? crypto.randomUUID();
  const result = {
    sent: !e.dry_run,
    dry_run: e.dry_run,
    outbox_id: id,
    provider_id: reported.provider_id ?? null,
    settled_by: "archie",
  };
  await storage.unit(async (s) => {
    if (!(await s.outbox.get(id)))
      await recordSend(s, cfg, {
        a,
        task,
        dryRun: e.dry_run,
        id,
        now: o.now ?? Date.parse(e.started_at),
        sender: cfg.sender.from_email,
        recipient: a.recipients.join(","),
        body: composeEmail(a.body, cfg),
      });
    await s.effects.finish(e.key, "done", result, "settled by Archie: marked as sent");
  });
  return result;
}

/**
 * Replies (Phase 3 outcomes + Phase 5 sending): a reply to one of our emails becomes an outcome; an
 * opt-out reply adds the sender to the suppression list; either way pending follow-ups are cancelled.
 */
/** Letter opt-out codes as printed: "L" + 6 unambiguous characters (see sme_letter). */
export const LETTER_CODE = /\bL[A-HJ-NP-Z2-9]{6}\b/g;

export async function processInbox(
  storage: Storage,
  cfg: InfraConfig,
  inbox: Inbox,
  since: string,
  /** The one suppression function (pulls queued provider leads at once). Required: no silent default. */
  suppress: SuppressFn,
  event = "positive_reply",
) {
  let replies = 0;
  let optOuts = 0;
  /** Replies to outreach that aren't opt-outs: each gets a post_reply draft (L0). */
  const toAnswer: {
    message: { id: string; from: string; subject: string; body: string; received_at: string };
    entity_id: string;
    thread_id: string;
    /** The task that sent the email this answers (its opportunity touch, if any). */
    task_id: string | null;
    synthetic: boolean;
  }[] = [];
  for (const m of await inbox.poll(since)) {
    // Every inbound message is kept in the mailbox (untrusted), linked to the email it answers.
    await receiveEmail(storage, m);
    // A reply to a LETTER quotes its printed opt-out code (letters aren't email threads).
    let letterOptOut = false;
    for (const code of `${m.subject}\n${m.body}`.toUpperCase().match(LETTER_CODE) ?? []) {
      const letter = await storage.letters.byOptOutCode(code);
      if (!letter) continue;
      await suppress({
        email: m.from,
        entity_id: letter.entity_id,
        source: "opt_out",
        reason: `letter opt-out by email (${code})`,
        market: "UK",
      });
      letterOptOut = true;
    }
    if (letterOptOut) {
      optOuts++;
      continue;
    }
    const original = m.in_reply_to ? await storage.outbox.get(m.in_reply_to) : null;
    if (!original) continue;
    const text = `${m.subject}\n${m.body}`.toLowerCase();
    const optOut = cfg.outreach.opt_out_phrases.some((p) => text.includes(p));
    await storage.followups.cancelThread(original.thread_id, optOut ? "opted out" : "replied");
    const oppId = original.thread_id.startsWith("opportunity:")
      ? original.thread_id.slice("opportunity:".length)
      : null;
    if (optOut) {
      await suppress({
        email: m.from,
        entity_id: original.entity_id ?? null,
        source: "opt_out",
        reason: "replied asking not to be contacted",
        market: "UK",
      });
      optOuts++;
    }
    await storage.outcomes.add({
      opportunity_id: oppId,
      entity_id: original.entity_id ?? "",
      module: null,
      event,
      value_bool: !optOut,
      value_gbp: null,
      observed_at: m.received_at,
      source: "system",
    });
    // Outcome ledger (v2): every reply, plus reply_positive unless it was an opt-out. Attributed to the
    // task that sent the original email (its cohort arm and synthetic flag come with it).
    if (original.entity_id) {
      const task = original.task_id ? await storage.tasks.get(original.task_id) : null;
      const dryRun = original.status === "dry_run";
      await recordOutcome(storage, cfg, {
        event: "reply",
        entity_id: original.entity_id,
        task,
        source: "inbox",
        dedupe_key: `reply:${m.id}`,
        observed_at: m.received_at,
        dry_run: dryRun,
      });
      if (!optOut)
        await recordOutcome(storage, cfg, {
          event: "reply_positive",
          entity_id: original.entity_id,
          task,
          source: "inbox",
          dedupe_key: `reply_positive:${m.id}`,
          observed_at: m.received_at,
          dry_run: dryRun,
        });
    }
    if (!optOut && original.entity_id && !original.thread_id.startsWith("claim:"))
      toAnswer.push({
        message: {
          id: m.id,
          from: m.from,
          subject: m.subject,
          body: m.body,
          received_at: m.received_at,
        },
        entity_id: original.entity_id,
        thread_id: original.thread_id,
        task_id: original.task_id ?? null,
        synthetic: original.task_id
          ? ((await storage.tasks.get(original.task_id))?.synthetic ?? false)
          : false,
      });
    replies++;
  }
  return { replies, opt_outs: optOuts, to_answer: toAnswer };
}
