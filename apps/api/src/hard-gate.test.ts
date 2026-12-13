import { join } from "node:path";
import { AgentService, buildSyntheticWorld, fakeModel, loadPlaybooks } from "@ae/agent-runner";
import { loadDecisionsConfig, loadInfraConfig } from "@ae/config";
import { GatedAction } from "@ae/contracts";
import { AllocationRefused, checkAllocation } from "@ae/guardrails";
import {
  allocateForTest,
  createTask,
  decide,
  setKillSwitch,
  syncDecisions,
  ToolBlockedError,
} from "@ae/infra";
import { FakeEmailSender } from "@ae/ports";
import type { DecisionRow, Storage, StoredTask } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { entity, opportunityHarness } from "./gates/opportunity-harness.ts";

/**
 * THE HARD-GATE TEST (PLAN-outbound.md §7; run every outbound phase from 3 on). A business with
 * contacts and verified facts but no campaign allocation Archie approved is tried through every entry
 * point (the tool registry, the graph, the API and the playbook runner) for every gated action: enrich,
 * report, verify, find contacts, write, letter and send. Everything is refused, with every kill switch
 * OFF (so a refusal is never just a dry run), and nothing happens: no effect, no cost event, no email,
 * no letter, no touch.
 */

const PLAYBOOKS = join(import.meta.dirname, "../../../playbooks");

async function count(storage: Storage, table: string): Promise<number> {
  const d = (storage as unknown as { driver: { all: (sql: string) => Promise<{ n: number }[]> } })
    .driver;
  return Number((await d.all(`SELECT COUNT(*) AS n FROM ${table}`))[0]?.n ?? 0);
}

/** Everything a touched business would leave behind. */
async function footprint(storage: Storage, email: FakeEmailSender) {
  return {
    effects: await count(storage, "external_effects"),
    cost_events: await count(storage, "cost_events"),
    outbox: await count(storage, "outbox"),
    touches: await count(storage, "touches"),
    letters: await count(storage, "letters"),
    allocations: await count(storage, "campaign_allocations"),
    emails: email.sent.length,
  };
}
const NOTHING = {
  effects: 0,
  cost_events: 0,
  outbox: 0,
  touches: 0,
  letters: 0,
  allocations: 0,
  emails: 0,
};

/** A synthetic world with NO campaign allocation, one company with facts and an email, all switches off. */
async function unapprovedWorld() {
  const storage = await openSqliteStorage(":memory:");
  const model = fakeModel();
  await buildSyntheticWorld(storage, model, { count: 20, seed: 11, allocate: false });
  const company = (await storage.facts.listCurrent({ status: "verified", limit: 1, offset: 0 }))
    .rows[0]?.entity_id as string;
  const email = new FakeEmailSender();
  const service = new AgentService({
    storage,
    playbooks: await loadPlaybooks(PLAYBOOKS),
    model,
    email,
  });
  await setKillSwitch(storage, "global", false, "hard-gate test: refusals must not be dry runs");
  for (const p of ["sme_outreach", "sme_letter"])
    await setKillSwitch(storage, { playbook: p }, false, "hard-gate test");
  // The world build records its own fake-model costs: the footprint counts from here.
  const base = await footprint(storage, email);
  const touched = async () => {
    const now = await footprint(storage, email);
    return Object.fromEntries(
      Object.entries(now).map(([k, v]) => [k, v - ((base as Record<string, number>)[k] ?? 0)]),
    );
  };
  return { storage, service, email, company, touched };
}

