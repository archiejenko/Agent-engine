import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { type InfraConfig, loadAutonomyLevelsConfig, loadInfraConfig } from "@ae/config";
import { type Department, loadDepartments } from "@ae/config/departments";
import { ToolAction, ToolRegistration } from "@ae/contracts";
import { actionPolicy, departmentCeilingRung } from "@ae/guardrails";
import { InMemoryQueue } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BudgetBook, LocalBudgetPort, MapKv, scopesFor } from "../budget.ts";
import { setKillSwitch } from "../controls.ts";
import { approveVolume, effectiveCeiling } from "../ladder.ts";
import { parsePlaybook } from "../playbook.ts";
import { createTask } from "../tasks.ts";
import { ToolBlockedError, ToolDeferredError, ToolRegistry } from "../tools.ts";

// The real policy (tests/setup/departments.ts gives older tests a neutral one).
vi.unmock("@ae/guardrails");

/** Departments plan step 2 (gate 2): the proceed / block / defer policy and the department spend cap. */

const ROOT = join(import.meta.dirname, "../../../..");
const SKILL = readFileSync(join(ROOT, "playbooks/sme_outreach/SKILL.md"), "utf8");
const depts = await loadDepartments();
const outbound = depts.get("outbound") as Department;
const at = (level: number, threshold = 0, daily = outbound.spec.spend.daily_model_gbp) =>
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
            daily_model_gbp: daily,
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

  it("a deferred call stays deferred in dry run and at the top level", async () => {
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
    expect(d?.cap).toBe(outbound.spec.spend.daily_model_gbp);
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
  it("maps 0→R0, 1→D1, 2→S2, 3→V3 and takes the lower of the two ceilings", () => {
    expect([0, 1, 2, 3].map((l) => departmentCeilingRung(l))).toEqual(["R0", "D1", "S2", "V3"]);
    expect(effectiveCeiling({ autonomy_ceiling: "volume" }, at(0))).toBe("R0");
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
