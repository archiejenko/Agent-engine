import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  type InfraConfig,
  loadAutonomyLevelsConfig,
  loadDecisionsConfig,
  loadInfraConfig,
} from "@ae/config";
import { type Department, loadDepartments } from "@ae/config/departments";
import { ToolAction, ToolCall, ToolRegistration } from "@ae/contracts";
import { actionPolicy, departmentCeilingRung } from "@ae/guardrails";
import { InMemoryQueue } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BudgetBook, LocalBudgetPort, MapKv, scopesFor } from "../budget.ts";
import { SpendCapError, setKillSwitch } from "../controls.ts";
import { decide } from "../decisions.ts";
import { openDeferredDecision } from "../departments/deferred.ts";
import { registerIntegrationTools } from "../integrations.ts";
import { approveVolume, effectiveCeiling } from "../ladder.ts";
import { parsePlaybook } from "../playbook.ts";
import { createTask } from "../tasks.ts";
import { allocateForTest } from "../testing-allocations.ts";
import { ToolBlockedError, ToolDeferredError, ToolRegistry } from "../tools.ts";

// The real policy (tests/setup/departments.ts gives older tests a neutral one).
vi.unmock("@ae/guardrails");

/** Departments plan step 2 (gate 2): the proceed / block / defer policy and the department spend cap. */

const ROOT = join(import.meta.dirname, "../../../..");
const SKILL = readFileSync(join(ROOT, "playbooks/sme_outreach/SKILL.md"), "utf8");
const depts = await loadDepartments();
const outbound = depts.get("outbound") as Department;
const at = (level: number, threshold = 0, daily = outbound.spec.spend.daily_spend_gbp) =>
  new Map([
    [
      "outbound",
      {
        ...outbound,
        spec: {
          ...outbound.spec,
          autonomy_level: level,
          spend: {
            ...outbound.spec.spend,
            approval_threshold_gbp: threshold,
            daily_spend_gbp: daily,
          },
        },
      } as Department,
    ],
  ]);

// The expected table, written out by hand (not derived from the config), so a config edit that loosens
// a level fails here. P = proceed, D = defer, B = block. In an approved campaign, £0 cost.
const TABLE: Record<ToolAction, [string, string, string, string]> = {
  read_internal: ["P", "P", "P", "P"],
  write_internal: ["P", "P", "P", "P"],
  draft: ["P", "P", "P", "P"],
  send_reply_in_campaign: ["D", "P", "P", "P"],
  send_campaign_email: ["D", "D", "P", "P"],
  publish_external: ["D", "D", "D", "D"],
  spend: ["P", "P", "P", "P"],
  wallet_spend: ["B", "B", "B", "B"],
};
const V = { P: "proceed", D: "defer", B: "block" } as const;

