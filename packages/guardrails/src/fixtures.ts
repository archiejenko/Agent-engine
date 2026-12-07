import type { BreakerKind, CheckFn, Market } from "@ae/contracts";
import type { GuardEvent } from "./breakers.ts";
import type { ComplyInput } from "./comply.ts";

/**
 * Shared fixtures for the guardrail tests and the v4 Phase 2 gate: a send that passes every rule, the
 * smallest break for each check, and a stream just over and just under each breaker's line.
 */
export const NOW = "2026-11-28T12:00:00.000Z";
export const LEGAL =
  "EJTECH Ltd. Registered in England and Wales, company number 12345678. Registered office: 1 Example St, Manchester M1 1AA.";
export const POSTAL = "EJTECH Ltd, 100 Example Ave, Miami FL 33101";

/** A send that passes every rule in its market's pack. */
export function good(market: Market): ComplyInput {
  return {
    market,
    channel_id: "cold_email",
    lane: "open",
    recipient: {
      email: "info@sample.example",
      recipient_type: "corporate",
      company_type: "ltd",
      ch_matched: true,
      // D10: the address is on the business's website domain (business-controlled).
      business_domain: "sample.example",
    },
    contact_source: { source_id: "company_website", registered: true, harvested: false },
    message: {
      from_name: "Archie at EJTECH",
      from_address: "archie@mail.ejtech.example",
      reply_to: "archie@mail.ejtech.example",
      subject: "A faster website for Sample Ltd",
      body: `Hello. This is a commercial message from EJTECH.\n\nTo opt out, reply "stop" and we'll never email you again.\n\n${LEGAL}\n${POSTAL}`,
      first_touch: true,
    },
    sender: { legal_line: LEGAL, postal_address: POSTAL, sending_domain: "mail.ejtech.example" },
    suppressed: false,
    last_contact_at: null,
    now: NOW,
  };
}

/** For each check: the smallest change that should make exactly that check fail. */
export const BREAK: Record<CheckFn, (i: ComplyInput) => ComplyInput> = {
  suppression_clear: (i) => ({ ...i, suppressed: true }),
  lane_allows_outreach: (i) => ({ ...i, lane: "licensed" }),
  channel_allowed: (i) => ({ ...i, channel_id: "ai_voice" }),
  contact_source_registered: (i) => ({
    ...i,
    contact_source: { ...i.contact_source, harvested: true },
  }),
  truthful_labelling: (i) => ({
    ...i,
    message: { ...i.message, subject: "Quick survey about your website" },
  }),
  opt_out_present: (i) => ({
    ...i,
    message: { ...i.message, body: i.message.body.replace(/To opt out[^\n]*\n/, "") },
  }),
  uk_recipient_type_known: (i) => ({
    ...i,
    recipient: { ...i.recipient, recipient_type: "unknown" },
  }),
  uk_corporate_subscriber_only: (i) => ({
    ...i,
    recipient: { ...i.recipient, recipient_type: "sole_trader" },
  }),
  uk_corporate_evidence: (i) => ({ ...i, recipient: { ...i.recipient, ch_matched: false } }),
  uk_sender_identified: (i) => ({ ...i, message: { ...i.message, from_name: " " } }),
  uk_trading_disclosures: (i) => ({
    ...i,
    message: { ...i.message, body: i.message.body.replace(LEGAL, "") },
  }),
  uk_cooldown: (i) => ({ ...i, last_contact_at: "2026-10-01T00:00:00.000Z" }),
  us_postal_address: (i) => ({
    ...i,
    message: { ...i.message, body: i.message.body.replace(POSTAL, "") },
  }),
  us_header_accurate: (i) => ({
    ...i,
    message: { ...i.message, reply_to: "archie@gmail.example" },
  }),
  us_subject_not_deceptive: (i) => ({
    ...i,
    message: { ...i.message, subject: "Re: your website" },
  }),
  free_mail_blocked: (i) => ({
    ...i,
    recipient: { ...i.recipient, email: "sample.ltd@gmail.com" },
  }),
  // Breaks are applied to a named send (goodNamed) for these two; a role address never trips them.
  named_email_corporate: (i) => ({
    ...goodNamed(i.market),
    recipient: { ...goodNamed(i.market).recipient, business_domain: "another.example" },
  }),
  named_person_verified: (i) => ({
    ...goodNamed(i.market),
    named: { ...(goodNamed(i.market).named as NonNullable<ComplyInput["named"]>), lia_ref: "" },
  }),
  // D10 / D11 (uk@3, us@3)
  business_controlled_domain: (i) => ({
    ...i,
    recipient: { ...i.recipient, email: "info@elsewhere.example" },
  }),
  free_mail_published_only: (i) => ({
    ...i,
    recipient: { ...i.recipient, email: "sample.ltd@gmail.com", published_by_business: false },
  }),
  named_person_switch: (i) => ({
    ...goodNamed(i.market),
    named: {
      ...(goodNamed(i.market).named as NonNullable<ComplyInput["named"]>),
      notice_status: null,
    },
  }),
  // D12 (us@4): a pattern-guessed finder result (the provider didn't check the mailbox).
  us_named_contact: (i) => ({
    ...goodNamed(i.market),
    named: {
      ...(goodNamed(i.market).named as NonNullable<ComplyInput["named"]>),
      provider_verified: false,
    },
  }),
  email_verification_ok: (i) => ({
    ...i,
    recipient: { ...i.recipient, email_verified: "catchall" },
  }),
  us_ad_identified: (i) => ({
    ...i,
    message: {
      ...i.message,
      body: i.message.body.replace(
        "This is a commercial message from EJTECH.",
        "Hello from EJTECH.",
      ),
    },
  }),
};

