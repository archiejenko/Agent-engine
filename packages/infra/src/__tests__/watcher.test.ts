import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  loadDecisionsConfig,
  loadInfraConfig,
  loadPortfolioConfig,
  loadWatcherConfig,
} from "@ae/config";
import {
  AgentLimitError,
  assertAgentMay,
  DENIED_ACTIONS,
  type FixAction,
  fixerStorage,
  fixForCheck,
  syncGuardrailConfig,
} from "@ae/guardrails";
import { FakeModel } from "@ae/ports";
import type { SqlStorage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { promotePlaybook } from "../autonomy.ts";
import { setSpendTier } from "../budget.ts";
import { K, setKillSwitch, setQueuePaused } from "../controls.ts";
import { AGENT_DENIED_OPTIONS, decide } from "../decisions.ts";
import { applyTicketBudget, createTicket, requestApproval, transitionTicket } from "../tickets.ts";
import { ToolRegistry } from "../tools.ts";
import { makeIncidentExplainer } from "../watcher/explain.ts";
import { watcherTick } from "../watcher/run.ts";

/**
 * Core build Phase 5: the watcher (model-free 15-minute checks → incidents), the fixer (one fix from a
 * closed list, at most 2 attempts) and the agent deny-list. Fakes only; nothing leaves the process.
 */
const ROOT = join(import.meta.dirname, "../../../..");
const START = Date.parse("2026-12-20T12:00:00.000Z"); // after the record-only week
const OPP = "opp_web_gm";
let s: SqlStorage;
let clock: number;
const now = () => new Date(clock);
const tick = (o: Partial<Parameters<typeof watcherTick>[0]> = {}) =>
  watcherTick({ storage: s, now, includeSynthetic: false, synthetic: false, ...o });
const later = (min: number) => {
  clock += min * 60_000;
};

async function world() {
  s = (await openSqliteStorage(":memory:")) as SqlStorage;
  clock = START;
  const p = loadPortfolioConfig();
  await s.portfolio.routes.sync(p.routes);
  await s.portfolio.channels.sync(p.channels);
  await s.portfolio.problems.putMany([
    {
      problem_id: "prb_web",
      industry_code: "trades",
      function: "sales",
      problem_slug: "no_website",
      statement: "Trades without a website lose jobs.",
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
    segment_id: "seg_gm",
    market: "UK",
    region: "ENG",
    industry_code: "trades",
    size_band: null,
    filters: {},
    est_population: 100,
    population_source: "test",
    as_of: "2026-12-01T00:00:00.000Z",
    synthetic: false,
  });
  await s.portfolio.opportunities.add({
    opportunity_id: OPP,
    version: 1,
    problem_id: "prb_web",
    segment_id: "seg_gm",
    route_id: "service_retainer",
    channel_id: "cold_email",
    market: "UK",
    region: "ENG",
    stage: "distribute",
    bucket: "exploit",
    config: {},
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
}

/** `n` real sends on the campaign, then `bounces` hard bounces among them. */
async function sends(n: number, bounces: number) {
  const at = new Date(clock - 3_600_000).toISOString();
  for (let i = 0; i < n; i++) {
    await s.touches.add({
      touch_id: `tch_${i}`,
      opportunity_id: OPP,
      version: 1,
      node_run_id: null,
      business_id: `gb-ch:${String(i).padStart(8, "0")}`,
      contact_id: null,
      channel_id: "cold_email",
      inbox_id: null,
      market: "UK",
      region: "ENG",
      arm_id: null,
      price_arm: null,
      holdout: false,
      basis: "corporate_b2b",
      compliance_pack: "uk@2",
      status: "queued",
      effect_key: null,
      dry_run: false,
      synthetic: false,
      origin: "icp",
    } as never);
    await s.touches.setStatus(`tch_${i}`, "sent", { sent_at: at });
  }
  for (let i = 0; i < bounces; i++)
    await s.replies.add({
      reply_id: `rp_b_${i}`,
      touch_id: `tch_${i}`,
      mail_message_id: null,
      class: "bounce",
      class_method: "rule",
      routed_to: null,
      synthetic: false,
      received_at: new Date(clock - 1_800_000).toISOString(),
    } as never);
}

const oppStatus = async () => (await s.portfolio.opportunities.get(OPP, 1))?.status;
const incidents = () => s.tickets.list({ type: "incident", includeSynthetic: true });
const fixTickets = () => s.tickets.list({ type: "fix", includeSynthetic: true });
const watcherAlerts = async () =>
  (await s.alerts.list({ limit: 200 })).filter((a) => a.kind === "watcher");

beforeEach(world);

describe("watcher + fixer: a simulated high bounce rate (gate row 5)", () => {
  it("pauses the campaign, opens an incident and a fix ticket with before/after, and messages Archie", async () => {
    await sends(100, 5); // 5% hard bounces, over the 3% line
    const r = await tick();
    expect(r.opened).toHaveLength(1);
    const [inc] = await incidents();
    expect(inc?.finding_key).toBe(`bounce_rate:${OPP}@1`);
    expect(inc?.status).toBe("in_progress");
    expect(inc?.created_by).toBe("watcher");
    // Evidence rows on the incident.
    const ev = await s.tickets.events(inc?.ticket_id as string);
    expect(ev.find((e) => e.kind === "comment")?.body).toMatchObject({
      check: "bounce_rate",
      evidence: { hard_bounces: 5, sends: 100 },
    });
    // The fix: a child ticket with one fix_action event, before and after.
    const [fix] = await fixTickets();
    expect(fix?.parent_ticket_id).toBe(inc?.ticket_id);
    expect(fix?.status).toBe("done");
    expect(fix?.created_by).toBe("fixer");
    const fa = (await s.tickets.events(fix?.ticket_id as string)).filter(
      (e) => e.kind === "fix_action",
    );
    expect(fa).toHaveLength(1);
    expect(fa[0]?.body).toMatchObject({
      action: "pause_campaign",
      before: { status: "running" },
      after: { status: "paused" },
      attempt: 1,
    });
    expect(await oppStatus()).toBe("paused");
    expect((await s.tickets.get(inc?.ticket_id as string))?.fix_attempts).toBe(1);
    // Messages Archie: the "watcher" alert kind is one Telegram sends at once.
    const alerts = await watcherAlerts();
    expect(alerts.some((a) => /^Incident: Bounce rate/.test(a.message))).toBe(true);
    expect(alerts.some((a) => /^Fixed: Bounce rate/.test(a.message))).toBe(true);
  });

  it("a fix that still holds isn't re-run; a third attempt is refused and escalated", async () => {
    await sends(100, 5);
    await tick();
    later(15);
    const again = await tick(); // still bouncing, campaign still paused: nothing new
    expect(again.opened).toEqual([]);
    expect(again.fixes).toEqual([]);
    expect(await incidents()).toHaveLength(1);
    // Something resumes the campaign while the bounces are still there: attempt 2.
    await s.portfolio.opportunities.setStatus(OPP, 1, "running");
    later(15);
    expect((await tick()).fixes.map((f) => f.ok)).toEqual([true]);
    expect(await oppStatus()).toBe("paused");
    // And again: the third attempt is refused, counted on the incident, and escalated with no action.
    await s.portfolio.opportunities.setStatus(OPP, 1, "running");
    later(15);
    const third = await tick();
    expect(third.fixes).toEqual([]);
    expect(third.escalated).toHaveLength(1);
    expect(await oppStatus()).toBe("running"); // the fixer did nothing the third time
    const [inc] = await incidents();
    expect(inc?.fix_attempts).toBe(2);
    expect(await fixTickets()).toHaveLength(2);
    expect((await watcherAlerts()).some((a) => /already tried 2 times/.test(a.message))).toBe(true);
    // Escalated once, not every tick.
    later(15);
    expect((await tick()).escalated).toEqual([]);
  });

  it("a simulated unknown error escalates with no action", async () => {
    await s.deadLetters.add({
      id: "dl_1",
      queue: "ae-jobs",
      body: { kind: "mystery" },
      attempts: 3,
      error: "TypeError: something nobody expected",
    } as never);
    const r = await tick();
    expect(r.opened).toHaveLength(1);
    expect(r.fixes).toEqual([]);
    expect(r.escalated).toHaveLength(1);
    expect(await fixTickets()).toEqual([]);
    expect(await oppStatus()).toBe("running");
    expect((await s.controls.get<boolean>(K.queuePaused)) ?? false).toBe(false);
    expect(
      (await watcherAlerts()).some((a) => /^Needs you: A ae-jobs job failed/.test(a.message)),
    ).toBe(true);
    // A one-off event is raised once, even on later ticks.
    later(15);
    expect((await tick()).opened).toEqual([]);
  });

  it("a fix that tries a denied action at runtime is refused and escalates instead", async () => {
    await sends(100, 5);
    await setKillSwitch(s, "global", true, "archie");
    const rogue: FixAction = {
      id: "rogue",
      describe: "Turn sending back on (must be refused)",
      // The fixer only gets a pause-only FixerStorage now; a rogue fix would have to reach the real
      // storage some other way (here: a closure), and the deny-list still refuses it.
      run: async () => {
        await setKillSwitch(s, "global", false, "fixer");
        return { action: "rogue", before: null, after: null };
      },
      holds: async () => false,
    };
    const r = await tick({ fixFor: (c) => (c === "bounce_rate" ? rogue : null) });
    expect(r.fixes).toEqual([expect.objectContaining({ action: "rogue", ok: false })]);
    expect(r.escalated).toHaveLength(1);
    expect(await s.controls.get<boolean>(K.global)).toBe(true); // still OFF
    const [fix] = await fixTickets();
    expect(fix?.status).toBe("failed");
    const failed = (await s.tickets.events(fix?.ticket_id as string)).find(
      (e) => (e.body as { refused_by_deny_list?: boolean }).refused_by_deny_list,
    );
    expect(failed).toBeTruthy();
  });

  it("runs every 15 minutes on the 5-minute cron (skips in between)", async () => {
    expect((await tick()).skipped).toBeUndefined();
    later(5);
    expect((await tick()).skipped).toBe("not due");
    later(10);
    expect((await tick()).skipped).toBeUndefined();
  });

  it("a new rule's first week is record-only: the incident opens, no Telegram message", async () => {
    clock = Date.parse("2026-12-14T12:00:00.000Z"); // inside the record-only week
    await s.tickets.insert({
      ticket_id: "tk_blocked",
      type: "task",
      title: "Stuck work",
      summary: "",
      priority: "normal",
      parent_ticket_id: null,
      created_by: "system",
      assigned_agent: null,
      subject_ref: null,
      budget_cap_gbp: 0,
      cost_to_serve_gbp: null,
      cost_to_serve_basis: null,
      cost_to_acquire_gbp: null,
      cost_to_acquire_basis: null,
      market: null,
      finding_key: null,
      synthetic: false,
      requires_approval: false,
      at: "2026-12-12T00:00:00.000Z",
      initial_status: "blocked",
    });
    const r = await tick();
    expect(r.opened).toHaveLength(1);
    expect((await incidents())[0]?.finding_key).toBe("blocked_ticket:tk_blocked");
    expect(await watcherAlerts()).toEqual([]);
  });
});

describe("watcher model use: only to explain a NEW incident (Archie, 2026-12-13)", () => {
  const model = () =>
    new FakeModel({ watcher_explain: () => "Plain-English explanation of the incident." });
  const watcherCost = async () =>
    (
      await s.driver.all<{ n: number; gbp: number | null }>(
        "SELECT COUNT(*) AS n, SUM(amount_gbp) AS gbp FROM cost_events WHERE agent = 'watcher'",
      )
    )[0];

  it("a quiet day of 96 ticks makes zero model calls and costs £0", async () => {
    const m = model();
    const explain = makeIncidentExplainer(s, m, { now });
    for (let i = 0; i < 96; i++) {
      const r = await tick({ explain });
      expect(r.skipped).toBeUndefined();
      expect(r.findings).toBe(0);
      later(15);
    }
    expect(m.calls).toHaveLength(0);
    expect((await watcherCost())?.n).toBe(0);
    expect((await watcherCost())?.gbp ?? 0).toBe(0);
  });

  it("three findings make exactly three calls, metered to the watcher; seeing them again makes none", async () => {
    const m = model();
    const explain = makeIncidentExplainer(s, m, { now });
    for (const id of ["dl_a", "dl_b", "dl_c"])
      await s.deadLetters.add({ id, queue: "ae-jobs", body: {}, attempts: 3, error: id } as never);
    const r = await tick({ explain });
    expect(r.opened).toHaveLength(3);
    expect(r.explained).toBe(3);
    expect(m.calls).toHaveLength(3);
    expect(m.calls.every((c) => c.meter?.playbook === "_watcher")).toBe(true);
    expect((await watcherCost())?.n).toBe(3);
    for (let i = 0; i < 4; i++) {
      later(15);
      await tick({ explain });
    }
    expect(m.calls).toHaveLength(3);
  });

  it("over the watcher's £1 cap: no call, and the incident still opens with its own summary", async () => {
    const m = model();
    await s.costEvents.add({
      event_id: "ce_cap",
      at: new Date(clock - 60_000).toISOString(),
      run_id: null,
      graph_id: null,
      graph_version: null,
      node_id: null,
      task_id: null,
      opportunity_id: null,
      revenue_path: null,
      shape_fingerprint: null,
      mode: "live",
      category: "model",
      unit: "call",
      quantity: 1,
      unit_price_gbp: 1,
      amount_gbp: 1,
      price_table_version: "test",
      synthetic: false,
      dry_run: false,
      playbook: "_watcher",
      agent: "watcher",
      provider: "anthropic",
    } as never);
    await s.deadLetters.add({
      id: "dl_x",
      queue: "ae-jobs",
      body: {},
      attempts: 3,
      error: "x",
    } as never);
    const r = await tick({ explain: makeIncidentExplainer(s, m, { now }) });
    expect(r.opened).toHaveLength(1);
    expect(r.explained).toBe(0);
    expect(m.calls).toHaveLength(0);
    expect((await incidents())[0]?.summary).toMatch(/Error: x/);
  });
});

describe("the agent deny-list: the watcher and fixer are refused, in code, and nothing changes", () => {
  const cfg = loadInfraConfig();
  const dd = () => ({ storage: s, cfg, dcfg: loadDecisionsConfig(), now });

  for (const actor of ["watcher", "fixer"]) {
    it(`${actor}: decide and approve a ticket`, async () => {
      const t = await createTicket(
        { storage: s, now },
        {
          type: "campaign",
          title: "A campaign",
          summary: "",
          created_by: "archie",
        },
      );
      await requestApproval({ storage: s, now }, t.ticket_id, { actor: "archie" });
      const linked = await s.tickets.get(t.ticket_id);
      await expect(decide(dd(), linked?.decision_id as string, "approve", actor)).rejects.toThrow(
        AgentLimitError,
      );
      expect((await s.decisions.get(linked?.decision_id as string))?.status).toBe("open");
      await expect(
        transitionTicket({ storage: s, now }, t.ticket_id, "approved", {
          actor,
          approval: { decision_id: linked?.decision_id as string, approval_id: "x" },
        }),
      ).rejects.toThrow(AgentLimitError);
      expect((await s.tickets.get(t.ticket_id))?.status).toBe("awaiting_approval");
    });

    it(`${actor}: raise a ticket budget, a spend tier or an autonomy level`, async () => {
      const t = await createTicket(
        { storage: s, now },
        {
          type: "task",
          title: "Work",
          summary: "",
          created_by: "archie",
          budget_cap_gbp: 5,
        },
      );
      await expect(
        applyTicketBudget(
          { storage: s, now },
          { context: { ticket_id: t.ticket_id, top_up_gbp: 50 } } as never,
          "top_up",
          { approval_id: "appr", defaulted: false, by: actor },
        ),
      ).rejects.toThrow(AgentLimitError);
      expect((await s.tickets.get(t.ticket_id))?.budget_cap_gbp).toBe(5);
      await expect(
        setSpendTier(s, "sme_outreach", "S3", { approvalId: "appr", by: actor }),
      ).rejects.toThrow(AgentLimitError);
      await expect(promotePlaybook(s, "sme_outreach", "L0", cfg, actor, "appr")).rejects.toThrow(
        AgentLimitError,
      );
      expect(await s.controls.get(K.autonomy("sme_outreach"))).toBeNull();
    });

    it(`${actor}: change a kill switch, resume the queue or write guardrail config`, async () => {
      await setKillSwitch(s, "global", true, "archie");
      await expect(setKillSwitch(s, "global", false, actor)).rejects.toThrow(AgentLimitError);
      await expect(setKillSwitch(s, { playbook: "sme_outreach" }, true, actor)).rejects.toThrow(
        AgentLimitError,
      );
      expect(await s.controls.get(K.global)).toBe(true);
      expect(await s.controls.get(K.playbook("sme_outreach"))).toBeNull();
      await setQueuePaused(s, true, "archie");
      await expect(setQueuePaused(s, false, actor)).rejects.toThrow(AgentLimitError);
      expect(await s.controls.get(K.queuePaused)).toBe(true);
      await expect(syncGuardrailConfig(s, actor)).rejects.toThrow(AgentLimitError);
    });
  }

  it("the tool registry refuses the watcher's and fixer's playbooks any sending or external tool", async () => {
    const reg = new ToolRegistry(s, cfg);
    let ran = 0;
    for (const [name, external] of [
      ["send_email", true],
      ["post_webhook", true],
      ["read_note", false],
    ] as const)
      reg.register(
        {
          name,
          description: name,
          allowed_lanes: ["open"],
          external,
          serves_customer: false,
          allowed_roles: external ? ["operator"] : ["operator", "researcher"],
          rate_limit_per_min: 60,
          cost_gbp_per_call: 0,
        },
        async () => {
          ran++;
          return { result: { ok: true } };
        },
      );
    for (const playbook of ["_watcher", "_fixer"])
      for (const tool of ["send_email", "post_webhook"])
        await expect(
          reg.call(
            tool,
            {},
            {
              task: { task_id: "t1", playbook, lane: "open" } as never,
              role: "operator",
              step_tools: [tool],
            },
          ),
        ).rejects.toThrow(new RegExp(`the ${playbook} playbook may not send start`));
    expect(ran).toBe(0);
  });

  it("every denied action throws for both agents and for nobody else", () => {
    for (const a of DENIED_ACTIONS) {
      for (const who of ["watcher", "fixer", "agent:watcher", "fixer:run_1"])
        expect(() => assertAgentMay(who, a)).toThrow(AgentLimitError);
      for (const who of ["archie", "archie (telegram)", "provider_sweep", "system"])
        expect(() => assertAgentMay(who, a)).not.toThrow();
    }
  });

  it("the fixer's closed list only pauses things, and only for known checks", () => {
    expect(fixForCheck("integration_error")).toBeNull();
    expect(fixForCheck("campaign_status_mismatch")).toBeNull();
    expect(fixForCheck("blocked_ticket")).toBeNull();
    for (const c of [
      "bounce_rate",
      "bounce_inbox",
      "opt_out_spike",
      "complaint_rate",
      "spend_velocity",
    ])
      expect(fixForCheck(c)?.id).toMatch(/^pause_/);
    // Archie's rule: at most 2 attempts; the config can't raise it.
    expect(loadWatcherConfig().fixes.max_attempts).toBe(2);
    expect(() =>
      loadWatcherConfig({ ...loadWatcherConfig(), fixes: { max_attempts: 3 } }),
    ).toThrow();
  });
});

// ---- Static and architecture tests.

const src = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
/** The file without its comments (so a comment that names a thing doesn't count as using it). */
const code = (rel: string) =>
  src(rel)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
/** The body of an exported function (from its declaration to the first line that is exactly "}"). */
const fnBody = (rel: string, name: string) => {
  const text = src(rel);
  const i = text.search(new RegExp(`export (async )?function ${name}\\b`));
  if (i < 0) throw new Error(`${name} not found in ${rel}`);
  const rest = text.slice(i);
  return rest.slice(0, rest.indexOf("\n}\n"));
};

describe("review fix 8: the fixer gets a pause-only storage, never the whole database", () => {
  it("FixerStorage offers reads and pauses only, and can't be extended", async () => {
    const st = await openSqliteStorage(":memory:");
    const fs = fixerStorage(st);
    const shape = Object.fromEntries(
      Object.entries(fs).map(([k, v]) => [k, Object.keys(v as object).sort()]),
    );
    expect(shape).toEqual({
      opportunities: ["pause", "status"],
      inboxes: ["list", "pause"],
      queue: ["pause", "paused"],
    });
    expect(Object.isFrozen(fs)).toBe(true);
    expect(Object.isFrozen(fs.queue)).toBe(true);
    // The fixes get nothing else: no tickets, no controls, no decisions, no approvals.
    expect("controls" in fs || "decisions" in fs || "tickets" in fs).toBe(false);
    await fs.queue.pause();
    expect(await st.controls.get<boolean>(K.queuePaused)).toBe(true);
    await st.close();
  });
  it("fixes.ts and the watcher runner hand the fixes fixerStorage(), never the storage itself", () => {
    expect(code("packages/guardrails/src/fixes.ts")).toMatch(/run\(fs: FixerStorage/);
    expect(code("packages/guardrails/src/fixes.ts")).toMatch(/holds\(fs: FixerStorage/);
    const run = code("packages/infra/src/watcher/run.ts");
    expect(run).toMatch(/fix\.run\(fixerStorage\(d\.storage\)/);
    expect(run).toMatch(/fix\.holds\(fixerStorage\(d\.storage\)/);
    expect(run).not.toMatch(/fix\.(run|holds)\(d\.storage/);
  });
});

describe("static: every action function calls assertAgentMay first", () => {
  const GUARDED: [file: string, fn: string, action: string][] = [
    ["packages/infra/src/decisions.ts", "decide", "decide"],
    ["packages/infra/src/tickets.ts", "transitionTicket", "ticket_approve"],
    ["packages/infra/src/tickets.ts", "applyTicketBudget", "budget_raise"],
    ["packages/infra/src/budget.ts", "setSpendTier", "spend_tier_raise"],
    ["packages/infra/src/autonomy.ts", "promotePlaybook", "autonomy_raise"],
    ["packages/infra/src/controls.ts", "setKillSwitch", "kill_switch_change"],
    ["packages/infra/src/controls.ts", "setQueuePaused", "queue_resume"],
    ["packages/guardrails/src/send-check.ts", "syncGuardrailConfig", "guardrail_change"],
    ["packages/nodes/src/email-provider.ts", "ensureCampaign", "campaign_create"],
    ["packages/nodes/src/email-provider.ts", "launchApprovedCampaigns", "campaign_launch"],
  ];
  it.each(GUARDED)("%s %s guards %s", (file, fn, action) => {
    expect(fnBody(file, fn)).toContain(`assertAgentMay(`);
    expect(fnBody(file, fn)).toContain(`"${action}"`);
  });
  it("the send path guards send_start, and the registry refuses the watcher's and fixer's playbooks", () => {
    expect(src("packages/nodes/src/email-provider.ts")).toMatch(
      /assertAgentMay\(msg\.actor, "send_start"\)/,
    );
    expect(src("packages/infra/src/tools.ts")).toMatch(
      /deniedToolAction\(ctx\.task\.playbook, name\)/,
    );
  });
  it("every action class on the deny-list is guarded somewhere", () => {
    // Review fix 8: resuming, cap raises and pool top-ups are decision options, refused for the
    // watcher and the fixer inside apply() itself (AGENT_DENIED_OPTIONS), not only by decide().
    const viaApply = new Set(
      Object.values(AGENT_DENIED_OPTIONS).flatMap((o) => Object.values(o) as string[]),
    );
    for (const a of ["send_resume", "cap_raise", "pool_topup"])
      expect(viaApply.has(a), a).toBe(true);
    const guarded = new Set([...GUARDED.map((g) => g[2]), "send_start", ...viaApply]);
    for (const a of DENIED_ACTIONS) expect(guarded.has(a), a).toBe(true);
    const applyBody =
      code("packages/infra/src/decisions.ts").split("async function apply(")[1] ?? "";
    const head = applyBody.slice(0, applyBody.indexOf("switch (x.type)"));
    expect(head).toMatch(/AGENT_DENIED_OPTIONS\[x\.type\]\?\.\[option\]/);
    expect(head).toMatch(/assertAgentMay\(o\.by, denied\)/);
  });
  it("the options that resume, raise or top up are exactly the non-safe ones on their cards", () => {
    expect(AGENT_DENIED_OPTIONS.breaker?.resume).toBe("send_resume");
    expect(AGENT_DENIED_OPTIONS.pool_topup?.record).toBe("pool_topup");
    expect(AGENT_DENIED_OPTIONS.budget_split?.apply).toBe("cap_raise");
    expect(AGENT_DENIED_OPTIONS.top_up_or_pause?.keep_running).toBe("cap_raise");
    // Review follow-up L4 (2026-12-14): a ticket top-up and a spend-tier raise are cap raises too.
    expect(AGENT_DENIED_OPTIONS.ticket_budget?.top_up).toBe("cap_raise");
    expect(AGENT_DENIED_OPTIONS.spend_tier?.raise).toBe("cap_raise");
    // safe defaults are never denied (rule 19: a default spends and sends nothing)
    for (const opts of Object.values(AGENT_DENIED_OPTIONS))
      for (const k of Object.keys(opts))
        expect(["stay_paused", "keep", "cancel", "pause", "keep_paused"]).not.toContain(k);
  });
  it("no new code writes a kill switch, autonomy level, spend tier or the queue flag outside the guarded functions", () => {
    // Review fix 8 (2026-12-14), broadened: every controls write in the source is found (any spelling:
    // controls.set, controls["set"], a raw SQL write to the controls table), and its key must be a
    // known non-safety key. A safety key, or a key the test can't read (a variable), is allowed only in
    // the files listed here, each for the reason given.
    const ALLOWED = new Set([
      "packages/infra/src/controls.ts", // setKillSwitch, setQueuePaused (guarded); spend-cap pause
      "packages/infra/src/autonomy.ts", // promotePlaybook (guarded); auto-demote lowers only
      "packages/infra/src/promotion.ts", // reached only through decide (promotion card) or demotes
      "packages/infra/src/budget.ts", // setSpendTier (guarded); cap hit pauses; tier auto-reverts down
      "packages/infra/src/spend-gateway.ts", // cap hit on a shared cap: pauses only
      "packages/infra/src/decisions.ts", // apply(): only after decide (guarded); low runway pauses
      "packages/guardrails/src/fixes.ts", // FixerStorage: pauses the queue only
      "packages/infra/src/departments/probe.ts", // go-live marker, only after its dry run's verdict is logged
      "apps/agent-runner/src/sandbox.ts", // sandbox scenarios: switches a playbook OFF only
      "scripts/screens/seed.ts", // screenshot seed on a throwaway local DB, run by hand
      "scripts/screens/public-copy.ts", // screenshot copy on a throwaway local DB, run by hand
    ]);
    // Keys that are not part of the safety layer (bookkeeping, markers, schedules).
    const BENIGN =
      /^(K\.(phaseEnded|telegram|firstLoadLock)\b|moduleStatusKey\(|rateKey\(|timepointKey\(|marker$|ALLOCATION_CURRENT$|BACKFILL\.(approved|done)$|WAIT_KEY$|LAST_TICK$|flag$|["'`](watch:last_check|inbox:last_poll|provider:last_reply_answer)["'`]$)/;
    const SAFETY =
      /^(K\.(global|playbook|queuePaused|autonomy|spendTier|spendTierExpiry)\b|["'`](kill:|queue:|autonomy:|spend_tier))/;
    const CALL = /controls\s*(?:\.\s*set|\[\s*["'`]set["'`]\s*\])\s*\(\s*([^,]+?)\s*,/g;
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          if (["node_modules", "__tests__", "dist", "gates", ".wrangler"].includes(e.name))
            continue;
          walk(p);
        } else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
          const rel = p.slice(ROOT.length + 1);
          if (rel.startsWith("packages/storage/")) continue; // the storage adapter itself
          const text = readFileSync(p, "utf8");
          if (/\b(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+controls\b/i.test(text))
            hits.push(`${rel}: raw SQL write to controls`);
          for (const m of text.matchAll(CALL)) {
            const key = (m[1] ?? "").trim();
            if (BENIGN.test(key) && !SAFETY.test(key)) continue;
            if (!ALLOWED.has(rel)) hits.push(`${rel}: controls.set(${key}, ...)`);
          }
        }
      }
    };
    walk(join(ROOT, "packages"));
    walk(join(ROOT, "apps"));
    walk(join(ROOT, "scripts"));
    expect(hits).toEqual([]);
  });
  it("the broadened scan catches a planted kill-switch write, however it's spelled", () => {
    const CALL = /controls\s*(?:\.\s*set|\[\s*["'`]set["'`]\s*\])\s*\(\s*([^,]+?)\s*,/g;
    for (const planted of [
      'await storage.controls.set("kill:global", false, "fixer");',
      "await s.controls['set'](K.global, false, 'x');",
      "await s.controls.set(\n  someKey,\n  false, 'x');",
    ])
      expect([...planted.matchAll(CALL)].length, planted).toBe(1);
  });
});

describe("architecture: the watcher's checks and the fixer's list can't reach a writer or a model", () => {
  const FORBIDDEN =
    /\b(decide|setKillSwitch|setSpendTier|applyTicketBudget|promotePlaybook|setQueuePaused|launchApprovedCampaigns|ensureCampaign|registerOutreachTools|ToolRegistry|SmartleadEmailSender|ownerApprovals|transitionTicket)\b/;
  const imports = (rel: string) =>
    src(rel)
      .split("\n")
      .filter((l) => /^import |^} from |^\s+\w+,$/.test(l))
      .join("\n");
  it.each(["packages/guardrails/src/fixes.ts", "packages/infra/src/watcher/checks.ts"])(
    "%s imports no writer and no ModelClient",
    (rel) => {
      expect(imports(rel)).not.toMatch(FORBIDDEN);
      expect(code(rel)).not.toMatch(/ModelClient|\.complete\(/);
    },
  );
  it("the runner imports only the ticket writers it needs (open a fix ticket, close it) and no model", () => {
    const im = imports("packages/infra/src/watcher/run.ts");
    expect(im).not.toMatch(
      /\b(decide|setKillSwitch|setSpendTier|applyTicketBudget|promotePlaybook|setQueuePaused|launchApprovedCampaigns|ensureCampaign|ToolRegistry|ModelClient)\b/,
    );
    // It can close a fix ticket (done/failed) but approving is refused by the deny-list anyway.
    expect(src("packages/infra/src/watcher/run.ts")).not.toMatch(/"approved"/);
  });
  it("only explain.ts takes a ModelClient, and the checks module takes none", () => {
    expect(src("packages/infra/src/watcher/explain.ts")).toMatch(/ModelClient/);
    expect(fnBody("packages/infra/src/watcher/checks.ts", "runChecks")).not.toMatch(/model/i);
  });
});