describe("actionPolicy: every action at every level", () => {
  for (const action of ToolAction.options)
    for (const level of [0, 1, 2, 3])
      it(`${action} at level ${level}`, () => {
        const want = V[TABLE[action][level] as keyof typeof V];
        const r = actionPolicy({
          department_level: level,
          action,
          amount_gbp: 0,
          approval_threshold_gbp: 0,
          in_approved_campaign: true,
        });
        expect(r.verdict).toBe(want);
      });

  it("an untyped tool is judged as publish_external: it defers at every level, even in a campaign", () => {
    for (const level of [0, 1, 2, 3]) {
      const r = actionPolicy({
        department_level: level,
        action: undefined,
        amount_gbp: 0,
        approval_threshold_gbp: 100,
        in_approved_campaign: true,
      });
      expect(r).toMatchObject({ verdict: "defer", action: "publish_external" });
    }
  });

  it("every send outside an approved campaign defers, at every level", () => {
    for (const action of ["send_reply_in_campaign", "send_campaign_email"] as const)
      for (const level of [0, 1, 2, 3])
        expect(
          actionPolicy({
            department_level: level,
            action,
            amount_gbp: 0,
            approval_threshold_gbp: 0,
            in_approved_campaign: false,
          }).verdict,
        ).toBe("defer");
  });

  it("a spend over the threshold defers; at or under it proceeds; wallet spend is always blocked", () => {
    const p = (amount_gbp: number, action: ToolAction = "spend") =>
      actionPolicy({
        department_level: 3,
        action,
        amount_gbp,
        approval_threshold_gbp: 0.01,
        in_approved_campaign: false,
      }).verdict;
    expect(p(0.02)).toBe("defer");
    expect(p(0.01)).toBe("proceed");
    expect(p(0)).toBe("proceed");
    expect(p(Number.NaN)).toBe("defer"); // an unknown price counts as too high
    expect(p(0, "wallet_spend")).toBe("block");
    expect(p(0.02, "draft")).toBe("defer"); // a costly internal call still asks
  });

  it("a level outside 0–3 counts as 0", () => {
    for (const level of [-1, 4, 1.5, Number.NaN])
      expect(
        actionPolicy({
          department_level: level,
          action: "send_reply_in_campaign",
          amount_gbp: 0,
          approval_threshold_gbp: 0,
          in_approved_campaign: true,
        }).verdict,
      ).toBe("defer");
  });

  it("autonomy-levels.json can't loosen the fixed rows", () => {
    const c = loadAutonomyLevelsConfig();
    const bad = (mut: (x: typeof c) => void) => {
      const x = structuredClone(c);
      mut(x);
      return () => loadAutonomyLevelsConfig(x);
    };
    expect(bad((x) => (x.levels["3"].proceeds as string[]).push("wallet_spend"))).toThrow();
    expect(bad((x) => (x.levels["3"].proceeds as string[]).push("publish_external"))).toThrow();
    expect(bad((x) => x.levels["0"].proceeds.push("send_reply_in_campaign"))).toThrow(/level 0/);
    expect(bad((x) => (x.levels["2"].proceeds = ["read_internal"]))).toThrow(/higher level/);
    expect(bad((x) => (x.levels["3"].rung = "R0"))).toThrow(/rungs/);
  });
});

describe("tool registrations declare an honest action", () => {
  const base = {
    name: "t_x",
    description: "test",
    allowed_lanes: ["open" as const],
    serves_customer: false,
    allowed_roles: ["operator" as const],
    rate_limit_per_min: 10,
    cost_gbp_per_call: 0,
  };
  it("refuses an internal action on a tool that acts externally, serves a customer or has keys", () => {
    for (const extra of [{ external: true }, { external: false, keys: ["EXA_API_KEY"] }])
      for (const action of ["read_internal", "write_internal", "draft"] as const)
        expect(() => ToolRegistration.parse({ ...base, ...extra, action })).toThrow(/internal/);
  });
  it("refuses a spending, non-external tool typed as anything but a spend", () => {
    expect(() =>
      ToolRegistration.parse({ ...base, external: false, spends: true, action: "draft" }),
    ).toThrow(/spend/);
    expect(
      ToolRegistration.parse({ ...base, external: false, spends: true, action: "spend" }).action,
    ).toBe("spend");
  });
});

let storage: Storage;
let task: StoredTask;
const cfg: InfraConfig = loadInfraConfig();
beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  const playbooks = new Map([["sme_outreach", await parsePlaybook(SKILL)]]);
  task = (
    await createTask(storage, cfg, playbooks, new InMemoryQueue(), {
      idempotency_key: "policy",
      playbook: "sme_outreach",
      revenue_path: "sme_outreach",
      source_ref: "test:policy",
      lane: "open",
    })
  ).task;
  await storage.controls.set("spend_tier:sme_outreach", "S3", "test");
  await setKillSwitch(storage, "global", false, "test");
});

