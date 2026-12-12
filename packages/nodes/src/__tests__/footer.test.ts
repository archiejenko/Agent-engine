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
 * Archie's Phase 4b approval: the UK pack's opt-out rule normalises quote marks before matching
 * (uk.opt_out v2, an approved pack change), and the email footer and the Smartlead unsubscribe text both
 * say "…just reply 'stop' or 'no thanks' and I won't contact you again.".
 */
const WORDING =
  "If you'd rather not hear from me again, just reply 'stop' or 'no thanks' and I won't contact you again.";

/** An email that passes every other rule of the market, with `line` as its only opt-out wording. */
function ukEmailWith(line: string, market: "UK" | "US" = "UK") {
  const g = good(market);
  return comply({
    ...g,
    message: {
      ...g.message,
      body: `Hello. This is a commercial message.\n\n${line}\n\n${g.sender.legal_line}\n${g.sender.postal_address ?? ""}`,
    },
  });
}

describe("email footer opt-out wording (Archie, Phase 4b approval)", () => {
  it("uk.opt_out v2: the patterns are unchanged and quote normalisation is the only change", () => {
    const rule = loadMarketPacksConfig().rules.find((r) => r.rule_id === "uk.opt_out");
    expect(rule?.version).toBe(2);
    expect(rule?.params).toEqual({
      patterns: [
        "unsubscribe",
        "opt out",
        "opt-out",
        "no more emails",
        "reply stop",
        'reply "stop"',
      ],
      normalise_quotes: true,
    });
    // us.opt_out v2 (Archie, 2026-12-07): the same patterns and the same normalisation.
    const us = loadMarketPacksConfig().rules.find((r) => r.rule_id === "us.opt_out");
    expect(us?.version).toBe(2);
    expect(us?.params).toEqual(rule?.params);
  });

  it.each([
    ["straight double", '"stop"'],
    ["straight single", "'stop'"],
    ["curly double", "\u201Cstop\u201D"],
    ["curly single", "\u2018stop\u2019"],
  ])("the footer passes the UK opt-out rule with %s quotes (%s)", (_name, quoted) => {
    const line = WORDING.replace("'stop'", quoted);
    expect(line).toContain(quoted);
    const r = ukEmailWith(line);
    expect(r.results.find((x) => x.rule_id === "uk.opt_out")?.ok).toBe(true);
    expect(r.allow).toBe(true);
  });

  it("the UK opt-out rule still refuses a footer with no opt-out wording", () => {
    for (const line of [
      "Thanks for reading, and have a good week.",
      "Reply 'yes' if you'd like to hear more.",
      "\u201CStopping by\u201D was the old name of our newsletter.",
    ]) {
      const r = ukEmailWith(line);
      expect(r.blocked_by).toEqual(["uk.opt_out"]);
      expect(r.results.find((x) => x.rule_id === "uk.opt_out")?.reason).toBe("no way to opt out");
    }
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

  it.each([
    ["straight double", '"stop"'],
    ["straight single", "'stop'"],
    ["curly double", "\u201Cstop\u201D"],
    ["curly single", "\u2018stop\u2019"],
  ])(
    "us.opt_out v2: the footer passes the US opt-out rule with %s quotes (%s)",
    (_name, quoted) => {
      const r = ukEmailWith(WORDING.replace("'stop'", quoted), "US");
      expect(r.results.find((x) => x.rule_id === "us.opt_out")?.ok).toBe(true);
      expect(r.allow).toBe(true);
    },
  );

  it("us.opt_out v2 still refuses a footer with no opt-out wording", () => {
    for (const line of [
      "Thanks for reading, and have a good week.",
      "Reply 'yes' if you'd like to hear more.",
      "\u201CStopping by\u201D was the old name of our newsletter.",
    ]) {
      const r = ukEmailWith(line, "US");
      expect(r.blocked_by).toEqual(["us.opt_out"]);
    }
  });
});
