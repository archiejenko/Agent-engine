import { OffersConfig } from "@ae/contracts";
import { describe, expect, it } from "vitest";
import { loadOffersConfig } from "./index.ts";

describe("offers config (decision D6)", () => {
  it("passes: the shipped config loads; web_build is the only fulfilment-ready offer", () => {
    const c = loadOffersConfig();
    expect(c.offers.filter((o) => o.fulfilment_ready).map((o) => o.offer_id)).toEqual([
      "web_build",
    ]);
    // Local Falcon rank only for offers that use rank (Archie, 2026-12-05).
    expect(
      c.offers
        .filter((o) => o.uses_rank)
        .map((o) => o.offer_id)
        .sort(),
    ).toEqual(["marketing", "reputation"]);
    expect(c.offers.every((o) => o.assumed)).toBe(true);
  });

  it("fails: a duplicate offer, or a ready offer with no daily cap", () => {
    const c = loadOffersConfig();
    const first = c.offers[0];
    if (!first) throw new Error("no offers");
    expect(OffersConfig.safeParse({ ...c, offers: [...c.offers, first] }).success).toBe(false);
    expect(
      OffersConfig.safeParse({
        ...c,
        offers: [{ ...first, fulfilment_ready: true, daily_fulfilment_cap: 0 }],
      }).success,
    ).toBe(false);
  });
});