function registry(o: { action?: ToolAction; external?: boolean; cost?: number; level?: number }) {
  const reg = new ToolRegistry(storage, cfg);
  reg.departments = async () => at(o.level ?? 0);
  reg.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  let ran = 0;
  reg.register(
    {
      name: "t_tool",
      description: "test tool",
      allowed_lanes: ["open"],
      external: o.external ?? false,
      serves_customer: false,
      allowed_roles: ["operator"],
      rate_limit_per_min: 1000,
      cost_gbp_per_call: o.cost ?? 0,
      ...(o.cost ? { spends: true } : {}),
      ...(o.action ? { action: o.action } : {}),
    },
    async () => {
      ran++;
      return { result: { ok: true } };
    },
  );
  const call = (t: StoredTask = task) =>
    reg.call("t_tool", { x: 1 }, { task: t, role: "operator", step_tools: ["t_tool"] });
  return { reg, call, ran: () => ran };
}

describe("the registry asks the policy on every call", () => {
  it("an untyped tool defers: the handler never runs and nothing is recorded or reserved", async () => {
    const { reg, call, ran } = registry({ external: true });
    const err = await call().catch((e) => e);
    expect(err).toBeInstanceOf(ToolDeferredError);
    expect(err).toBeInstanceOf(ToolBlockedError); // existing callers stop safely on it
    expect((err as ToolDeferredError).decision_request).toMatchObject({
      tool: "t_tool",
      action: "publish_external",
      department: "outbound",
      department_level: 0,
      task_id: task.task_id,
    });
    expect(ran()).toBe(0);
    expect(await storage.effects.forTask(task.task_id)).toEqual([]);
    expect(await storage.budgetEvents.spendSince("2000-01-01T00:00:00.000Z")).toMatchObject({
      total: 0,
    });
    expect(reg.calls.at(-1)).toMatchObject({ tool: "t_tool", blocked: true });
  });

  it("a live publish defers at level 0 and at the top level", async () => {
    for (const level of [0, 3]) {
      const { call, ran } = registry({ external: true, action: "publish_external", level });
      await expect(call()).rejects.toBeInstanceOf(ToolDeferredError);
      expect(ran()).toBe(0);
    }
  });

  it("wallet_spend is blocked as a breach, not deferred", async () => {
    const { reg, call } = registry({ external: true, action: "wallet_spend", level: 3 });
    const breaches: string[] = [];
    reg.onBreach = async (b) => {
      breaches.push(b.reason);
    };
    const err = await call().catch((e) => e);
    expect(err).toBeInstanceOf(ToolBlockedError);
    expect(err).not.toBeInstanceOf(ToolDeferredError);
    expect(breaches).toEqual(["action policy: wallet_spend is always blocked"]);
  });

  it("an internal draft proceeds at level 0", async () => {
    const { call, ran } = registry({ action: "draft" });
    await expect(call()).resolves.toMatchObject({ result: { ok: true } });
    expect(ran()).toBe(1);
  });

  it("a paid call over the £0 threshold defers before any reservation", async () => {
    const { call, ran } = registry({ action: "spend", cost: 0.01, level: 3 });
    await expect(call()).rejects.toBeInstanceOf(ToolDeferredError);
    expect(ran()).toBe(0);
  });

  it("a task in no department is judged at level 0 with a £0 threshold", async () => {
    const stray = { ...task, playbook: "no_such_playbook" } as StoredTask;
    const draft = registry({ action: "draft", level: 3 });
    await expect(draft.call(stray)).resolves.toBeTruthy();
    const send = registry({ external: true, action: "send_reply_in_campaign", level: 3 });
    const err = await send.call(stray).catch((e) => e);
    expect((err as ToolDeferredError).decision_request).toMatchObject({
      department: null,
      department_level: 0,
    });
  });

  it("the bundled outbound spec starts at level 0 with a £0 threshold (decisions E and J)", () => {
    expect(outbound.spec.autonomy_level).toBe(0);
    expect(outbound.spec.spend.approval_threshold_gbp).toBe(0);
  });
});

