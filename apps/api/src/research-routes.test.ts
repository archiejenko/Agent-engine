import { join } from "node:path";
import { AgentService, fakeModel, handleJob, loadPlaybooks, scheduledJobs } from "@ae/agent-runner";
import { loadDecisionsConfig, loadInfraConfig } from "@ae/config";
import { expireDecisions, setKillSwitch } from "@ae/infra";
import { fakeGeminiHandlers } from "@ae/nodes";
import { FakeModel, FakeWebFetcher } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";

/**
 * Outbound Phase 4: researching an offer URL. Asking opens an `icp_research` decision; only Archie's
 * recorded "research" queues it; the scheduled `origins` job runs it on Gemini (fake here), then builds a
 * list per ICP. Nothing is allocated or sent; without a Gemini client the approved research waits.
 */
const URL = "https://offer.example.com/web";
const ANSWER = {
  offer: {
    summary: { text: "Websites for trades", evidence: ["We build websites for local trades"] },
    proof: [],
    pricing: [],
  },
  icps: [
    {
      name: "Plumbers in Bolton",
      market: "UK",
      region: "Bolton",
      sic_codes: ["43220"],
      naics_codes: [],
      size_band: "micro",
      pain: "no website",
      buying_trigger: "busy season",
      evidence: ["Plumbers and heating engineers"],
      local: { maps_categories: ["Plumber"], cities: ["Bolton"] },
    },
  ],
};
const HTML = `<html><body><h1>We build websites for local trades</h1><p>Plumbers and heating engineers.</p>
<script type="application/x-fake-answer">${JSON.stringify(ANSWER)}</script></body></html>`;

async function setup(o: { gemini?: boolean } = {}) {
  const storage: Storage = await openSqliteStorage(":memory:");
  // Phase 8 step 0 (2026-12-07): Gemini research now sits behind the kill switches, like mapping and
  // enrichment. These tests are about the research flow, so spending is allowed (on fakes).
  await setKillSwitch(storage, "global", false, "test: research on a fake Gemini");
  const service = new AgentService({
    storage,
    playbooks: await loadPlaybooks(join(import.meta.dirname, "../../../playbooks")),
    model: fakeModel(),
  });
  const gemini = new FakeModel(
    fakeGeminiHandlers({
      pages: new Map([[URL, HTML]]),
      lists: {
        "Plumbers in Bolton": [{ name: "Fresh Pipes", domain: "freshpipes.co.uk", place_id: null }],
      },
    }),
  );
  const now = new Date("2026-12-06T09:00:00Z");
  const rt = {
    service,
    send: async () => {},
    refresh: async () => false,
    now: () => now,
    ...(o.gemini
      ? { gemini: () => gemini, web: new FakeWebFetcher(new Map([[URL, { body: HTML }]])) }
      : {}),
  };
  const app = createApp({ runtime: "node", storage: () => storage });
  const ask = (body: unknown) =>
    app.request("/api/decisions/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const decide = (id: string, option: string) =>
    app.request(`/api/decisions/${id}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ option }),
    });
  return { storage, rt, app, ask, decide, gemini };
}

describe("offer research: request → approve → origins job", () => {
  it("passes: Archie's 'research' queues it; the job researches, lists only an approved ICP, allocates nothing", async () => {
    expect(scheduledJobs().map((j) => j.kind)).toContain("origins");
    const { storage, rt, app, ask, decide, gemini } = await setup({ gemini: true });
    const r = await ask({ kind: "icp_research", url: URL });
    expect(r.status).toBe(201);
    const { decision_id } = (await r.json()) as { decision_id: string };
    const card = await storage.decisions.get(decision_id);
    expect(card?.safe_default).toBe("cancel");
    expect(card?.money_kind).toBe("real");
    expect(card?.money_at_stake_gbp).toBeGreaterThan(0);
    expect(await storage.offerResearch.queued()).toHaveLength(0);
    expect((await decide(decision_id, "research")).status).toBe(200);
    expect(await storage.offerResearch.queued()).toHaveLength(1);
    const out = (await handleJob(rt, { kind: "origins" })) as {
      research: { icps: number; ideas: number }[];
    };
    expect(out.research).toEqual([expect.objectContaining({ icps: 1, ideas: 1 })]);
    // Core build Phase 4: no list until Archie approves the ICP's idea ticket.
    expect(gemini.calls.map((c) => c.prompt_id)).toEqual(["icp_research"]);
    const [idea] = await storage.tickets.list({ type: "idea", subjectPrefix: "icp:" });
    expect(idea?.status).toBe("awaiting_approval");
    expect((await decide(idea?.decision_id as string, "approve")).status).toBe(200);
    const listed = (await handleJob(rt, { kind: "origins" })) as { lists: { listed: number }[] };
    expect(listed.lists).toEqual([expect.objectContaining({ status: "done", listed: 1 })]);
    expect(gemini.calls.map((c) => c.prompt_id)).toEqual(["icp_research", "list_build"]);
    const v = (await (await app.request("/api/outbound/research")).json()) as {
      research: { status: string; icps: { name: string; tam: { registry_source: string } }[] }[];
    };
    expect(v.research[0]?.status).toBe("done");
    expect(v.research[0]?.icps[0]?.name).toBe("Plumbers in Bolton");
    expect((await storage.campaignAllocations.taken()).size).toBe(0);
    // Run again: nothing left queued, no new model call.
    await handleJob(rt, { kind: "origins" });
    expect(gemini.calls).toHaveLength(2);
  });

  it("fails: http, cancel and a default queue nothing; without Gemini the approved research waits", async () => {
    const { storage, rt, ask, decide } = await setup();
    expect((await ask({ kind: "icp_research", url: "http://offer.example.com/" })).status).toBe(
      400,
    );
    const a = (await (await ask({ kind: "icp_research", url: URL })).json()) as {
      decision_id: string;
    };
    expect((await decide(a.decision_id, "cancel")).status).toBe(200);
    expect(await storage.offerResearch.queued()).toHaveLength(0);
    const b = (await (
      await ask({ kind: "icp_research", url: "https://offer.example.com/other" })
    ).json()) as { decision_id: string };
    // A week later the safe default (cancel) applies.
    await expireDecisions({
      storage,
      cfg: loadInfraConfig(),
      dcfg: loadDecisionsConfig(),
      now: () => new Date(Date.now() + 8 * 86_400_000),
    } as never);
    expect((await storage.decisions.get(b.decision_id))?.status).toBe("defaulted");
    expect(await storage.offerResearch.queued()).toHaveLength(0);
    const c = (await (
      await ask({ kind: "icp_research", url: "https://offer.example.com/third" })
    ).json()) as { decision_id: string };
    await decide(c.decision_id, "research");
    const out = (await handleJob(rt, { kind: "origins" })) as { research: string };
    expect(out.research).toMatch(/waiting: no Gemini client/);
    expect(await storage.offerResearch.queued()).toHaveLength(1);
  });
});
