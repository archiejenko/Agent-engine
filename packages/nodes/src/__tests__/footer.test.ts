import {
  loadInfraConfig,
  loadMarketPacksConfig,
  loadSmartleadConfig,
  tradingDisclosure,
} from "@ae/config";
import { comply, packFor } from "@ae/guardrails";
import { good } from "@ae/guardrails/fixtures";
import { composeEmail } from "@ae/infra";
import { describe, expect, it } from "vitest";

/**
 * Archie's Phase 4 approval, item 1: the email footer and the Smartlead unsubscribe text both say
 * "…just reply "stop" or "no thanks" and we won't contact you again.", and both pass the UK pack's
 * opt-out rule, with the pack itself left exactly as it was.
 */
const WORDING =
  'If you\'d rather not hear from me again, just reply "stop" or "no thanks" and we won\'t contact you again.';

describe("email footer opt-out wording (Archie, Phase 4 approval)", () => {
  it("the UK pack's opt-out patterns are unchanged", () => {
    const rule = loadMarketPacksConfig().rules.find((r) => r.rule_id === "uk.opt_out");
    expect(rule?.params).toEqual({
      patterns: [
        "unsubscribe",
        "opt out",
        "opt-out",
        "no more emails",
        "reply stop",
        'reply "stop"',
      ],
    });
  });

  it("the footer and the Smartlead text carry Archie's wording", () => {
    expect(loadInfraConfig().sender.opt_out_text).toBe(WORDING);
    expect(loadSmartleadConfig().campaign_template.unsubscribe_text).toBe(WORDING);
  });

  it("an email with the real footer passes every UK comply rule", () => {
    const cfg = structuredClone(loadInfraConfig());
    cfg.sender.legal.company_number = "12345678";
    cfg.sender.legal.registered_office = "1 Test Street, Manchester";
    const f = good("UK");
    // Exactly what the opportunity binding sends to comply: the real sender's legal line and address.
    const g = {
      ...f,
      sender: {
        ...f.sender,
        legal_line: tradingDisclosure(cfg.sender),
        postal_address: cfg.sender.address,
      },
    };
    // The fixture's own opt-out line is removed, so only the composed footer can satisfy the rule.
    const body = composeEmail("Hello. This is a commercial message from EJTECH.", cfg);
    const r = comply({ ...g, message: { ...g.message, body } });
    expect(r.blocked_by).toEqual([]);
    expect(r.allow).toBe(true);
    // Without the footer line, the same email is blocked by uk.opt_out (the check is real).
    const bare = body.replace(cfg.sender.opt_out_text, "");
    expect(comply({ ...g, message: { ...g.message, body: bare } }).blocked_by).toEqual([
      "uk.opt_out",
    ]);
  });

  it("the Smartlead unsubscribe text passes the UK opt-out rule on its own", () => {
    const { rules } = packFor("UK");
    const optOut = rules.find((r) => r.rule_id === "uk.opt_out");
    expect(optOut).toBeDefined();
    const text = loadSmartleadConfig().campaign_template.unsubscribe_text;
    const g = good("UK");
    const r = comply({
      ...g,
      message: { ...g.message, body: `Hello.\n\n${text}\n\n${g.sender.legal_line}` },
    });
    expect(r.results.find((x) => x.rule_id === "uk.opt_out")?.ok).toBe(true);
  });
});
