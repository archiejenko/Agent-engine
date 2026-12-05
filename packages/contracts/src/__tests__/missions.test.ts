import { describe, expect, it } from "vitest";
import {
  AgentAction,
  IndustryCode,
  industryCodeKey,
  MissionBlock,
  naics2022,
  sic2007,
  trackStepOf,
} from "../index.ts";

const base = {
  action_id: "r1:research#0:start",
  at: "2026-11-27T12:00:00.000Z",
  run_id: "r1",
  graph_id: "pb-sme-outreach",
  node_id: "research",
  task_id: "t1",
  mission_id: null,
  mission_kind: null,
  entity_id: "01234567",
  step: "read",
  agent: "Reader",
  phase: "start",
  action: "Reading Acme Dental's website and filings",
  reasons: [],
  quote_ref: null,
  cost_gbp: 0,
  synthetic: false,
  dry_run: true,
} as const;
const reason = (code: string) => ({ code, text: "Short structured reason" });

describe("AgentAction (the live feed)", () => {
  it("a start row carries no reasons", () => {
    expect(AgentAction.safeParse(base).success).toBe(true);
    expect(AgentAction.safeParse({ ...base, reasons: [reason("wrote")] }).success).toBe(false);
  });

  it("an end row carries 2–3 structured reasons, never more", () => {
    const end = { ...base, phase: "end" as const };
    expect(AgentAction.safeParse({ ...end, reasons: [reason("wrote")] }).success).toBe(false);
    expect(
      AgentAction.safeParse({ ...end, reasons: [reason("wrote"), reason("cost")] }).success,
    ).toBe(true);
    expect(
      AgentAction.safeParse({
        ...end,
        reasons: [reason("a"), reason("b"), reason("c"), reason("d")],
      }).success,
    ).toBe(false);
  });

  it("a failure carries 1–3 reasons", () => {
    expect(
      AgentAction.safeParse({ ...base, phase: "fail", reasons: [reason("error")] }).success,
    ).toBe(true);
  });

  it("reasons are codes plus short text, not free-form blobs", () => {
    const end = { ...base, phase: "end" as const };
    expect(
      AgentAction.safeParse({
        ...end,
        reasons: [reason("wrote"), { code: "Not A Code", text: "x" }],
      }).success,
    ).toBe(false);
    expect(
      AgentAction.safeParse({
        ...end,
        reasons: [reason("wrote"), { code: "cost", text: "x".repeat(201) }],
      }).success,
    ).toBe(false);
  });

  it("a mission id needs its kind", () => {
    expect(AgentAction.safeParse({ ...base, mission_id: "m1" }).success).toBe(false);
    expect(
      AgentAction.safeParse({ ...base, mission_id: "m1", mission_kind: "opportunity" }).success,
    ).toBe(true);
  });
});

describe("MissionBlock (the signed mission config)", () => {
  const ok = {
    title: "Fix dental sites in Stockport",
    bet: "Dentists with no booking page will reply to a free demo.",
    targets: { reply_rate: 0.04, reply_to_customer: 1 / 3, max_cost_per_reply_gbp: 25 },
    industry_codes: [sic2007("86230"), naics2022("621210")],
    place_codes: ["E08000007", "12086"],
  };
  it("accepts versioned industry codes and LAD or FIPS places; refuses bad codes or rates", () => {
    expect(MissionBlock.safeParse(ok).success).toBe(true);
    expect(MissionBlock.safeParse({ ...ok, industry_codes: ["86230"] }).success).toBe(false);
    expect(
      MissionBlock.safeParse({
        ...ok,
        industry_codes: [{ system: "naics", version: "2017", code: "621210" }],
      }).success,
    ).toBe(false);
    expect(MissionBlock.safeParse({ ...ok, industry_codes: [naics2022("62121")] }).success).toBe(
      false,
    );
    expect(MissionBlock.safeParse({ ...ok, place_codes: ["Stockport"] }).success).toBe(false);
    expect(
      MissionBlock.safeParse({ ...ok, targets: { ...ok.targets, reply_rate: 4 } }).success,
    ).toBe(false);
  });

  it("stores each code with its system and version", () => {
    expect(industryCodeKey(naics2022("621210"))).toBe("naics:2022:621210");
    expect(IndustryCode.safeParse({ system: "sic", version: "2007", code: "86230" }).success).toBe(
      true,
    );
  });
});

it("contact email and letter are one node on the step track", () => {
  expect(trackStepOf("contact_email")).toBe("contact");
  expect(trackStepOf("contact_letter")).toBe("contact");
  expect(trackStepOf("read")).toBe("read");
});
