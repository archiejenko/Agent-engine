import { loadGuardrailsConfig, loadMarketPacksConfig } from "@ae/config";
import {
  type CheckFn,
  type ComplianceRuleDef,
  type GuardrailsConfig,
  type Lane,
  type Market,
  type MarketPacksConfig,
  usableForOwnOutreach,
} from "@ae/contracts";

/**
 * comply@1 (PLAN.md §3, §6.2): deterministic, no model. Every send passes every rule in its market's pack
 * or it doesn't go. Rules are config (market-packs.json); the checks they name are the functions below.
 * Unknown means no: a missing fact blocks the send, it never allows it.
 */

export interface ComplyInput {
  market: Market;
  channel_id: string;
  lane: Lane;
  recipient: {
    email: string;
    recipient_type: "corporate" | "sole_trader" | "partnership" | "unknown";
    company_type: string | null;
    /** The business is matched to its Companies House record (UK). */
    ch_matched: boolean;
    /** Outbound Phase 5: a role address (info@) or a named person's work address. Absent = role. */
    kind?: "role_address" | "named_person";
    /** verify_email@1's answer for this address; null = not verified (allowed for role addresses only). */
    email_verified?: "valid" | "invalid" | "disposable" | "catchall" | "unknown" | null;
    /** The business's own website domain (a named address must be on it). */
    business_domain?: string | null;
    /**
     * Decision D10: the business-controlled domains (its website, or the domain of an email/website it
     * publishes on its own listing), each with its provenance. Read from storage, never from a model.
     */
    controlled_domains?: { domain: string; source: string; field: string; fetched_at: string }[];
    /** Decision D10 (US): this exact address is published by the business on its own listing. */
    published_by_business?: boolean;
  };
  /**
   * Outbound Phase 5: where a named person's address came from and the legitimate interests assessment
   * it relies on (basis corporate_b2b). Required for every named-person send.
   */
  named?: {
    source_id: string;
    tool_id: string;
    fetched_at: string;
    lia_ref: string;
    /** Decision D11: the Article 14 notice page's live HTTP status (null = not configured or not checked). */
    notice_status?: number | null;
    /** Decision D12 (US): the people finder that served it, its 0..1 confidence and whether it checked the mailbox. */
    provider?: string | null;
    confidence?: number | null;
    provider_verified?: boolean | null;
  } | null;
  contact_source: { source_id: string; registered: boolean; harvested: boolean };
  message: {
    from_name: string;
    from_address: string;
    reply_to: string | null;
    subject: string;
    body: string;
    /** First email to this recipient (not a follow-up in a real thread). */
    first_touch: boolean;
  };
  sender: {
    /** Registered name, number and office (UK trading disclosures). */
    legal_line: string;
    postal_address: string | null;
    sending_domain: string;
  };
  /** From the suppression check (address, domain, business). */
  suppressed: boolean;
  last_contact_at: string | null;
  now: string;
}

export interface RuleResult {
  rule_id: string;
  check_fn: CheckFn;
  ok: boolean;
  reason: string | null;
}

export interface ComplyResult {
  allow: boolean;
  pack: string;
  results: RuleResult[];
  blocked_by: string[];
  /** Decision D10: business_published_address when a US free-mail address the business publishes is used. */
  basis: "corporate_b2b" | "business_published_address" | null;
}

type Check = (
  i: ComplyInput,
  params: Record<string, unknown>,
  g: GuardrailsConfig,
) => string | null;
const lc = (s: string) => s.toLowerCase();
const domainOf = (e: string) => lc(e.split("@")[1] ?? "");
const words = (p: Record<string, unknown>, k: string) => (p[k] as string[] | undefined) ?? [];
const includesAny = (text: string, list: string[]) => list.some((w) => lc(text).includes(lc(w)));

/**
 * Straight and curly, single and double quote marks (and the low/reversed forms) all become `"`, so
 * `reply 'stop'`, `reply “stop”` and `reply "stop"` match the same pattern. Used where a rule's params
 * set `normalise_quotes: true` (uk.opt_out v2, approved by Archie 2026-12-04); applied to both the text
 * and the patterns.
 */