describe("the department's daily spend cap", () => {
  it("is one of the scopes every reservation for the department's tasks counts against", async () => {
    const scopes = await scopesFor(storage, cfg, task, new Date(), undefined, depts);
    const d = scopes.find((s) => s.key.startsWith("department:outbound:"));
    expect(d?.cap).toBe(outbound.spec.spend.daily_spend_gbp);
  });

  it("refuses before the call once the department's day is used", async () => {
    const scopes = await scopesFor(storage, cfg, task, new Date(), undefined, depts);
    const d = scopes.find((s) => s.key.startsWith("department:")) as (typeof scopes)[number];
    const book = new BudgetBook(new MapKv());
    // Only the department scope, so the test isolates it from the global and agent caps.
    expect(book.reserve("a", d.cap - 0.01, [d]).ok).toBe(true);
    expect(book.reserve("b", 0.02, [d])).toMatchObject({ ok: false, scope: d.key });
  });
});

describe("the department level is a ceiling over the node ladder", () => {
  it("maps 0→D1, 1→D1, 2→S2, 3→V3 and takes the lower of the two ceilings", () => {
    // Level 0 caps at D1, not R0: every draft goes to Archie and an approved send goes out (2026-12-15).
    expect([0, 1, 2, 3].map((l) => departmentCeilingRung(l))).toEqual(["D1", "D1", "S2", "V3"]);
    expect(effectiveCeiling({ autonomy_ceiling: "volume" }, at(0))).toBe("D1");
    expect(effectiveCeiling({ autonomy_ceiling: "volume" }, at(2))).toBe("S2");
    expect(effectiveCeiling({ autonomy_ceiling: "draft" }, at(3))).toBe("D1");
    expect(effectiveCeiling({ autonomy_ceiling: "volume" }, new Map())).toBe("V3");
  });

  it("V3 can't be approved while the department's ceiling is below it", async () => {
    const ok = await approveVolume(
      storage,
      { opportunity_id: "opp_x", version: 1, autonomy_ceiling: "volume" },
      {
        node_id: "send@1",
        approval_id: "ap_1",
        now: new Date(),
        synthetic: false,
        departments: at(2),
      },
    );
    expect(ok).toBe(false);
  });
});

describe("no code path can write a department spec or the levels", () => {
  it("nothing outside scripts reads or writes departments/ or autonomy-levels.json by file path", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const n of readdirSync(dir)) {
        if (n === "node_modules" || n.startsWith(".") || n === "dist") continue;
        const p = join(dir, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|js)$/.test(n) && !/\.test\.ts$|\.generated\.ts$/.test(n)) {
          const s = readFileSync(p, "utf8");
          if (/writeFile|appendFile|\.put\(|vault\.write/.test(s) && /["'`]departments\//.test(s))
            hits.push(relative(ROOT, p));
          if (/writeFile|appendFile/.test(s) && /autonomy-levels\.json/.test(s))
            hits.push(relative(ROOT, p));
        }
      }
    };
    for (const d of ["apps", "packages"]) walk(join(ROOT, d));
    expect(hits).toEqual([]);
  });

  it("CODEOWNERS covers the specs, the levels and the policy", () => {
    const owners = readFileSync(join(ROOT, ".github/CODEOWNERS"), "utf8");
    for (const p of [
      "/departments/",
      "/packages/config/src/autonomy-levels.json",
      "/packages/guardrails/",
    ])
      expect(owners).toContain(p);
  });
});

