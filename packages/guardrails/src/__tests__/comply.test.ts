import { loadMarketPacksConfig } from "@ae/config";
import type { CheckFn } from "@ae/contracts";
import { describe, expect, it } from "vitest";
import { CHECKS, comply, packFor } from "../comply.ts";
import { ALSO_FAILS, BREAK, good } from "../fixtures.ts";

describe("comply@1: every rule in every pack has a pass and a fail case", () => {
  const cfg = loadMarketPacksConfig();
  for (const market of ["UK", "US"] as const) {
    const { rules, ref } = packFor(market, cfg);

    it(`${ref}: a correct email passes every rule`, () => {
      const r = comply(good(market));
      expect(r.blocked_by).toEqual([]);
      expect(r.allow).toBe(true);
      expect(r.results.length).toBe(rules.length);
    });

    for (const rule of rules)
      it(`${ref} ${rule.rule_id}: blocks exactly when broken`, () => {
        const r = comply(BREAK[rule.check_fn](good(market)));
        expect(r.allow).toBe(false);
        expect(r.blocked_by).toContain(rule.rule_id);
        // The break is targeted: no other rule fails, except where one implies another (an unknown
        // recipient type also isn't a known corporate subscriber: both fail closed).
        const implied = ALSO_FAILS[rule.check_fn] ?? [];
        expect(
          r.blocked_by.filter((id) => id !== rule.rule_id && !implied.some((x) => id.endsWith(x))),
        ).toEqual([]);
      });
  }

  it("every check function is used by at least one rule", () => {
    const used = new Set(cfg.rules.map((r) => r.check_fn));
    expect(Object.keys(CHECKS).filter((k) => !used.has(k as CheckFn))).toEqual([]);
  });

  it("UK: sole traders and partnerships are blocked; unknown recipient type is blocked (fail closed)", () => {
    for (const t of ["sole_trader", "partnership", "unknown"] as const)
      expect(
        comply({ ...good("UK"), recipient: { ...good("UK").recipient, recipient_type: t } }).allow,
      ).toBe(false);
  });

  it("paid_own_use data may feed our own send; licensed never", () => {
    expect(comply({ ...good("UK"), lane: "paid_own_use" }).allow).toBe(true);
    expect(comply({ ...good("UK"), lane: "licensed" }).allow).toBe(false);
  });

  it("no AI voice or SMS channel passes in either market", () => {
    for (const m of ["UK", "US"] as const)
      for (const ch of ["ai_voice", "sms", "phone"])
        expect(comply({ ...good(m), channel_id: ch }).blocked_by).toContain(
          `${m.toLowerCase()}.channel`,
        );
  });

  it("every rule says it hasn't been checked against its source yet (until the legal check)", () => {
    expect(
      cfg.rules.every((r) => r.checked_against_source === false && r.checked_at === null),
    ).toBe(true);
  });
});
