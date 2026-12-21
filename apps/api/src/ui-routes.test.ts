import { loadAgentsConfig, loadMissionsConfig } from "@ae/config";
import { NewTicket } from "@ae/contracts";
import { ideaMatrix, ideaRag } from "@ae/infra";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { FACT_BUSINESS, seedHubFixtures, seedPageFixtures } from "./gates/ui-hub-fixtures.ts";
import type { AgentDetail, AgentsView, MoneyView, PipelineHealth, TraceView } from "./ui-routes.ts";
import { median } from "./ui-routes.ts";

/**
 * UI Phases 2–3 (PLAN-ui.md §3 A): the read-only routes behind Agents, Money, CRM › Health and "Why?".
 * Every number is counted in code (rule 4); holdout touches never count (rule 22); simulated rows
 * never reach real money; no route writes.
 */
const NOW = new Date("2026-12-19T12:00:00.000Z");
let storage: Storage;
const app = () => createApp({ runtime: "node", storage: () => storage });
const get = async <T>(path: string) => {
  const r = await app().request(path);
  return { status: r.status, body: (await r.json()) as T };
};

beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
});

describe("on an empty database", () => {
  it("every route answers, with nothing counted", async () => {
    const a = await get<AgentsView>("/api/agents");
    expect(a.status).toBe(200);
    expect(a.body.agents.map((x) => x.id)).toEqual(loadAgentsConfig().agents.map((x) => x.id));
    expect(a.body.agents.every((x) => x.state === "idle" && x.spend_7d_gbp === 0)).toBe(true);
    expect(a.body.agents.flatMap((x) => x.playbooks).every((p) => p.autonomy === "L0")).toBe(true);

    const m = await get<MoneyView>("/api/money");
    expect(m.status).toBe(200);
    expect(m.body.daily).toHaveLength(14);
    expect(m.body.held_total_gbp).toBe(0);
    expect(m.body.caps[0]?.key).toBeDefined();

    const h = await get<PipelineHealth>("/api/pipeline/health");
    expect(h.status).toBe(200);
    expect(h.body.checks.map((c) => c.key)).toEqual([
      "queue",
      "burn",
      "deliverability",
      "stage_age",
      "reply_to_customer",
      "lift",
    ]);
    expect(h.body.checks.every((c) => c.state === "too_early")).toBe(true);
    expect(h.body.kpis.sends).toBe(0);
    expect(h.body.thresholds_assumed).toBe(true);
  });

  it("refuses bad input: an unknown agent, a bad query, a bad business id", async () => {
    expect((await app().request("/api/agents/no_such_agent")).status).toBe(404);
    expect((await app().request("/api/money?synthetic=yes")).status).toBe(400);
    expect((await app().request("/api/trace/not-a-business")).status).toBe(400);
  });

  it("is read-only: no route takes a write", async () => {
    for (const p of [
      "/api/agents",
      "/api/money",
      "/api/pipeline/health",
      "/api/trace/gb-ch:01234567",
    ])
      expect((await app().request(p, { method: "POST" })).status).toBe(404);
  });
});