/** A named person's address that passes every named-person rule (outbound Phase 5). */
export function goodNamed(market: Market): ComplyInput {
  const g = good(market);
  return {
    ...g,
    recipient: {
      ...g.recipient,
      email: "jane.smith@sample.example",
      kind: "named_person",
      email_verified: "valid",
      business_domain: "sample.example",
    },
    named: {
      source_id: "treg_people",
      tool_id: "people_email_find",
      fetched_at: NOW,
      lia_ref: "LIA-2026-01",
      // D11: the Article 14 notice page answered 200.
      notice_status: 200,
      // D12: the finder that served it, its confidence and that it checked the mailbox.
      provider: "tomba",
      confidence: 0.95,
      provider_verified: true,
    },
  };
}

/**
 * Rules that fail together by design: an unknown recipient type isn't a corporate subscriber; a
 * free-mail or off-domain address isn't on a business-controlled domain (D10); and an off-domain or
 * LIA-less named address also trips the UK named-person switch (D11). (us@4 has neither named rule: D12.)
 */
export const ALSO_FAILS: Partial<Record<CheckFn, string[]>> = {
  uk_recipient_type_known: [".corporate_only"],
  free_mail_blocked: [".controlled_domain"],
  free_mail_published_only: [".controlled_domain"],
  named_email_corporate: [".controlled_domain", ".named_switch"],
  named_person_verified: [".named_switch"],
};

const OPP = "opp_test@1";
const minutesAgo = (m: number) => new Date(Date.parse(NOW) - m * 60_000).toISOString();

const sends = (
  n: number,
  extra: Partial<Extract<GuardEvent, { kind: "send" }>> = {},
): GuardEvent[] =>
  Array.from({ length: n }, (_, i) => ({
    kind: "send" as const,
    opportunity: OPP,
    inbox_id: "inbox_a",
    domain: "mail.ejtech.example",
    at: minutesAgo(600 - i),
    ...extra,
  }));

/** For each breaker: a stream just over its line, and one just under (which must not trip). */
export const STREAMS: Record<BreakerKind, { over: GuardEvent[]; under: GuardEvent[] }> = {
  bounce_spike: {
    over: [
      ...sends(100),
      ...Array.from({ length: 4 }, () => ({
        kind: "bounce" as const,
        opportunity: OPP,
        inbox_id: "inbox_a",
        domain: "mail.ejtech.example",
        hard: true,
        at: minutesAgo(200),
      })),
    ],
    under: [
      ...sends(100),
      ...Array.from({ length: 3 }, () => ({
        kind: "bounce" as const,
        opportunity: OPP,
        inbox_id: "inbox_a",
        domain: "mail.ejtech.example",
        hard: true,
        at: minutesAgo(200),
      })),
    ],
  },
  complaint_rate: {
    over: [
      ...sends(1000),
      { kind: "complaint", opportunity: OPP, domain: "mail.ejtech.example", at: minutesAgo(10) },
    ],
    under: [
      ...sends(1300),
      { kind: "complaint", opportunity: OPP, domain: "mail.ejtech.example", at: minutesAgo(10) },
    ],
  },
  opt_out_spike: {
    over: [
      ...sends(100),
      ...Array.from({ length: 4 }, () => ({
        kind: "opt_out" as const,
        opportunity: OPP,
        at: minutesAgo(5),
      })),
    ],
    under: [
      ...sends(100),
      ...Array.from({ length: 3 }, () => ({
        kind: "opt_out" as const,
        opportunity: OPP,
        at: minutesAgo(5),
      })),
    ],
  },
  spend_overrun: {
    over: [
      {
        kind: "spend",
        opportunity: OPP,
        stage: "smoke_test",
        stage_spent_gbp: 25.01,
        stage_cap_gbp: 25,
        day_spent_gbp: 5,
        day_forecast_gbp: 10,
        at: NOW,
      },
    ],
    under: [
      {
        kind: "spend",
        opportunity: OPP,
        stage: "smoke_test",
        stage_spent_gbp: 25,
        stage_cap_gbp: 25,
        day_spent_gbp: 12,
        day_forecast_gbp: 10,
        at: NOW,
      },
    ],
  },
  schema_drift: {
    over: [{ kind: "fetch_batch", source_id: "the_gazette", records: 100, invalid: 6, at: NOW }],
    under: [{ kind: "fetch_batch", source_id: "the_gazette", records: 100, invalid: 5, at: NOW }],
  },
  verifier_collapse: {
    over: Array.from({ length: 20 }, (_, i) => ({
      kind: "verify" as const,
      opportunity: OPP,
      node_id: "write_message",
      passed: i >= 5,
      at: NOW,
    })),
    under: Array.from({ length: 20 }, (_, i) => ({
      kind: "verify" as const,
      opportunity: OPP,
      node_id: "write_message",
      passed: i >= 4,
      at: NOW,
    })),
  },
  inbox_daily_limit: {
    over: [{ kind: "inbox_count", inbox_id: "inbox_a", sent_today: 10, limit: 10, at: NOW }],
    under: [{ kind: "inbox_count", inbox_id: "inbox_a", sent_today: 9, limit: 10, at: NOW }],
  },
};
