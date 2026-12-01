import { loadPortfolioConfig } from "@ae/config";
import {
  type AgentAction,
  type Mission,
  naics2022,
  type OpportunityRow,
  sic2007,
} from "@ae/contracts";
import type { SqlStorage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import {
  actionLine,
  endReasons,
  failReasons,
  listMissions,
  missionDay,
  recordAgentAction,
  refuseAction,
  sectorOfCodes,
  statusTag,
} from "../index.ts";

const NOW = new Date("2026-11-27T12:00:00.000Z");
const at = (iso: string) => new Date(iso).toISOString();

const row = (over: Partial<AgentAction>): AgentAction => ({
  action_id: "x",
  at: at("2026-11-27T11:59:00Z"),
  run_id: "r1",
  graph_id: "pb-sme-outreach",
  node_id: "research",
  task_id: "t1",
  mission_id: "opp_dental_stockport",
  mission_kind: "opportunity",
  entity_id: "00000001",
  step: "read",
  agent: "Reader",
  phase: "end",
  action: "Reading Acme's website and filings",
  reasons: [
    { code: "wrote", text: "Produced company brief" },
    { code: "cost", text: "Cost £0.004 (dry run)" },
  ],
  quote_ref: null,
  cost_gbp: 0,
  synthetic: false,
  dry_run: true,
  ...over,
});

/**
 * A fixed world, every figure worked out by hand:
 * - one running opportunity (Dental, Stockport) with stages capped £25 + £75 = £100, first entered
 *   2026-11-20 → day 8 on 2026-11-27;
 * - real spend £12.50 (research £4.50 + send £8.00) and £3 dry-run spend (shown apart);
 * - read done for 3 companies (one twice), email contact done for 2, one read still running now;
 * - £0 revenue, one open decision about it → tag "needs you".
 */
async function world() {
  const s = (await openSqliteStorage(":memory:")) as SqlStorage;
  const p = loadPortfolioConfig();
  await s.portfolio.routes.sync(p.routes);
  await s.portfolio.channels.sync(p.channels);
  await s.portfolio.problems.putMany([
    {
      problem_id: "prb_dental_booking",
      industry_code: "health",
      function: "sales",
      problem_slug: "no_online_booking",
      statement: "Dentists lose new patients because they can't book online.",
      evidence_fact_ids: [],
      evidence_strength: 0.4,
      status: "evidenced",
      markets_seen: ["UK"],
      seed_hypothesis_ids: [],
      source: "test",
      synthetic: false,
    },
  ]);
  await s.portfolio.segments.put({
    segment_id: "seg_dental_gm",
    market: "UK",
    region: "ENG",
    industry_code: "health",
    size_band: null,
    filters: { sic_codes: ["86230"] },
    est_population: 120,
    population_source: "test",
    as_of: at("2026-11-20T00:00:00Z"),
    synthetic: false,
  });
  await s.portfolio.opportunities.add({
    opportunity_id: "opp_dental_stockport",
    version: 1,
    problem_id: "prb_dental_booking",
    segment_id: "seg_dental_gm",
    route_id: "service_retainer",
    channel_id: "cold_email",
    market: "UK",
    region: "ENG",
    stage: "distribute",
    bucket: "exploit",
    config: {
      mission: {
        title: "Fix dental sites in Stockport",
        bet: "Dentists with no booking page reply to a free demo.",
        targets: { reply_rate: 0.04, reply_to_customer: 0.3333, max_cost_per_reply_gbp: 25 },
        place_codes: ["E08000007"],
      },
    },
    config_hash: "abcdef123456",
    compiled_graph: null,
    lane: "open",
    parent_opportunity_id: null,
    hypothesis_id: null,
    status: "running",
    approval_id: "appr_1",
    spend_gbp: 0,
    revenue_gbp: 0,
    observed_cac_gbp: null,
    observed_cost_to_serve_gbp: null,
    synthetic: false,
  });
  // A proposed opportunity is not a mission (D1).
  await s.portfolio.opportunities.add({
    ...((await s.portfolio.opportunities.get("opp_dental_stockport")) as OpportunityRow),
    opportunity_id: "opp_not_yet",
    status: "proposed",
    approval_id: null,
  });
  for (const [stage, entered, cap] of [
    ["smoke_test", "2026-11-20T09:00:00Z", 25],
    ["distribute", "2026-11-24T09:00:00Z", 75],
  ] as const)
    await s.driver.run(
      "INSERT INTO opportunity_stages (opportunity_id, version, stage, entered_at, cap_gbp) VALUES (?, 1, ?, ?, ?)",
      ["opp_dental_stockport", stage, at(entered), cap],
    );
  const cost = (id: string, node: string, amount: number, dry: boolean) =>
    s.costEvents.add({
      event_id: id,
      at: at("2026-11-26T10:00:00Z"),
      run_id: "r1",
      graph_id: "pb-sme-outreach",
      graph_version: 1,
      node_id: node,
      task_id: null,
      opportunity_id: "opp_dental_stockport",
      revenue_path: "sme_outreach",
      shape_fingerprint: null,
      mode: "live",
      category: "model",
      unit: "call",
      quantity: 1,
      unit_price_gbp: amount,
      amount_gbp: amount,
      price_table_version: "t",
      synthetic: false,
      dry_run: dry,
    });
  await cost("c1", "research", 4.5, false);
  await cost("c2", "send", 8, false);
  await cost("c3", "draft", 3, true);
  const ends: Partial<AgentAction>[] = [
    { action_id: "e1", entity_id: "00000001" },
    { action_id: "e2", entity_id: "00000002" },
    { action_id: "e3", entity_id: "00000002", run_id: "r2" },
    { action_id: "e4", entity_id: "00000003" },
    {
      action_id: "e5",
      entity_id: "00000001",
      node_id: "send",
      step: "contact_email",
      agent: "Sender",
    },
    {
      action_id: "e6",
      entity_id: "00000004",
      node_id: "send",
      step: "contact_email",
      agent: "Sender",
    },
  ];
  for (const e of ends) await s.agentActions.append(row(e));
  await s.agentActions.append(
    row({
      action_id: "live1",
      phase: "start",
      reasons: [],
      entity_id: "00000005",
      run_id: "r9",
      at: at("2026-11-27T11:59:30Z"),
    }),
  );
  await s.decisions.open({
    type: "mission_extend",
    source_ref: "opportunity:opp_dental_stockport",
    summary: "Extend to Trafford",
    money_at_stake_gbp: 60,
    money_kind: "estimated",
    options: [
      { key: "extend", label: "Extend", effect: "" },
      { key: "hold", label: "Hold", effect: "" },
    ],
    recommended: "extend",
    safe_default: "hold",
    deadline: at("2026-12-01T00:00:00Z"),
    context: {},
    synthetic: false,
  });
  return s;
}

describe("the mission read model (D1, D3)", () => {
  it("builds a v4 opportunity mission, every figure as worked out by hand", async () => {
    const s = await world();
    const missions = await listMissions({ storage: s, now: NOW });
    expect(missions.map((m) => m.id)).toEqual(["opp_dental_stockport"]);
    const m = missions[0] as Mission;
    expect(m).toMatchObject({
      kind: "opportunity",
      title: "Fix dental sites in Stockport",
      challenge: "Dentists lose new patients because they can't book online.",
      bet: "Dentists with no booking page reply to a free demo.",
      targets_assumed: false,
      sector: "dental",
      place: "Stockport",
      status: "running",
      tag: "needs_you",
      budget_gbp: 100,
      spent_gbp: 12.5,
      simulated_spend_gbp: 3,
      day: 8,
      current_step: "read",
      result: { revenue_gbp: 0, kind: "none" },
    });
    expect(m.open_decisions).toHaveLength(1);
    const step = (k: string) => m.steps.find((x) => x.step === k);
    expect(step("read")).toEqual({ step: "read", count: 3, cost_gbp: 4.5, agent: "Reader" });
    expect(step("contact_email")).toEqual({
      step: "contact_email",
      count: 2,
      cost_gbp: 8,
      agent: "Sender",
    });
    expect(step("find")?.count).toBe(0);
    expect(m.live?.agent).toBe("Reader");
  });

  it("falls back to assumed targets and 'Untitled bet' when the config has no mission block", async () => {
    const s = await world();
    await s.driver.run("UPDATE opportunities SET config = '{}' WHERE opportunity_id = ?", [
      "opp_dental_stockport",
    ]);
    const m = (await listMissions({ storage: s, now: NOW }))[0] as Mission;
    expect(m.title).toBe("Untitled bet");
    expect(m.targets_assumed).toBe(true);
    expect(m.targets.reply_rate).toBe(0.04);
    // Sector still comes from the segment's filters; place from its region (a nation).
    expect(m.sector).toBe("dental");
    expect(m.place).toBe("England");
  });

  it("hides simulated missions unless asked", async () => {
    const s = await world();
    await s.driver.run("UPDATE opportunities SET synthetic = 1");
    expect(await listMissions({ storage: s, now: NOW })).toEqual([]);
    expect(await listMissions({ storage: s, now: NOW, includeSynthetic: true })).toHaveLength(1);
  });

  it("tags by priority: earning > needs you > live > paused/running", () => {
    expect(statusTag({ revenue30: 5, openDecisions: 1, liveNow: true, status: "running" })).toBe(
      "earning",
    );
    expect(statusTag({ revenue30: 0, openDecisions: 1, liveNow: true, status: "running" })).toBe(
      "needs_you",
    );
    expect(statusTag({ revenue30: 0, openDecisions: 0, liveNow: true, status: "paused" })).toBe(
      "live",
    );
    expect(statusTag({ revenue30: 0, openDecisions: 0, liveNow: false, status: "paused" })).toBe(
      "paused",
    );
  });

  it("day N counts from the first stage; sectors resolve to one, mixed or other", async () => {
    expect(missionDay("2026-11-27T00:00:00Z", NOW)).toBe(1);
    expect(missionDay("2026-11-28T00:00:00Z", NOW)).toBeNull();
    expect(missionDay(null, NOW)).toBeNull();
    const { loadMissionSectors } = await import("@ae/config");
    const sectors = loadMissionSectors();
    expect(sectorOfCodes([sic2007("86230")], sectors)).toBe("dental");
    expect(sectorOfCodes([sic2007("86230"), sic2007("43220")], sectors)).toBe("mixed");
    expect(sectorOfCodes([sic2007("62012")], sectors)).toBe("other");
    expect(sectorOfCodes([naics2022("621210")], sectors)).toBe("dental");
    expect(sectorOfCodes([], sectors)).toBe("unclassified");
  });

  it("a US opportunity: NAICS 2022 sector, county place, US market; the market filter works", async () => {
    const s = await world();
    await s.portfolio.segments.put({
      segment_id: "seg_dental_fl",
      market: "US",
      region: "FL",
      industry_code: "health",
      size_band: null,
      filters: { naics_codes: ["621210"], county_fips: ["12086"] },
      est_population: 40,
      population_source: "test",
      as_of: at("2026-11-20T00:00:00Z"),
      synthetic: false,
    });
    const uk = (await s.portfolio.opportunities.get("opp_dental_stockport")) as OpportunityRow;
    await s.portfolio.opportunities.add({
      ...uk,
      opportunity_id: "opp_dental_miami",
      segment_id: "seg_dental_fl",
      market: "US",
      region: "FL",
      config: {},
    });
    const all = await listMissions({ storage: s, now: NOW });
    const us = all.find((m) => m.id === "opp_dental_miami") as Mission;
    expect(us).toMatchObject({
      market: "US",
      sector: "dental",
      place: "Miami-Dade County",
      targets_assumed: true,
    });
    expect((await listMissions({ storage: s, now: NOW, market: "US" })).map((m) => m.id)).toEqual([
      "opp_dental_miami",
    ]);
    expect((await listMissions({ storage: s, now: NOW, market: "UK" })).map((m) => m.id)).toEqual([
      "opp_dental_stockport",
    ]);
  });
});

describe("the live feed writer (approved: 2–3 short structured reasons, never raw reasoning)", () => {
  it("fills the action from the template and the registered name", () => {
    expect(actionLine("Reading {company}'s website", "ACME DENTAL LTD")).toBe(
      "Reading ACME DENTAL LTD's website",
    );
    expect(actionLine("Reading {company}'s website", null)).toBe("Reading a company's website");
  });

  it("end reasons: 2–3, each within the cap", () => {
    const r = endReasons({
      wrote: ["company_brief"],
      costGbp: 0.004,
      dryRun: true,
      model: "claude-opus-5-5",
    });
    expect(r.map((x) => x.code)).toEqual(["wrote", "cost", "model"]);
    const long = endReasons({ wrote: ["x".repeat(500)], costGbp: 0, dryRun: true }, 40);
    expect(long).toHaveLength(2);
    for (const x of long) expect(x.text.length).toBeLessThanOrEqual(40);
    expect(
      endReasons({
        wrote: ["email_draft"],
        costGbp: 0,
        dryRun: true,
        check: { passed: false, failed: 2 },
      })[0],
    ).toEqual({ code: "check_failed", text: "2 claim(s) didn't match a verified fact" });
  });

  it("refuses rows that break the rules: too many reasons, unknown code, too long, key-shaped", () => {
    expect(refuseAction(row({}))).toBeNull();
    expect(
      refuseAction(
        row({
          reasons: [
            { code: "wrote", text: "a" },
            { code: "cost", text: "b" },
            { code: "model", text: "c" },
            { code: "tools", text: "d" },
          ],
        }),
      ),
    ).toMatch(/<=3|reasons/);
    expect(
      refuseAction(
        row({
          reasons: [
            { code: "wrote", text: "a" },
            { code: "musing", text: "b" },
          ],
        }),
      ),
    ).toMatch(/unknown reason code/);
    expect(
      refuseAction(
        row({
          reasons: [
            { code: "wrote", text: "a" },
            { code: "cost", text: "b".repeat(91) },
          ],
        }),
      ),
    ).toMatch(/longer than 90/);
    expect(
      refuseAction(
        row({
          reasons: [
            { code: "wrote", text: "a" },
            { code: "cost", text: "sk_live_abcdef1234567" },
          ],
        }),
      ),
    ).toBe("key-shaped text");
    expect(failReasons("bad key sk_live_abcdef1234567 rejected")[0]?.text).toBe(
      "bad key [hidden] rejected",
    );
  });

  it("writes nothing for a node that isn't on a mission's track, and never throws on a refusal", async () => {
    const s = await openSqliteStorage(":memory:");
    const ctx = {
      graphId: "pb-human-report",
      nodeId: "build",
      iteration: 0,
      runId: "r1",
      taskId: null,
      entityId: null,
      companyName: null,
      mission: null,
      synthetic: false,
      dryRun: true,
    };
    expect(await recordAgentAction(s, ctx, "start", { at: NOW.toISOString() })).toBeNull();
    expect(await s.agentActions.lastSeq()).toBe(0);
    const mapped = { ...ctx, graphId: "pb-sme-outreach", nodeId: "research" };
    expect(
      await recordAgentAction(s, mapped, "end", {
        at: NOW.toISOString(),
        reasons: [{ code: "wrote", text: "only one" }],
      }),
    ).toMatch(/reasons/);
    expect(await s.agentActions.lastSeq()).toBe(0);
    expect(await recordAgentAction(s, mapped, "start", { at: NOW.toISOString() })).toBeNull();
    expect(await s.agentActions.lastSeq()).toBe(1);
  });
});
