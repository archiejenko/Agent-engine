import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type InfraConfig, loadInfraConfig } from "@ae/config";
import { InMemoryQueue } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { BudgetBook, LocalBudgetPort, MapKv, scopesFor } from "../budget.ts";
import { setKillSwitch } from "../controls.ts";
import { parsePlaybook } from "../playbook.ts";
import { createTask } from "../tasks.ts";
import { ToolRegistry } from "../tools.ts";

/**
 * Archie, 2026-12-12: the global daily cap is the hard ceiling for all spend. No spend tier, playbook
 * cap or task budget can take a day's paid calls past it, and no paid tool runs live without reserving
 * against it first.
 */
const SKILL = readFileSync(
  join(import.meta.dirname, "../../../../playbooks/sme_outreach/SKILL.md"),
  "utf8",
);
// A tight global cap (£0.25) under the task's own £0.40 budget, and a playbook at S3 (£60).
const cfg: InfraConfig = (() => {
  const c = structuredClone(loadInfraConfig());
  c.caps.global_per_day_gbp = 0.25;
  return c;
})();

let storage: Storage;
let task: StoredTask;
beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  const playbooks = new Map([["sme_outreach", await parsePlaybook(SKILL)]]);
  task = (
    await createTask(storage, cfg, playbooks, new InMemoryQueue(), {
      idempotency_key: "cap",
      playbook: "sme_outreach",
      revenue_path: "sme_outreach",
      source_ref: "test:cap",
      lane: "open",
    })
  ).task;
  // The tier is stored directly (as an approved raise would leave it): the test is about the ceiling.
  await storage.controls.set("spend_tier:sme_outreach", "S3", "test");
  await setKillSwitch(storage, "global", false, "test");
});

/** A paid tool with a FIXED price (no max_cost_gbp): the kind that used to skip the reservation. */
function registry(budget: boolean) {
  const reg = new ToolRegistry(storage, cfg);
  let calls = 0;
  reg.register(
    {
      name: "paid_lookup",
      description: "A fixed-price paid lookup (test)",
      allowed_lanes: ["open"],
      external: false,
      serves_customer: false,
      allowed_roles: ["researcher"],
      rate_limit_per_min: 1000,
      cost_gbp_per_call: 0.1,
      spends: true,
      action: "spend",
    },
    async () => {
      calls++;
      return { result: { ok: true } };
    },
  );
  if (budget) reg.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  return { reg, calls: () => calls };
}
const call = (reg: ToolRegistry, n: number) =>
  reg.call("paid_lookup", { n }, { task, role: "researcher", step_tools: ["paid_lookup"] });

describe("the global daily cap is the ceiling", () => {
  it("a playbook's tier cap above the global cap never lifts the day's ceiling", async () => {
    const scopes = await scopesFor(storage, cfg, task, new Date());
    const playbook = scopes.find((s) => s.key.startsWith("playbook:"));
    const global = scopes.find((s) => s.key.startsWith("global:"));
    expect(playbook?.cap).toBe(cfg.caps.spend_tiers.S3);
    expect(global?.cap).toBe(0.25);
    // Every reservation carries the global scope, so the lower cap binds.
    const book = new BudgetBook(new MapKv());
    expect(book.reserve("a", 0.2, scopes).ok).toBe(true);
    expect(book.reserve("b", 0.1, scopes)).toMatchObject({ ok: false, scope: global?.key });
  });

  it("a fixed-price paid tool reserves before it runs and stops at the global cap", async () => {
    const { reg, calls } = registry(true);
    for (const n of [1, 2]) await call(reg, n); // 2 × £0.10 = £0.20 of the £0.25 day
    await expect(call(reg, 3)).rejects.toThrow(/budget global:/);
    expect(calls()).toBe(2);
    // The refusal pauses the queue and alerts, like any cap.
    // Review M1: a cap refusal pauses paid work under its own key, never queue:paused.
    expect(await storage.controls.get("queue:budget_paused")).toBe(true);
    expect(await storage.controls.get("queue:paused")).not.toBe(true);
  });

  it("a paid tool can't run live with no budget to reserve against", async () => {
    const { reg, calls } = registry(false);
    await expect(call(reg, 1)).rejects.toThrow(/no budget to reserve/);
    expect(calls()).toBe(0);
  });
});