describe("on the seeded world", () => {
  beforeEach(async () => {
    await seedHubFixtures(storage, NOW);
    await seedPageFixtures(storage, NOW);
  });

  it("agents: today's real spend, 7 days, state; the detail lists only that agent's actions", async () => {
    // Routes run on the real clock; the fixtures are an hour old, so read through the functions' clock.
    const { agentsView, agentDetail } = await import("./ui-routes.ts");
    const v = await agentsView(storage, { now: NOW, includeSynthetic: false });
    const by = new Map(v.agents.map((a) => [a.id, a]));
    expect(by.get("researcher")?.state).toBe("acting");
    expect(by.get("enricher")?.state).toBe("capped");
    // Simulated (dry-run) spend never counts as real money.
    expect(by.get("researcher")?.spent_today_gbp).toBe(1.24);
    expect(by.get("researcher")?.spend_7d_gbp).toBe(1.24);

    const d = (await agentDetail(storage, "researcher", {
      now: NOW,
      includeSynthetic: false,
    })) as AgentDetail;
    expect(d.actions.map((x) => x.action)).toEqual(["Read the site of a Salford dental practice"]);
    expect(d.actions[0]?.reasons).toEqual(["Site last updated 2019", "No online booking"]);
    expect(d.actions[0]?.business_id).toBe(FACT_BUSINESS);
    expect(d.actions_today).toBe(1);
    expect(d.cost_per_action_gbp).toBe(1.24);
    expect(d.model_switch).toBe("frozen");
    const other = (await agentDetail(storage, "enricher", {
      now: NOW,
      includeSynthetic: false,
    })) as AgentDetail;
    expect(other.actions).toEqual([]);
  });

  it("money: caps closest first; held is shown next to spent, never added to it; live apart from simulated", async () => {
    const { moneyView } = await import("./ui-routes.ts");
    const m = await moneyView(storage, { now: NOW, includeSynthetic: false });
    const used = m.caps.map((c) => c.used);
    expect(used).toEqual([...used].sort((a, b) => b - a));
    expect(m.caps[0]?.key).toBe("agent:enricher");
    const researcher = m.caps.find((c) => c.key === "agent:researcher");
    expect(researcher?.spent_gbp).toBe(1.24);
    expect(researcher?.held_gbp).toBe(0.5);
    expect(m.held_total_gbp).toBe(0.5);
    const global = m.caps.find((c) => c.key === "global");
    expect(global?.held_gbp).toBe(0.5);
    const today = m.daily.at(-1);
    expect(today?.day).toBe("2026-12-19");
    expect(today?.simulated_gbp).toBe(0.8);
    expect(today?.live_gbp).toBe(
      Math.round(
        (1.24 +
          0.42 +
          (loadAgentsConfig().agents.find((a) => a.id === "enricher")?.daily_cap_gbp ?? 0)) *
          100,
      ) / 100,
    );
    expect(m.spend_by_agent_7d[0]?.agent).toBe("enricher");
    expect(m.caps.find((c) => c.key === "agent:researcher")?.model).toBe(
      loadAgentsConfig().agents.find((a) => a.id === "researcher")?.model,
    );
  });

  it("money never shows a holdout or cohort ticket as a cap (rule 22)", async () => {
    await storage.tickets.insert({
      ...NewTicket.parse({
        type: "task",
        title: "Holdout cohort for the dentists test",
        summary: "fixture",
        created_by: "test",
        subject_ref: "cohort:fixture",
        budget_cap_gbp: 20,
      }),
      ticket_id: "tk_holdout_fixture",
      requires_approval: false,
      at: NOW.toISOString(),
      initial_status: "approved",
    } as never);
    // The analytics list does carry it: the page's filter is what hides it.
    const { outboundAnalytics } = await import("@ae/nodes");
    const all = await outboundAnalytics(storage, { now: NOW, includeSynthetic: true });
    expect(all.ticket_budgets.some((t) => t.title.startsWith("Holdout cohort"))).toBe(true);
    const { moneyView, HOLDOUT_WORDS } = await import("./ui-routes.ts");
    const m = await moneyView(storage, { now: NOW, includeSynthetic: true });
    expect(m.caps.filter((c) => HOLDOUT_WORDS.test(c.name))).toEqual([]);
  });

  it("money: a ticket cap shows its campaign's name, never a raw id; at or over its limit it is capped", async () => {
    const opp = "387af8d0-fa20-409d-82da-343d45645cae";
    await storage.tickets.insert({
      ...NewTicket.parse({
        type: "task",
        title: `Campaign ${opp}`,
        summary: "fixture",
        created_by: "system",
        subject_ref: `campaign:${opp}`,
        budget_cap_gbp: 100,
      }),
      ticket_id: "tk_17afc63f-7e59-4697-acd6-3417e1928611",
      requires_approval: false,
      at: NOW.toISOString(),
      initial_status: "approved",
    } as never);
    const { moneyView } = await import("./ui-routes.ts");
    const m = await moneyView(storage, { now: NOW, includeSynthetic: true });
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    expect(m.caps.filter((c) => uuid.test(c.name))).toEqual([]);
    expect(m.caps.map((c) => c.name)).toContain("Unnamed campaign · 387af8d0 · lifetime");
    for (const c of m.caps) expect(c.capped).toBe(c.cap_gbp > 0 && c.used >= 1);
    // The seeded enricher has spent its whole daily cap.
    expect(m.caps.find((c) => c.key === "agent:enricher")?.capped).toBe(true);
  });

  it("a company's timeline names its campaign, never a raw campaign id", async () => {
    const r = await get<{ contacts: { subject: string }[] }>(
      `/api/crm/${encodeURIComponent(FACT_BUSINESS)}?synthetic=1`,
    );
    expect(r.body.contacts.length).toBeGreaterThan(0);
    for (const x of r.body.contacts) expect(x.subject).not.toMatch(/opp_|[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it("health: the bounce warning sits at 2%, under the 3% demotion line", () => {
    expect(loadMissionsConfig().health.bounce_at_risk).toBe(0.02);
  });

  it("pipeline health: holdout never counted; stages come from the records", async () => {
    const { pipelineHealth } = await import("./ui-routes.ts");
    const h = await pipelineHealth(storage, { now: NOW, includeSynthetic: false });
    // 7 real sends, 2 replies (1 positive, 1 question); the holdout send and its reply are left out.
    expect(h.kpis.sends).toBe(7);
    expect(h.kpis.replies).toBe(2);
    expect(h.kpis.positive_this_week).toBe(1);
    expect(h.kpis.waiting_on_you).toBe(1);
    expect(h.kpis.reply_rate).toBeNull();
    expect(h.stages.replied.count).toBe(2);
    expect(h.stages.sent.count).toBe(5);
    expect(h.stages.held.count).toBe(8);
    expect(h.stages.customer.count).toBe(0);
    expect(h.stages.held.rows.map((r) => r.meta)).toContain("route:held");
    const burn = h.checks.find((c) => c.key === "burn");
    // 8 held of 15 allocated is above the assumed 25% line.
    expect(burn?.state).toBe("at_risk");
    expect(burn?.detail).toContain("8 of 15");
    expect(h.checks.find((c) => c.key === "deliverability")?.state).toBe("healthy");
    expect(h.checks.find((c) => c.key === "reply_to_customer")?.detail).toContain(
      `Needs ${loadMissionsConfig().health.reply_to_customer_min_replies} replies`,
    );
  });

  it("'Why?': verified facts → claims → sources, with the lane and the evidence quote", async () => {
    const t = await get<TraceView>(`/api/trace/${encodeURIComponent(FACT_BUSINESS)}`);
    expect(t.status).toBe(200);
    expect(t.body.facts).toEqual([
      expect.objectContaining({ field: "website_copyright_year", value: 2019, confidence: 0.88 }),
    ]);
    expect(t.body.claims.count).toBe(1);
    expect(t.body.claims.conflicts).toBe(0);
    expect(t.body.sources).toEqual([
      expect.objectContaining({
        source: "company_website",
        tier: 3,
        lane: "open",
        evidence_kind: "quote",
        evidence: "© 2019 Fixture Dental. All rights reserved.",
      }),
    ]);
    const us = await get<TraceView>("/api/trace/us-fl:L90000001");
    expect(us.body.facts).toEqual([]);
    expect(us.body.note).toMatch(/UK companies/);
  });
});

describe("pure helpers", () => {
  it("median", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it("a 6-factor idea's RAG comes from its band: Do first green, Big bet or Quick win amber, Park red", () => {
    const s = (a: number[]) => ({
      autonomy: a[0] as number,
      speed_to_cash: a[1] as number,
      demand: a[2] as number,
      margin: a[3] as number,
      ease_of_build: a[4] as number,
      low_risk: a[5] as number,
    });
    const cases: [number[], string, string][] = [
      [[5, 5, 5, 5, 5, 5], "Do first", "green"],
      [[2, 2, 5, 5, 2, 2], "Big bet", "amber"],
      [[5, 5, 2, 2, 5, 5], "Quick win", "amber"],
      [[2, 2, 2, 2, 2, 2], "Park", "red"],
    ];
    for (const [scores, band, rag] of cases) {
      const m = ideaMatrix(s(scores));
      expect(m).toBe(band);
      expect(ideaRag(m)).toBe(rag);
    }
  });
});