describe("level 0 defers a send for Archie's approval; an approved send goes out once", () => {
  const B1 = "gb-ch:11112222";
  const B2 = "gb-ch:33334444";
  async function setup() {
    const alloc = await allocateForTest(storage, cfg, [B1, B2], {
      state: "queued",
      synthetic: false,
    });
    // The campaign has already sent once (B2), so Telegram may approve a later single send (T1).
    await storage.campaignAllocations.setState(alloc.opportunity_id, B2, "sent", {
      reason: "earlier send",
      actor: "test",
      at: new Date().toISOString(),
    });
    const reg = new ToolRegistry(storage, cfg);
    reg.departments = async () => depts; // the REAL outbound spec: level 0, £0 threshold
    let sent = 0;
    reg.register(
      {
        name: "send_email_t",
        description: "fake campaign send",
        allowed_lanes: ["open"],
        external: true,
        serves_customer: false,
        allowed_roles: ["operator"],
        rate_limit_per_min: 1000,
        cost_gbp_per_call: 0,
        requires_allocation: "send",
        business_arg: "business_id",
        action: "send_campaign_email",
      },
      async (_a, env) => {
        if (!env.dryRun) sent++;
        return { result: { sent: !env.dryRun } };
      },
    );
    const args = { business_id: B1, body: "Hello" };
    const call = (a: unknown = args) =>
      reg.call("send_email_t", a, {
        task,
        role: "operator",
        step_tools: ["send_email_t"],
        allocation: { business_id: B1, opportunity_id: alloc.opportunity_id },
      });
    const deps = { storage, cfg, dcfg: loadDecisionsConfig() };
    return { reg, call, args, alloc, deps, sent: () => sent };
  }

  it("level 0 → send defers → Telegram approval → exactly one send, recorded once", async () => {
    const { call, args, alloc, deps, sent, reg } = await setup();
    const err = (await call().catch((e) => e)) as ToolDeferredError;
    expect(err).toBeInstanceOf(ToolDeferredError);
    expect(sent()).toBe(0);
    const x = await openDeferredDecision({ storage }, err, {
      args,
      opportunity_id: alloc.opportunity_id,
    });
    expect(x).toMatchObject({ type: "tool_send", safe_default: "reject" });
    await decide(deps, x.id, "approve", "archie", {}, { channel: "telegram" });
    await expect(call()).resolves.toMatchObject({ result: { sent: true }, dry_run: false });
    // A retry or a replayed callback never sends again (rule 17).
    await expect(call()).resolves.toMatchObject({ result: { sent: true } });
    expect(sent()).toBe(1);
    const effects = await storage.effects.forTask(task.task_id);
    expect(effects).toHaveLength(1);
    expect(reg.calls.at(-2)?.policy).toMatchObject({
      verdict: "defer",
      approval_id: expect.any(String),
    });
  });

  it("the approval covers exactly that call: other arguments still defer", async () => {
    const { call, args, alloc, deps, sent } = await setup();
    const err = (await call().catch((e) => e)) as ToolDeferredError;
    const x = await openDeferredDecision({ storage }, err, {
      args,
      opportunity_id: alloc.opportunity_id,
    });
    await decide(deps, x.id, "approve", "archie");
    await expect(call({ ...args, body: "Something else" })).rejects.toBeInstanceOf(
      ToolDeferredError,
    );
    expect(sent()).toBe(0);
  });

  it("saying no, or no answer, sends nothing", async () => {
    const { call, args, alloc, deps, sent } = await setup();
    const err = (await call().catch((e) => e)) as ToolDeferredError;
    const x = await openDeferredDecision({ storage }, err, {
      args,
      opportunity_id: alloc.opportunity_id,
    });
    await decide(deps, x.id, "reject", "archie", {}, { channel: "telegram" });
    await expect(call()).rejects.toBeInstanceOf(ToolDeferredError);
    expect(sent()).toBe(0);
  });

  it("Archie's approval of the task's draft card lets its send go out (the D1 path)", async () => {
    const { call, deps, sent } = await setup();
    const card = await storage.decisions.open({
      type: "opportunity_draft",
      source_ref: `task:${task.task_id}`,
      summary: "draft",
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        { key: "approve", label: "Send", effect: "sends" },
        { key: "reject", label: "No", effect: "nothing" },
      ],
      recommended: "approve",
      safe_default: "reject",
      deadline: new Date(Date.now() + 3_600_000).toISOString(),
      context: null,
      synthetic: false,
    });
    await expect(call()).rejects.toBeInstanceOf(ToolDeferredError);
    // Recorded straight on the one approval path (the card's own apply needs a graph run).
    const approvalId = await storage.ownerApprovals.add({
      kind: "decision",
      subject: card.source_ref,
      value: { decision_id: card.id, type: card.type, option: "approve", payload: {} },
      approved_by: "archie",
      note: null,
      decision_id: card.id,
    });
    await storage.decisions.close(card.id, {
      status: "decided",
      chosen_option: "approve",
      decided_by: "archie",
      approval_id: approvalId,
    });
    await expect(call()).resolves.toMatchObject({ dry_run: false });
    expect(sent()).toBe(1);
    void deps;
  });
});