describe("the hard gate: an unapproved business is touched by nothing", () => {
  it("the gate itself refuses every action for a business with no allocation", async () => {
    const { storage, company } = await unapprovedWorld();
    for (const action of GatedAction.options) {
      const r = await checkAllocation(storage, { business_id: company, action });
      expect(r.allowed, action).toBe(false);
    }
  });

  it("passes: an approved allocation opens exactly the actions its state allows, then closes", async () => {
    const { storage, company } = await unapprovedWorld();
    const a = await allocateForTest(storage, loadInfraConfig(), [company], { state: "approved" });
    const allowed = async () =>
      (
        await Promise.all(
          GatedAction.options.map(async (action) =>
            (
              await checkAllocation(storage, { business_id: company, action })
            ).allowed
              ? action
              : null,
          ),
        )
      ).filter(Boolean);
    // Approved: enrichment only; nothing is written or sent yet.
    expect(await allowed()).toEqual(
      GatedAction.options.filter((x) =>
        ["enrich", "report", "verify_email", "contacts_find"].includes(x),
      ),
    );
    const at = { reason: "test", actor: "test", at: new Date().toISOString() };
    await storage.campaignAllocations.setState(a.opportunity_id, `gb-ch:${company}`, "queued", at);
    // Queued: everything (enrichment can still finish before the write).
    expect(await allowed()).toEqual([...GatedAction.options]);
    // Another opportunity's campaign doesn't open it.
    expect(
      (
        await checkAllocation(storage, {
          business_id: company,
          opportunity_id: "opp_other",
          action: "send",
        })
      ).allowed,
    ).toBe(false);
    await storage.campaignAllocations.setState(
      a.opportunity_id,
      `gb-ch:${company}`,
      "released",
      at,
    );
    expect(await allowed()).toEqual([]);
  });

  it("tool registry: every allocation-gated tool is refused, live, before it runs", async () => {
    const { storage, service, company, touched } = await unapprovedWorld();
    const gated = service.tools.list().filter((t) => t.requires_allocation);
    // Every per-business action we have a tool for today: contacts, verify, send and letter.
    // (people_search: the US name lookup, bias #50 fix, 2026-12-07.)
    expect(gated.map((t) => [t.name, t.requires_allocation]).sort()).toEqual([
      ["people_email_find", "contacts_find"],
      ["people_search", "contacts_find"],
      ["prepare_letter", "letter"],
      ["send_email", "send"],
      ["verify_email", "verify_email"],
    ]);
    const taskIn = async (lane: "open" | "paid_own_use") =>
      (
        await createTask(storage, loadInfraConfig(), service.playbooks, service.queue, {
          idempotency_key: `hard-gate:tools:${lane}`,
          playbook: "sme_outreach",
          revenue_path: "sme_outreach",
          source_ref: `test:entity:${company}`,
          lane,
        })
      ).task as StoredTask;
    const tasks = { open: await taskIn("open"), paid_own_use: await taskIn("paid_own_use") };
    for (const t of gated) {
      // A task in a lane the tool allows, so the only thing left to refuse it is the gate.
      const task = t.allowed_lanes.includes("open") ? tasks.open : tasks.paid_own_use;
      // Named in the call's context, in the arguments, or not at all: always refused.
      for (const ctx of [{ business_id: company }, undefined]) {
        const err = await service.tools
          .call(
            t.name,
            {
              entity_id: company,
              email: "info@company.example",
              domain: "company.example",
              company_domain: "company.example",
              title: "Owner",
            },
            {
              task,
              role: t.allowed_roles[0] as never,
              step_tools: [t.name],
              ...(ctx ? { allocation: ctx } : {}),
            },
          )
          .then(
            () => null,
            (e) => e,
          );
        expect(err, t.name).toBeInstanceOf(ToolBlockedError);
        expect((err as ToolBlockedError).reason, t.name).toMatch(
          /allocation gate|names no business/,
        );
      }
    }
    expect(await touched()).toEqual(NOTHING);
  });

  it("playbook runner: sme_outreach and sme_letter run no step for the company", async () => {
    const { storage, service, company, touched } = await unapprovedWorld();
    for (const playbook of ["sme_outreach", "sme_letter"]) {
      const { task } = await createTask(
        storage,
        loadInfraConfig(),
        service.playbooks,
        service.queue,
        {
          idempotency_key: `hard-gate:${playbook}`,
          playbook,
          revenue_path: "sme_outreach",
          source_ref: `test:entity:${company}`,
          lane: "open",
        },
      );
      await service.runQueued();
      const after = await storage.tasks.get((task as StoredTask).task_id);
      expect(after?.status, playbook).toBe("failed");
      expect(after?.error ?? "", playbook).toMatch(/not allowed to (write|letter)/);
      expect(await storage.runLog.forTask((task as StoredTask).task_id)).toHaveLength(0);
    }
    expect(await touched()).toEqual(NOTHING);
  });

  it("graph: an opportunity touch is refused before it starts; nothing is briefed, written or sent", async () => {
    const h = await opportunityHarness({ allocate: false });
    await h.sign();
    await h.seed(1);
    const before = await count(h.storage, "cost_events");
    const effectsBefore = await count(h.storage, "external_effects");
    const r = await h.service.startOpportunityTouch(entity(1), { holdout: false });
    expect(r.task).toBeNull(); // refused before a touch, a task or a run exists
    expect(r.refused).toMatch(/not in an approved campaign/);
    await h.drain();
    expect(await count(h.storage, "cost_events")).toBe(before);
    expect(await count(h.storage, "external_effects")).toBe(effectsBefore);
    expect(h.email.sent).toHaveLength(0);
    expect(
      (await h.storage.touchesForBusiness(`gb-ch:${entity(1)}`)).filter((x) => x.status === "sent"),
    ).toHaveLength(0);
  });

  it("API: approving a draft through /api/decisions/:id/decide sends nothing once the allocation is gone", async () => {
    // A draft made while the company WAS allocated; the allocation is then released (lead burn).
    const { storage, service, email, company } = await unapprovedWorld();
    const cfg = loadInfraConfig();
    const a = await allocateForTest(storage, cfg, [company], { synthetic: true });
    const { task } = await createTask(storage, cfg, service.playbooks, service.queue, {
      idempotency_key: "hard-gate:api",
      playbook: "sme_outreach",
      revenue_path: "sme_outreach",
      source_ref: `test:entity:${company}`,
      lane: "open",
    });
    await service.runQueued();
    expect((await storage.tasks.get((task as StoredTask).task_id))?.status).toBe(
      "awaiting_approval",
    );
    await storage.campaignAllocations.setState(a.opportunity_id, `gb-ch:${company}`, "released", {
      reason: "hard-gate test",
      actor: "test",
      at: new Date().toISOString(),
    });
    const d = await count(storage, "cost_events");
    const e0 = await count(storage, "external_effects");
    const dd = { storage, cfg, dcfg: loadDecisionsConfig() };
    await syncDecisions(dd);
    const card = (await storage.decisions.openFor(
      "draft",
      `task:${(task as StoredTask).task_id}`,
    )) as DecisionRow;
    const app = createApp({
      runtime: "node",
      storage: () => storage,
      decide: (id, x, e) => service.decide(id, x, e),
    });
    const res = await app.request(`/api/decisions/${card.id}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ option: "approve" }),
    });
    expect(res.status).toBeLessThan(500);
    await service.runQueued();
    expect(email.sent).toHaveLength(0);
    expect(await count(storage, "outbox")).toBe(0);
    expect(await count(storage, "external_effects")).toBe(e0);
    expect(await count(storage, "cost_events")).toBe(d);
  });

  it("fails closed: a forged allocation row without Archie's plan approval is refused", async () => {
    const { storage, company } = await unapprovedWorld();
    // An approval that exists but isn't an approved outbound plan (e.g. a spend tier) can't open it.
    const x = await storage.decisions.open({
      type: "spend_tier",
      source_ref: "tier:test",
      summary: "test",
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [{ key: "keep", label: "Keep", effect: "test" }],
      recommended: "keep",
      safe_default: "keep",
      deadline: new Date(Date.now() + 86_400_000).toISOString(),
      context: null,
      synthetic: true,
    });
    const other = await decide(
      { storage, cfg: loadInfraConfig(), dcfg: loadDecisionsConfig() },
      x.id,
      "keep",
      "archie",
    ).catch(() => null);
    const approvalId = other?.approval_id ?? "none";
    await storage.campaignAllocations
      .createApproved(
        [
          {
            opportunity_id: "opp_forged",
            version: 1,
            business_id: `gb-ch:${company}`,
            cell_id: null,
            origin: "local",
            state: "queued",
            approval_id: approvalId,
            plan_id: null,
            approved_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            synthetic: true,
          },
        ],
        { actor: "forger", reason: "test", at: new Date().toISOString() },
      )
      .catch(() => 0);
    const r = await checkAllocation(storage, { business_id: company, action: "send" });
    expect(r.allowed).toBe(false);
    await expect(
      (async () => {
        const { assertAllocated } = await import("@ae/guardrails");
        await assertAllocated(storage, { business_id: company, action: "write" });
      })(),
    ).rejects.toBeInstanceOf(AllocationRefused);
  });
});
