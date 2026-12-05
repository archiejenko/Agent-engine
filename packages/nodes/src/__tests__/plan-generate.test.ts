import { loadDecisionsConfig, loadInfraConfig } from "@ae/config";
import type { PlanCampaign } from "@ae/contracts";
import { allocateForTest, decide, expireDecisions } from "@ae/infra";
import type { CellMember, Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { CAPACITY_TYPE, PLAN_TYPE, planGenerate } from "../plan-generate.ts";

/**
 * Outbound Phase 3 (PLAN-outbound.md §9): the plan generator and Archie's answer to it. Every figure is
 * hand-computed below from the config (plan.json, offers.json, allocator.json prior Beta(1,299)).
 */

const cfg = loadInfraConfig();
const dcfg = loadDecisionsConfig();
const NOW = new Date("2026-12-06T09:00:00Z");
const deps = (storage: Storage, now = NOW) => ({ storage, cfg, dcfg, now: () => now });

const BOLTON = "UK:E08000001:plumber";
const BURY = "UK:E08000002:plumber";

const member = (cell: string, id: string, m: Partial<CellMember> = {}): CellMember => ({
  cell_id: cell,
  business_id: id,
  market: "UK",
  placed_by: "lad:test",
  registry_match: true,
  recipient_type: "corporate",
  rating: 4.6,
  review_count: 40,
  has_website: false,
  domain: null,
  has_email: true,
  free_mail: false,
  claimed: null,
  business_status: "OPERATIONAL",
  first_run_id: "r1",
  last_run_id: "r1",
  first_seen_at: "2026-12-05T10:00:00.000Z",
  last_seen_at: "2026-12-05T10:00:00.000Z",
  synthetic: false,
  ...m,
});

const ch = (n: number) => `gb-ch:${String(n).padStart(8, "0")}`;

/**
 * Bolton: 10 eligible (no website, company email, matched) + 2 free-mail + 1 unmatched sole trader +
 * 3 with a website (don't fit web_build) = 16 rows. Bury: 4 eligible.
 */
async function seed(o: { boltonRows?: number } = {}) {
  const s = await openSqliteStorage(":memory:");
  const defs = [
    { cell_id: BOLTON, region_code: "E08000001", region_name: "Bolton" },
    { cell_id: BURY, region_code: "E08000002", region_name: "Bury" },
  ].map((d) => ({
    ...d,
    market: "UK" as const,
    maps_category: "Plumber",
    sic_codes: ["43220"],
    naics_codes: ["238220"],
  }));
  await s.cells.define(defs);
  const members: CellMember[] = [];
  for (let i = 1; i <= 10; i++) members.push(member(BOLTON, ch(i)));
  members.push(
    member(BOLTON, ch(11), { free_mail: true }),
    member(BOLTON, ch(12), { free_mail: true }),
  );
  members.push(
    member(BOLTON, "bz:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", {
      registry_match: false,
      recipient_type: "sole_trader",
    }),
  );
  for (let i = 13; i <= 15; i++)
    members.push(member(BOLTON, ch(i), { has_website: true, domain: `x${i}.co.uk` }));
  for (let i = 21; i <= 24; i++) members.push(member(BURY, ch(i)));
  await s.vault.businesses.putMany(
    members.map((m) => ({
      business_id: m.business_id,
      name: `Business ${m.business_id}`,
      name_normalised: `BUSINESS ${m.business_id}`,
      market: "UK" as const,
      region: null,
      status: null,
      company_type: null,
      industry_code: null,
      size_band: null,
      primary_domain: m.domain,
      merged_into: null,
      source_run_id: "r1",
    })) as never,
  );
  await s.cellMembers.upsertMany(members);
  for (const [cell, rows, fit] of [
    [BOLTON, o.boltonRows ?? 16, 13],
    [BURY, 4, 4],
  ] as const)
    await s.cells.applyMeasurement({
      cell_id: cell,
      treg_rows: rows,
      treg_with_email: rows,
      densities: { no_website: { share: 0.8, n: rows } },
      ch_match_rate: 0.9,
      corporate_share: 0.9,
      free_mail_share: 0.1,
      sole_trader_share: 0.1,
      offer_fit: { web_build: fit },
      mapped_at: "2026-12-05T10:00:00Z",
      run_cost_gbp: 0.02,
      source_ids: ["treg_local_business"],
      run_id: "r1",
      synthetic: false,
    });
  return s;
}

const spent = async (s: Storage) => ({
  allocations: (await s.campaignAllocations.taken()).size,
  owner_approvals: (await s.ownerApprovals.list(1000)).length,
});

describe("plan_generate@1 ranking", () => {
  it("passes: reproduces the hand-computed fixture", async () => {
    const s = await seed();
    const r = await planGenerate(s, { now: NOW });
    expect(r.reason).toBe("proposed");
    expect(r.campaigns).toHaveLength(1);
    const c = r.campaigns[0] as PlanCampaign;
    // P(paid) = 1/300; unit value = £149 − £40 = £109; cost per lead (web_build, no rank) =
    // 0.005 + 0.0063 + 0.012 + 0.03 + 0.001 = £0.0543.
    expect(c.cost.per_lead_gbp).toBe(0.0543);
    expect(c.expected.p_paid).toBe(0.0033);
    // Bolton: 10 eligible → 10 × 109/300 − 10 × 0.0543 = 3.0903 → £3.09.
    // Bury: 4 eligible → 4 × 109/300 − 4 × 0.0543 = 1.2361 → £1.24.
    expect(c.cells.map((x) => [x.cell_id, x.eligible, x.allocated, x.margin_gbp])).toEqual([
      [BOLTON, 10, 10, 3.09],
      [BURY, 4, 4, 1.24],
    ]);
    // Free-mail, sole trader and website-holding members are never allocated to a cold email.
    expect(c.business_ids).toEqual([
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(ch),
      ...[21, 22, 23, 24].map(ch),
    ]);
    expect(c.allocation).toBe(14);
    expect(c.cost.total_gbp).toBe(0.76); // 14 × 0.0543 = 0.7602
    expect(c.expected.margin_gbp).toBe(4.33); // 14 × 109/300 − 0.7602 = 4.3265
    expect(c.cells[0]?.burn_share).toBe(0.625); // 10 of 16 mapped rows
    expect(c.stage_gate.sends).toBe(200);
    expect(c.assumed).toBe(true);
    // One plan card with the campaign inside, safe default reject; nothing allocated yet.
    expect(r.decision?.type).toBe(PLAN_TYPE);
    expect(r.decision?.safe_default).toBe("reject");
    expect((await s.campaignAllocations.taken()).size).toBe(0);
  });

  it("passes: deterministic and idempotent (same inputs, same plan, one card)", async () => {
    const a = await planGenerate(await seed(), { now: NOW });
    const b = await planGenerate(await seed(), { now: NOW });
    expect(a.plan_id).toBe(b.plan_id);
    expect(a.campaigns).toEqual(b.campaigns);
    const s = await seed();
    const first = await planGenerate(s, { now: NOW });
    const again = await planGenerate(s, { now: NOW });
    expect(again.decision?.id).toBe(first.decision?.id);
    expect(await s.decisions.list({ type: PLAN_TYPE, limit: 10 })).toHaveLength(1);
  });

  it("fails: no ready offer fits, so nothing is proposed", async () => {
    const s = await openSqliteStorage(":memory:");
    const r = await planGenerate(s, { now: NOW });
    expect(r.plan_id).toBeNull();
    expect(r.decision).toBeNull();
  });

  it("passes: a capacity card opens when the inboxes can't carry the sends (record-only)", async () => {
    const s = await seed();
    const r = await planGenerate(s, { now: NOW });
    expect(r.capacity?.type).toBe(CAPACITY_TYPE);
    expect(r.capacity?.safe_default).toBe("not_now");
    await decide(deps(s), r.capacity?.id as string, "noted", "archie");
    expect((await s.campaignAllocations.taken()).size).toBe(0);
  });
});

describe("Archie's answer to the plan", () => {
  it("passes: approve allocates exactly the listed businesses with the owner approval", async () => {
    const s = await seed();
    const r = await planGenerate(s, { now: NOW });
    const x = await decide(deps(s), r.decision?.id as string, "approve", "archie");
    const c = r.campaigns[0] as PlanCampaign;
    const rows = await s.campaignAllocations.forOpportunity(`opp_${c.campaign_id}`);
    expect(rows.map((a) => a.business_id)).toEqual([...c.business_ids].sort());
    expect(rows.every((a) => a.approval_id === x.approval_id && a.state === "approved")).toBe(true);
    const opp = await s.portfolio.opportunities.get(`opp_${c.campaign_id}`, 1);
    expect(opp?.status).toBe("approved");
    expect(opp?.approval_id).toBe(x.approval_id);
    expect((await s.plans.get(r.plan_id as string))?.status).toBe("decided");
    // Allocated businesses aren't proposed again.
    const next = await planGenerate(s, { now: NOW });
    expect(next.campaigns).toHaveLength(0);
  });

  it("passes: an edit narrows a campaign and makes it version 2; left-out campaigns are rejections", async () => {
    const s = await seed();
    const r = await planGenerate(s, { now: NOW });
    const c = r.campaigns[0] as PlanCampaign;
    await decide(deps(s), r.decision?.id as string, "approve", "archie", {
      edited_text: JSON.stringify({
        campaigns: { [c.campaign_id]: { drop_cells: [BURY], allocation: 6 } },
      }),
    });
    const rows = await s.campaignAllocations.forOpportunity(`opp_${c.campaign_id}`);
    expect(rows).toHaveLength(6);
    expect(rows.every((a) => a.version === 2 && a.cell_id === BOLTON)).toBe(true);
    const v2 = (await s.plans.get(r.plan_id as string))?.campaigns[0] as PlanCampaign;
    expect(v2.version).toBe(2);
    expect(v2.edited?.changes).toEqual([`dropped ${BURY}`, "allocation 10 → 6"]);
  });

  it("fails: an edit that widens a campaign is refused and nothing is allocated", async () => {
    const s = await seed();
    const r = await planGenerate(s, { now: NOW });
    const c = r.campaigns[0] as PlanCampaign;
    await expect(
      decide(deps(s), r.decision?.id as string, "approve", "archie", {
        edited_text: JSON.stringify({ campaigns: { [c.campaign_id]: { allocation: 500 } } }),
      }),
    ).rejects.toThrow(/at most 14/);
    expect((await s.campaignAllocations.taken()).size).toBe(0);
  });

  it("passes: leaving a campaign out allocates nothing for it and records its cells as rejected", async () => {
    const s = await seed();
    const r = await planGenerate(s, { now: NOW });
    const c = r.campaigns[0] as PlanCampaign;
    await decide(deps(s), r.decision?.id as string, "approve", "archie", {
      exclude: [c.campaign_id],
    });
    expect((await s.campaignAllocations.taken()).size).toBe(0);
    expect(await s.rejections.since(BOLTON, "web_build", "2026-01-01")).toHaveLength(1);
  });
});

describe("a rejected cell × offer waits 30 days unless its data changes", () => {
  it("passes: rejected cells aren't re-proposed within 30 days", async () => {
    const s = await seed();
    const r = await planGenerate(s, { now: NOW });
    await decide(deps(s), r.decision?.id as string, "reject", "archie");
    expect((await s.plans.get(r.plan_id as string))?.status).toBe("decided");
    const in29 = await planGenerate(s, { now: new Date(NOW.getTime() + 29 * 86_400_000) });
    expect(in29.campaigns).toHaveLength(0);
    const in31 = await planGenerate(s, { now: new Date(NOW.getTime() + 31 * 86_400_000) });
    expect(in31.campaigns).toHaveLength(1);
  });

  it("passes: a changed data hash brings the cell back inside the 30 days", async () => {
    const s = await seed();
    const r = await planGenerate(s, { now: NOW });
    await decide(deps(s), r.decision?.id as string, "reject", "archie");
    // Bolton is re-mapped with different figures: its hash changes, Bury's doesn't.
    await s.cells.applyMeasurement({
      cell_id: BOLTON,
      treg_rows: 18,
      treg_with_email: 18,
      densities: { no_website: { share: 0.7, n: 18 } },
      ch_match_rate: 0.9,
      corporate_share: 0.9,
      free_mail_share: 0.1,
      sole_trader_share: 0.1,
      offer_fit: { web_build: 13 },
      mapped_at: "2026-12-08T10:00:00Z",
      run_cost_gbp: 0.02,
      source_ids: ["treg_local_business"],
      run_id: "r2",
      synthetic: false,
    });
    const next = await planGenerate(s, { now: new Date(NOW.getTime() + 3 * 86_400_000) });
    expect(next.campaigns.flatMap((c) => c.cells.map((x) => x.cell_id))).toEqual([BOLTON]);
  });
});

describe("the safe default spends nothing (rule 19)", () => {
  it("passes: an unanswered plan allocates nothing, spends nothing and isn't a rejection", async () => {
    const s = await seed();
    const r = await planGenerate(s, { now: NOW });
    const later = new Date(NOW.getTime() + 8 * 86_400_000);
    expect(await expireDecisions(deps(s, later))).toBeGreaterThanOrEqual(1);
    const x = await s.decisions.get(r.decision?.id as string);
    expect(x?.status).toBe("defaulted");
    expect(x?.chosen_option).toBe("reject");
    expect(x?.approval_id ?? null).toBeNull();
    expect(await spent(s)).toEqual({ allocations: 0, owner_approvals: 0 });
    expect(await s.portfolio.opportunities.latest()).toHaveLength(0);
    expect((await s.plans.get(r.plan_id as string))?.status).toBe("defaulted");
    // Not Archie's rejection: the cells may come straight back.
    expect(await s.rejections.since(BOLTON, "web_build", "2026-01-01")).toHaveLength(0);
    expect((await planGenerate(s, { now: later })).campaigns).toHaveLength(1);
  });
});

describe("the arms cap", () => {
  const live = async (s: Storage, n: number) => {
    for (let i = 0; i < n; i++)
      await allocateForTest(s, cfg, [ch(900 + i)], { campaign: `arms_${i}`, synthetic: false });
  };

  it("passes: with five arms live, only the best cell is proposed", async () => {
    const s = await seed();
    await live(s, 5);
    const r = await planGenerate(s, { now: NOW });
    expect(r.campaigns.flatMap((c) => c.cells.map((x) => x.cell_id))).toEqual([BOLTON]);
  });

  it("fails: nothing is proposed once six arms are live", async () => {
    const s = await seed();
    await live(s, 6);
    const r = await planGenerate(s, { now: NOW });
    expect(r.campaigns).toHaveLength(0);
    expect(r.reason).toMatch(/arms cap \(6\) is full/);
  });
});