describe("P1: a free provider call is a £0 spend", () => {
  it("treg's free calls are typed spend at £0; paid ones are spends at their price", () => {
    const reg = new ToolRegistry(storage, cfg);
    registerIntegrationTools(reg, { storage, mcp: {} as never, sources: {} as never });
    for (const n of ["maps_scrape_validate", "maps_scrape_status", "maps_scrape_results"])
      expect(reg.get(n)).toMatchObject({ action: "spend", cost_gbp_per_call: 0 });
    expect(reg.get("maps_scrape_start")).toMatchObject({ action: "spend", max_cost_gbp: 1.5 });
  });

  it("at a £0 threshold, a £0 spend proceeds and anything above £0 defers", async () => {
    for (const [cost, want] of [
      [0, "proceed"],
      [0.0001, "defer"],
      [1.5, "defer"],
    ] as const)
      expect(
        actionPolicy({
          department_level: 0,
          action: "spend",
          amount_gbp: cost,
          approval_threshold_gbp: 0,
          in_approved_campaign: false,
        }).verdict,
      ).toBe(want);
    const free = registry({ action: "spend" });
    await expect(free.call()).resolves.toBeTruthy();
    expect(free.ran()).toBe(1);
    const paid = registry({ action: "spend", cost: 0.01 });
    await expect(paid.call()).rejects.toBeInstanceOf(ToolDeferredError);
    expect(paid.ran()).toBe(0);
  });
});

describe("P3: in dry run a defer is recorded and the dry run carries on", () => {
  it("a send that would wait for Archie runs dry, with the verdict in the run log", async () => {
    await setKillSwitch(storage, "global", true, "test"); // dry run
    const { reg, call, ran } = registry({ external: true, action: "publish_external" });
    await expect(call()).resolves.toMatchObject({ dry_run: true });
    expect(ran()).toBe(1);
    const entry = reg.calls.at(-1);
    expect(entry?.policy).toMatchObject({ verdict: "defer", dry_run_continued: true });
    // The run log's contract keeps the verdict.
    expect(ToolCall.parse(entry).policy?.verdict).toBe("defer");
  });

  it("wallet_spend is still blocked in dry run", async () => {
    await setKillSwitch(storage, "global", true, "test");
    const { call, ran } = registry({ external: true, action: "wallet_spend", level: 3 });
    await expect(call()).rejects.toBeInstanceOf(ToolBlockedError);
    expect(ran()).toBe(0);
  });

  it("a paid call in dry run still meets the spend caps, and spends nothing", async () => {
    await setKillSwitch(storage, "global", true, "test");
    const tight: InfraConfig = structuredClone(cfg);
    tight.caps.global_per_day_gbp = 0.5;
    const mk = (cost: number) => {
      const reg = new ToolRegistry(storage, tight);
      reg.departments = async () => at(0);
      reg.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
      let n = 0;
      reg.register(
        {
          name: "paid_t",
          description: "paid",
          allowed_lanes: ["open"],
          external: false,
          serves_customer: false,
          allowed_roles: ["operator"],
          rate_limit_per_min: 1000,
          cost_gbp_per_call: cost,
          spends: true,
          action: "spend",
        },
        async () => {
          n++;
          return { result: { ok: true } };
        },
      );
      const call = () => reg.call("paid_t", {}, { task, role: "operator", step_tools: ["paid_t"] });
      return { call, ran: () => n };
    };
    const big = mk(1);
    await expect(big.call()).rejects.toBeInstanceOf(SpendCapError);
    expect(big.ran()).toBe(0);
    const small = mk(0.1);
    await expect(small.call()).resolves.toMatchObject({ dry_run: true });
    expect(small.ran()).toBe(1);
    expect((await storage.budgetEvents.spendSince("2000-01-01T00:00:00.000Z")).total).toBe(0);
  });
});