const QUOTES = /['"\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F]/g;
export const normaliseQuotes = (s: string) => s.replace(QUOTES, '"');
const matchText = (text: string, p: Record<string, unknown>) =>
  p.normalise_quotes === true ? normaliseQuotes(text) : text;
const matchWords = (p: Record<string, unknown>, k: string) =>
  p.normalise_quotes === true ? words(p, k).map(normaliseQuotes) : words(p, k);

/**
 * Each check returns null when it passes, or the reason it blocks. D12: in the US, an address the business
 * publishes on its own listing is a business address, named or not, so the named-person rules don't apply.
 */
const named = (i: ComplyInput) =>
  i.recipient.kind === "named_person" &&
  !(i.market === "US" && i.recipient.published_by_business === true);
/** D10: the business-controlled domains; the website domain alone when the caller predates D10. */
const controlledDomains = (i: ComplyInput) =>
  [
    ...(i.recipient.controlled_domains ?? []).map((c) => lc(c.domain)),
    ...(i.recipient.business_domain ? [lc(i.recipient.business_domain)] : []),
  ].filter(Boolean);
/**
 * D10/D12: the basis an allowed send records. In the US, any address the business publishes on its own
 * listing (free-mail or not, named or not) is `business_published_address` (D12 widened D10's free-mail
 * case). `freeMail` stays in the signature for callers; the UK never records a published basis.
 */
export const basisFor = (i: ComplyInput, _freeMail: string[]) =>
  i.market === "US" && i.recipient.published_by_business === true
    ? ("business_published_address" as const)
    : ("corporate_b2b" as const);

export const CHECKS: Record<CheckFn, Check> = {
  suppression_clear: (i) => (i.suppressed ? "recipient is on the suppression list" : null),
  lane_allows_outreach: (i) =>
    usableForOwnOutreach(i.lane) ? null : `data in the ${i.lane} lane can't feed a send`,
  channel_allowed: (i, p) =>
    words(p, "allowed").includes(i.channel_id) ? null : `channel ${i.channel_id} isn't allowed`,
  contact_source_registered: (i) =>
    !i.contact_source.registered
      ? `contact source ${i.contact_source.source_id} isn't registered`
      : i.contact_source.harvested
        ? "contact was harvested"
        : null,
  truthful_labelling: (i, p) =>
    includesAny(`${i.message.subject}\n${i.message.body}`, words(p, "forbidden"))
      ? "poses as something other than a commercial approach"
      : null,
  opt_out_present: (i, p) =>
    includesAny(matchText(i.message.body, p), matchWords(p, "patterns"))
      ? null
      : "no way to opt out",
  uk_recipient_type_known: (i) =>
    i.recipient.recipient_type === "unknown" ? "recipient type unknown" : null,
  uk_corporate_subscriber_only: (i) =>
    i.recipient.recipient_type === "corporate"
      ? null
      : `${i.recipient.recipient_type} needs prior consent, which we don't hold`,
  uk_corporate_evidence: (i, p) =>
    !i.recipient.ch_matched
      ? "not matched to Companies House"
      : !words(p, "company_types").includes(lc(i.recipient.company_type ?? ""))
        ? `company type ${i.recipient.company_type ?? "unknown"} isn't a limited company`
        : null,
  uk_sender_identified: (i) =>
    i.message.from_name.trim() === ""
      ? "no sender name"
      : domainOf(i.message.from_address) !== lc(i.sender.sending_domain)
        ? "from address isn't on our sending domain"
        : null,
  uk_trading_disclosures: (i) =>
    i.sender.legal_line.trim() !== "" && i.message.body.includes(i.sender.legal_line)
      ? null
      : "trading disclosures missing",
  uk_cooldown: (i, _p, g) => {
    if (!i.last_contact_at) return null;
    const days = (Date.parse(i.now) - Date.parse(i.last_contact_at)) / 86_400_000;
    return days >= g.cooldown_days
      ? null
      : `contacted ${Math.floor(days)} days ago (cooldown ${g.cooldown_days})`;
  },
  us_postal_address: (i) =>
    i.sender.postal_address && i.message.body.includes(i.sender.postal_address)
      ? null
      : "no valid physical postal address in the email",
  us_header_accurate: (i) =>
    domainOf(i.message.from_address) !== lc(i.sender.sending_domain)
      ? "From isn't on our sending domain"
      : i.message.reply_to && domainOf(i.message.reply_to) !== lc(i.sender.sending_domain)
        ? "Reply-To isn't on our sending domain"
        : null,
  us_subject_not_deceptive: (i) =>
    i.message.first_touch && /^\s*(re|fwd?)\s*:/i.test(i.message.subject)
      ? "a first email can't pretend to be a reply or forward"
      : null,
  us_ad_identified: (i, p) =>
    includesAny(i.message.body, words(p, "phrases")) ? null : "not identified as an advertisement",
  // ---- Outbound Phase 5 (PLAN-outbound.md §6)
  free_mail_blocked: (i, p) =>
    words(p, "domains").map(lc).includes(domainOf(i.recipient.email))
      ? `${domainOf(i.recipient.email)} is a personal mail service`
      : null,
  named_email_corporate: (i, p) => {
    if (!named(i)) return null;
    if (!i.recipient.ch_matched) return "a named address needs a Companies House match";
    if (!words(p, "company_types").includes(lc(i.recipient.company_type ?? "")))
      return `a named address needs a corporate body, not ${i.recipient.company_type ?? "unknown"}`;
    return controlledDomains(i).includes(domainOf(i.recipient.email))
      ? null
      : "a named address must be on a business-controlled domain";
  },
  named_person_verified: (i) => {
    if (!named(i)) return null;
    if (i.recipient.email_verified !== "valid") return "a named address must be verified valid";
    const n = i.named;
    if (!n?.source_id || !n.tool_id || !n.fetched_at) return "a named address needs its provenance";
    return n.lia_ref?.trim() ? null : "a named address needs its LIA reference";
  },
  // ---- Decisions D10 / D11 (Archie, 2026-12-07): uk@3 / us@3
  business_controlled_domain: (i, p) => {
    const d = domainOf(i.recipient.email);
    if (controlledDomains(i).includes(d)) return null;
    if (p.published_free_mail === true && i.recipient.published_by_business === true) return null;
    return `${d} isn't a business-controlled domain (website or own listing)`;
  },
  free_mail_published_only: (i, p) => {
    if (!words(p, "domains").map(lc).includes(domainOf(i.recipient.email))) return null;
    if (i.recipient.published_by_business !== true)
      return "a free-mail address must be the one the business publishes on its own listing";
    return i.recipient.email_verified === "valid"
      ? null
      : "a published free-mail address must be verified valid";
  },
  named_person_switch: (i) => {
    if (!named(i)) return null;
    const n = i.named;
    if (!n?.lia_ref?.trim()) return "named people are off: no LIA reference";
    if (n.notice_status !== 200)
      return "named people are off: the Article 14 notice page isn't live";
    if (i.market !== "UK" || !i.recipient.ch_matched)
      return "a named person needs a UK Companies House-matched corporate subscriber";
    if (i.recipient.recipient_type !== "corporate")
      return "a named person needs a corporate subscriber";
    if (i.recipient.email_verified !== "valid") return "a named address must be verified valid";
    return n.source_id && n.tool_id && n.fetched_at ? null : "a named address needs its provenance";
  },
  // ---- Decision D12 (Archie, 2026-12-07): us@4
  us_named_contact: (i, p) => {
    if (!named(i)) return null; // a role address, or an address the business publishes (business address)
    if (i.recipient.email_verified !== "valid") return "a named address must be verified valid";
    const n = i.named;
    if (!n?.source_id || !n.tool_id || !n.fetched_at || !n.provider)
      return "a named address needs its provenance (source, tool, provider, fetched at)";
    if (!words(p, "people_finder_sources").includes(n.source_id))
      return `a named address must come from a people finder, not ${n.source_id}`;
    if (n.provider_verified !== true)
      return "the people finder didn't check the mailbox (pattern-guessed or unverified)";
    const min = typeof p.min_provider_confidence === "number" ? p.min_provider_confidence : 1;
    return typeof n.confidence === "number" && n.confidence >= min
      ? null
      : `the people finder's confidence ${n.confidence ?? "unknown"} is below ${min}`;
  },
  email_verification_ok: (i) => {
    const v = i.recipient.email_verified ?? null;
    // Catch-all and unknown are never sendable; they are held and counted (PLAN-outbound.md §11 Phase 5).
    return v === null || v === "valid" ? null : `address verified as ${v}`;
  },
};

/** The free-mail list a pack's rules carry (D10 basis). */
const freeMailOf = (rules: ComplianceRuleDef[]) =>
  rules.flatMap((r) =>
    r.check_fn === "free_mail_blocked" || r.check_fn === "free_mail_published_only"
      ? words(r.params, "domains")
      : [],
  );

export function packFor(market: Market, cfg: MarketPacksConfig = loadMarketPacksConfig()) {
  // The newest version of the market's pack applies (outbound Phase 5: uk@2, us@2).
  const pack = cfg.packs
    .filter((p) => p.market === market && p.region === null)
    .sort((a, b) => b.version - a.version)[0];
  if (!pack) throw new Error(`no market pack for ${market}`);
  const rules = pack.compliance_rule_ids.map(
    (id) => cfg.rules.find((r) => r.rule_id === id) as ComplianceRuleDef,
  );
  return { pack, rules, ref: `${pack.pack_id}@${pack.version}` };
}

export function comply(
  input: ComplyInput,
  o: { packs?: MarketPacksConfig; guardrails?: GuardrailsConfig } = {},
): ComplyResult {
  const g = o.guardrails ?? loadGuardrailsConfig();
  const { rules, ref } = packFor(input.market, o.packs);
  const results: RuleResult[] = rules
    .filter((r) => r.channel_id === input.channel_id || r.check_fn === "channel_allowed")
    .map((r) => {
      let reason: string | null;
      try {
        reason = CHECKS[r.check_fn](input, r.params, g);
      } catch (e) {
        reason = `check failed: ${(e as Error).message}`; // fail closed
      }
      return { rule_id: r.rule_id, check_fn: r.check_fn, ok: reason === null, reason };
    });
  const blocked_by = results.filter((r) => !r.ok).map((r) => r.rule_id);
  const allow = blocked_by.length === 0 && results.length > 0;
  return {
    allow,
    pack: ref,
    results,
    blocked_by,
    basis: allow ? basisFor(input, freeMailOf(rules)) : null,
  };
}

/**
 * The checks that read only the recipient, its source and our history with it (not the message or the
 * sender). The comply pre-check (outbound Phase 5) runs these before any report is paid for; the full
 * comply step still runs every rule on the written message.
 */
export const RECIPIENT_CHECKS: readonly CheckFn[] = [
  "suppression_clear",
  "lane_allows_outreach",
  "channel_allowed",
  "contact_source_registered",
  "uk_recipient_type_known",
  "uk_corporate_subscriber_only",
  "uk_corporate_evidence",
  "uk_cooldown",
  "free_mail_blocked",
  "named_email_corporate",
  "named_person_verified",
  "email_verification_ok",
  "business_controlled_domain",
  "free_mail_published_only",
  "named_person_switch",
  "us_named_contact",
];

export type PrecheckInput = Omit<ComplyInput, "message" | "sender">;

/** The recipient-level rules of the market's newest pack (outbound Phase 5: before report@1). */
export function complyPrecheck(
  input: PrecheckInput,
  o: { packs?: MarketPacksConfig; guardrails?: GuardrailsConfig } = {},
): ComplyResult {
  const g = o.guardrails ?? loadGuardrailsConfig();
  const { rules, ref } = packFor(input.market, o.packs);
  // The message and sender are never read by these checks; blanks make that a type fact, not a hope.
  const full: ComplyInput = {
    ...input,
    message: {
      from_name: "",
      from_address: "",
      reply_to: null,
      subject: "",
      body: "",
      first_touch: true,
    },
    sender: { legal_line: "", postal_address: null, sending_domain: "" },
  };
  const results: RuleResult[] = rules
    .filter((r) => RECIPIENT_CHECKS.includes(r.check_fn))
    .filter((r) => r.channel_id === input.channel_id || r.check_fn === "channel_allowed")
    .map((r) => {
      let reason: string | null;
      try {
        reason = CHECKS[r.check_fn](full, r.params, g);
      } catch (e) {
        reason = `check failed: ${(e as Error).message}`;
      }
      return { rule_id: r.rule_id, check_fn: r.check_fn, ok: reason === null, reason };
    });
  const blocked_by = results.filter((r) => !r.ok).map((r) => r.rule_id);
  const allow = blocked_by.length === 0 && results.length > 0;
  return {
    allow,
    pack: ref,
    results,
    blocked_by,
    basis: allow ? basisFor(full, freeMailOf(rules)) : null,
  };
}
