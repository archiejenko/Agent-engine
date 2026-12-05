import { describe, expect, it } from "vitest";
import {
  ALLOWED_BY_STATE,
  AllocationState,
  BusinessOrigin,
  CampaignAllocation,
  categorySlug,
  cellIdFor,
  MarketCell,
  Origin,
} from "../outbound.ts";

const cell = (o: Partial<MarketCell> = {}): MarketCell => ({
  cell_id: "UK:E08000003:plumber",
  market: "UK",
  region_code: "E08000003",
  region_name: "Manchester",
  maps_category: "Plumber",
  sic_codes: ["43220"],
  naics_codes: [],
  registry_count: 120,
  registry_source: "ch_bulk",
  registry_as_of: "2026-12-01",
  treg_rows: 80,
  treg_with_email: 40,
  coverage: 0.66,
  densities: { no_website: { share: 0.2, n: 16 } },
  ch_match_rate: 0.5,
  corporate_share: 0.4,
  free_mail_share: 0.3,
  sole_trader_share: 0.2,
  offer_fit: { web_build: 16, marketing: 30 },
  priority: 1,
  mapped_at: null,
  cost_gbp: 0.12,
  source_ids: ["treg_local_business"],
  run_id: null,
  synthetic: false,
  ...o,
});

describe("outbound contracts", () => {
  it("cell ids are deterministic from market, region and category", () => {
    expect(categorySlug("Plumber")).toBe("plumber");
    expect(categorySlug("  Hair & Beauty Salon ")).toBe("hair_beauty_salon");
    expect(cellIdFor("US", "12057", "Roofing contractor")).toBe("US:12057:roofing_contractor");
  });

  it("passes: a well-formed cell", () => {
    expect(MarketCell.safeParse(cell()).success).toBe(true);
  });

  it("fails: a cell id that doesn't match its parts, more emails than rows, CH match outside the UK", () => {
    expect(MarketCell.safeParse(cell({ cell_id: "UK:E08000003:electrician" })).success).toBe(false);
    expect(MarketCell.safeParse(cell({ treg_with_email: 81 })).success).toBe(false);
    expect(
      MarketCell.safeParse(
        cell({
          cell_id: "US:12057:plumber",
          market: "US",
          region_code: "12057",
          ch_match_rate: 0.5,
        }),
      ).success,
    ).toBe(false);
  });

  it("origin is never a lane word", () => {
    expect(Origin.options).toEqual(["icp", "signal", "local"]);
    expect(Origin.safeParse("open").success).toBe(false);
    expect(Origin.safeParse("paid_own_use").success).toBe(false);
  });

  it("only approved and queued allocations allow any action; sends need queued or enriched", () => {
    for (const s of AllocationState.options) {
      const allowed = ALLOWED_BY_STATE[s];
      if (!["approved", "queued", "enriched"].includes(s)) expect(allowed).toEqual([]);
    }
    expect(ALLOWED_BY_STATE.approved).not.toContain("send");
    expect(ALLOWED_BY_STATE.approved).not.toContain("write");
  });

  it("fails: an allocation without an approval id", () => {
    const a = {
      opportunity_id: "opp-1",
      version: 1,
      business_id: "gb-ch:01234567",
      cell_id: null,
      origin: "icp",
      state: "approved",
      approval_id: "",
      plan_id: null,
      approved_at: "2026-12-05T10:00:00.000Z",
      updated_at: "2026-12-05T10:00:00.000Z",
      synthetic: false,
    };
    expect(CampaignAllocation.safeParse(a).success).toBe(false);
    expect(CampaignAllocation.safeParse({ ...a, approval_id: "appr-1" }).success).toBe(true);
  });

  it("fails: a business origin with a bad business id", () => {
    const o = {
      business_id: "12345",
      origin: "local",
      source_id: "treg_local_business",
      first_seen_at: "2026-12-05T10:00:00.000Z",
      run_id: null,
      synthetic: false,
    };
    expect(BusinessOrigin.safeParse(o).success).toBe(false);
  });
});
