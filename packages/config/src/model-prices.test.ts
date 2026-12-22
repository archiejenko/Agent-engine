import { describe, expect, it } from "vitest";
import { loadModelsConfig } from "./index.ts";
import modelsJson from "./models.json" with { type: "json" };

/** Prices read 2026-12-22: platform.claude.com/docs/en/about-claude/pricing and aistudio.google.com/docs/pricing. */
describe("model prices (models.json)", () => {
  const before = loadModelsConfig(undefined, new Date("2026-12-31T23:59:59Z"));
  const after = loadModelsConfig(undefined, new Date("2027-01-01T00:00:00Z"));

  it("Gemini 3.8 Flash doubles on 1 Jan 2027, with its source URL", () => {
    expect(before.prices["gemini-3.8-flash"]).toMatchObject({
      input_usd_per_mtok: 0.75,
      output_usd_per_mtok: 3.75,
      cache_read_usd_per_mtok: 0.075,
    });
    expect(after.prices["gemini-3.8-flash"]).toMatchObject({
      input_usd_per_mtok: 1.5,
      output_usd_per_mtok: 7.5,
      cache_read_usd_per_mtok: 0.15,
    });
    expect(after.prices["gemini-3.8-flash"]?.scheduled ?? []).toEqual([]);
    const raw = modelsJson.prices["gemini-3.8-flash"].scheduled[0];
    expect(raw?.source).toBe("https://aistudio.google.com/docs/pricing");
  });

  it("a scheduled price stamps the price table version, so cost events say which prices they used", () => {
    expect(before.price_table_version).toBe(modelsJson.price_table_version);
    expect(after.price_table_version).toBe(`${modelsJson.price_table_version}+2027-01-01`);
    // Every other model is untouched by the change.
    expect(after.prices["claude-opus-5-5"]).toEqual(before.prices["claude-opus-5-5"]);
  });

  it("the missing cache prices are filled in", () => {
    expect(before.prices["claude-haiku-5-5"]).toMatchObject({
      cache_write_5m_usd_per_mtok: 0.125,
      cache_write_1h_usd_per_mtok: 0.2,
      long_context: { cache_write_5m_usd_per_mtok: 0.625, cache_write_1h_usd_per_mtok: 1 },
    });
    expect(before.prices["gemini-4-carbon"]?.cache_read_usd_per_mtok).toBe(0.2);
  });

  it("the USD→GBP rate stays as it was and is labelled assumed until Archie confirms it", () => {
    expect(before.usd_to_gbp).toBe(0.79);
    expect(before.usd_to_gbp_assumed).toBe(true);
    expect(before.usd_to_gbp_note).toMatch(/ASSUMED.*Archie/);
  });
});
