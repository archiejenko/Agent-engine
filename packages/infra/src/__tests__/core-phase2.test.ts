import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  agentForPlaybook,
  type InfraConfig,
  loadAgentsConfig,
  loadDecisionsConfig,
  loadInfraConfig,
  loadModelsConfig,
  loadTicketRoutingConfig,
  routeTicket,
} from "@ae/config";
import { FakeModel, InMemoryQueue, type ModelRequest } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { BudgetBook, LocalBudgetPort, MapKv, reserveForStep, scopesFor } from "../budget.ts";
import { setKillSwitch } from "../controls.ts";
import { decide, expireDecisions } from "../decisions.ts";
import { guardedModel, meteredModel, worstCaseGbp } from "../metered-model.ts";
import { parsePlaybook } from "../playbook.ts";
import { createTask } from "../tasks.ts";
import {
  createTicket,
  insertTaskWithTicket,
  pinGraphOnTicket,
  scrubError,
  TicketError,
  ticketForTask,
  transitionTicket,
} from "../tickets.ts";
import { ToolRegistry } from "../tools.ts";

/**
 * Core build Phase 2: orchestration glue. Every task hangs off a ticket; each ticket has a cap that
 * blocks it (and asks Archie) when used up; each of the seven named agents has a daily cap; every cost
 * says which ticket, agent and provider it was for; a model call holds its worst case before it runs;
 * a graph is pinned to its ticket. The global daily cap stays the ceiling for all of it.
 */

const ROOT = join(import.meta.dirname, "../../../..");
const SKILL = readFileSync(join(ROOT, "playbooks/sme_outreach/SKILL.md"), "utf8");
const cfg: InfraConfig = loadInfraConfig();
const dcfg = loadDecisionsConfig();
let storage: Storage;
let playbooks: Map<string, Awaited<ReturnType<typeof parsePlaybook>>>;
beforeEach(async () => {
  storage = await openSqliteStorage(":memory:");
  playbooks = new Map([["sme_outreach", await parsePlaybook(SKILL)]]);
  await setKillSwitch(storage, "global", false, "test");
});

const newTask = (key: string, source_ref: string, ticket_id?: string) =>
  createTask(storage, cfg, playbooks, new InMemoryQueue(), {
    idempotency_key: key,
    playbook: "sme_outreach",
    revenue_path: "sme_outreach",
    source_ref,
    lane: "open",
    ...(ticket_id ? { ticket_id } : {}),
  });

const errCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof TicketError ? e.code : String(e);
  }
};

/** An approved "task" ticket with a given cap, as Archie would leave it. */
async function approvedTicket(cap: number, subject = "test:cap") {
  const t = await createTicket(
    { storage },
    {
      type: "task",
      title: "Capped work",
      summary: "test",
      created_by: "archie",
      subject_ref: subject,
      budget_cap_gbp: cap,
    },
  );
  return transitionTicket({ storage }, t.ticket_id, "approved", { actor: "archie" });
}

/** A fixed-price paid tool (£0.10 a call). */
function paidRegistry() {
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
      provider: "acme",
    },
    async () => {
      calls++;
      return { result: { ok: true } };
    },
  );
  reg.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  return { reg, calls: () => calls };
}
const callPaid = (reg: ToolRegistry, task: StoredTask, n: number) =>
  reg.call("paid_lookup", { n }, { task, role: "researcher", step_tools: ["paid_lookup"] });

describe("every task belongs to a ticket", () => {
  it("work that names no ticket and matches no routing rule is refused", async () => {
    expect(await errCode(newTask("a", "mystery:1"))).toBe("no_ticket");
    expect(await storage.tasks.list({ limit: 10 })).toEqual([]);
  });

  it("the database refuses a task row with no ticket, whoever writes it", async () => {
    await expect(
      storage.tasks.insertIdempotent({
        task_id: crypto.randomUUID(),
        idempotency_key: "raw",
        playbook: "sme_outreach",
        playbook_version: 1,
        revenue_path: "sme_outreach",
        source_ref: "test:raw",
        lane: "open",
        autonomy: "L0",
        status: "queued",
        budget_gbp: 1,
        revenue_gbp: 0,
        cost_gbp: 0,
        priority: "normal",
        synthetic: false,
        ticket_id: null as unknown as string,
      } as Parameters<Storage["tasks"]["insertIdempotent"]>[0]),
    ).rejects.toThrow(/a task needs a ticket/);
  });

  it("campaign work routes to ONE campaign ticket (per-company tasks underneath), which starts at once", async () => {
    const a = await newTask("a", "opportunity:opp1:touch:1:entity:01234567");
    const b = await newTask("b", "opportunity:opp1:touch:1:entity:07654321");
    expect(a.task.ticket_id).toBeTruthy();
    expect(b.task.ticket_id).toBe(a.task.ticket_id);
    const t = await storage.tickets.get(a.task.ticket_id as string);
    expect(t).toMatchObject({
      subject_ref: "campaign:opp1",
      status: "in_progress",
      budget_cap_gbp: 100,
    });
    // A replay of the same idempotency key is the same task, not a second one.
    expect((await newTask("a", "opportunity:opp1:touch:1:entity:01234567")).created).toBe(false);
  });

  it("parallel tasks for one new subject share one ticket (no duplicate, no lost task)", async () => {
    const made = await Promise.all(
      Array.from({ length: 8 }, (_, i) => newTask(`p${i}`, `opportunity:opp9:entity:0000000${i}`)),
    );
    expect(new Set(made.map((m) => m.task.ticket_id)).size).toBe(1);
    expect((await storage.tickets.list({ limit: 50 })).length).toBe(1);
  });

  it("a cancelled subject takes no new work; a closed ticket named directly is refused", async () => {
    const a = await newTask("a", "opportunity:opp2:entity:1");
    await transitionTicket({ storage }, a.task.ticket_id as string, "cancelled", {
      actor: "archie",
    });
    expect(await errCode(newTask("b", "opportunity:opp2:entity:2"))).toBe("ticket_closed");
    expect(await errCode(newTask("c", "test:x", a.task.ticket_id as string))).toBe("ticket_closed");
  });

  it("a ticket that needs approval takes no work until Archie approves it", async () => {
    const t = await createTicket(
      { storage },
      { type: "campaign", title: "New campaign", summary: "s", created_by: "planner" },
    );
    expect(await errCode(newTask("a", "test:x", t.ticket_id))).toBe("needs_approval");
  });

  it("node-level work (map cells, letters, replies) goes through the same door", async () => {
    const row = {
      task_id: crypto.randomUUID(),
      idempotency_key: "cell-1",
      playbook: "market_map",
      playbook_version: 1,
      revenue_path: "sme_outreach",
      source_ref: "cell:gm:plumber",
      lane: "open",
      autonomy: "L0",
      status: "running",
      budget_gbp: 1,
      revenue_gbp: 0,
      cost_gbp: 0,
      priority: "internal",
      synthetic: false,
    } as const;
    const t = await insertTaskWithTicket(storage, row);
    expect((await storage.tickets.get(t.ticket_id as string))?.subject_ref).toBe("mapping:plan");
    expect((await insertTaskWithTicket(storage, row)).task_id).toBe(t.task_id);
  });
});

describe("ticket budgets", () => {
  it("a ticket's cap refuses the call BEFORE it runs, blocks the ticket and asks Archie once", async () => {
    const ticket = await approvedTicket(0.15);
    const { task } = await newTask("a", "test:x", ticket.ticket_id);
    const { reg, calls } = paidRegistry();
    await callPaid(reg, task, 1); // £0.10 of £0.15
    await expect(callPaid(reg, task, 2)).rejects.toThrow(/budget ticket:/);
    await expect(callPaid(reg, task, 3)).rejects.toThrow(/budget ticket:/);
    expect(calls()).toBe(1);
    expect((await storage.tickets.get(ticket.ticket_id))?.status).toBe("blocked");
    const asks = (await storage.decisions.list({ type: "ticket_budget", limit: 10 })).filter(
      (d) => d.status === "open",
    );
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ ticket_id: ticket.ticket_id, safe_default: "keep_blocked" });
    // Only this ticket stops: a ticket cap doesn't pause everyone's queue.
    expect(await storage.controls.get("queue:paused")).not.toBe(true);
  });

  it("the safe default leaves it blocked; only Archie's top-up raises the cap and resumes it", async () => {
    const ticket = await approvedTicket(0.15);
    const { task } = await newTask("a", "test:x", ticket.ticket_id);
    const { reg } = paidRegistry();
    await callPaid(reg, task, 1);
    await expect(callPaid(reg, task, 2)).rejects.toThrow(/budget ticket:/);
    const [ask] = await storage.decisions.list({ type: "ticket_budget", limit: 1 });
    // Defaulting (deadline passes) spends nothing and approves nothing (rule 19).
    await expireDecisions({
      storage,
      cfg,
      dcfg,
      now: () => new Date(Date.now() + 365 * 86_400_000),
    });
    expect((await storage.decisions.get(ask?.id as string))?.status).toBe("defaulted");
    expect(await storage.tickets.get(ticket.ticket_id)).toMatchObject({
      status: "blocked",
      budget_cap_gbp: 0.15,
    });
    // The next refusal asks again; Archie tops it up and the work runs.
    await expect(callPaid(reg, task, 3)).rejects.toThrow(/budget ticket:/);
    const again = (await storage.decisions.list({ type: "ticket_budget", limit: 10 })).find(
      (d) => d.status === "open",
    );
    await decide({ storage, cfg, dcfg }, again?.id as string, "top_up", "archie");
    const after = await storage.tickets.get(ticket.ticket_id);
    expect(after?.status).toBe("in_progress");
    expect(after?.budget_cap_gbp).toBeCloseTo(1.15, 6);
    // A fresh registry (a new day's book) seeds the ticket's spend from its cost events.
    const fresh = paidRegistry();
    await callPaid(fresh.reg, task, 4);
    expect(fresh.calls()).toBe(1);
  });

  it("the ticket scope is seeded from real spend: the cap holds across restarts", async () => {
    const ticket = await approvedTicket(0.15);
    const { task } = await newTask("a", "test:x", ticket.ticket_id);
    await paidRegistry().reg.call(
      "paid_lookup",
      {},
      { task, role: "researcher", step_tools: ["paid_lookup"] },
    );
    expect(await storage.costEvents.spendFor({ ticket: ticket.ticket_id })).toBeCloseTo(0.1, 6);
    // A second, empty book (as after a restart) still refuses the next call.
    await expect(callPaid(paidRegistry().reg, task, 2)).rejects.toThrow(/budget ticket:/);
  });
});

describe("named agents", () => {
  it("seven agents; every playbook belongs to exactly one; no agent's cap is above the global cap", () => {
    const agents = loadAgentsConfig(undefined, cfg);
    expect(agents.agents.map((a) => a.id).sort()).toEqual(
      [
        "campaign_manager",
        "enricher",
        "fixer",
        "list_builder",
        "market_mapper",
        "researcher",
        "watcher",
      ].sort(),
    );
    const dirs = readdirSync(join(ROOT, "playbooks"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    for (const p of dirs) expect(agentForPlaybook(agents, p)?.id, p).toBeTruthy();
    const tooHigh = structuredClone(agents);
    (tooHigh.agents[0] as { daily_cap_gbp: number }).daily_cap_gbp =
      cfg.caps.global_per_day_gbp + 1;
    expect(() => loadAgentsConfig(tooHigh, cfg)).toThrow(/above the global daily cap/);
  });

  it("every reservation carries the agent's day scope and the global day; the agent cap binds", async () => {
    const { task } = await newTask("a", "test:x");
    const scopes = await scopesFor(storage, cfg, task, new Date());
    const agent = scopes.find((s) => s.key.startsWith("agent:campaign_manager:"));
    expect(agent?.cap).toBe(
      loadAgentsConfig().agents.find((a) => a.id === "campaign_manager")?.daily_cap_gbp,
    );
    expect(scopes.some((s) => s.key.startsWith("global:"))).toBe(true);
    expect(scopes.some((s) => s.key === `ticket:${task.ticket_id}`)).toBe(true);
    // A tight agent cap refuses (and pauses the shared queue, like any shared cap).
    const tight = loadAgentsConfig();
    for (const a of tight.agents) a.daily_cap_gbp = 0.05;
    const port = new LocalBudgetPort(new BudgetBook(new MapKv()));
    await expect(reserveForStep(storage, cfg, port, task, 0.1, new Date(), tight)).rejects.toThrow(
      /agent:campaign_manager/,
    );
  });

  it("an agent cap above the global cap can't lift the ceiling", async () => {
    const low = structuredClone(cfg);
    low.caps.global_per_day_gbp = 0.05;
    const { task } = await newTask("a", "test:x");
    const port = new LocalBudgetPort(new BudgetBook(new MapKv()));
    await expect(reserveForStep(storage, low, port, task, 0.1, new Date())).rejects.toThrow(
      /global:/,
    );
  });
});

describe("cost events say which ticket, agent and provider", () => {
  it("a paid tool call is stamped", async () => {
    const ticket = await approvedTicket(5);
    const { task } = await newTask("a", "test:x", ticket.ticket_id);
    await callPaid(paidRegistry().reg, task, 1);
    const [e] = await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" });
    expect(e).toMatchObject({
      ticket_id: ticket.ticket_id,
      agent: "campaign_manager",
      provider: "acme",
    });
  });

  it("a model call is stamped through the meter", async () => {
    const ticket = await approvedTicket(5);
    const { task } = await newTask("a", "test:x", ticket.ticket_id);
    const model = meteredModel(new FakeModel({ writer: () => "hi" }), {
      storage,
      models: loadModelsConfig(),
    });
    await model.complete({
      prompt_id: "writer",
      prompt_version: 1,
      role: "writer",
      system: "s",
      user: "u",
      max_tokens: 50,
      meter: { task_id: task.task_id, playbook: "sme_outreach", ticket_id: ticket.ticket_id },
    } as ModelRequest);
    const [e] = await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" });
    expect(e).toMatchObject({
      ticket_id: ticket.ticket_id,
      agent: "campaign_manager",
      provider: "fake",
      category: "model",
    });
  });
});

describe("a model call holds its worst case first", () => {
  const models = loadModelsConfig();
  const req = {
    prompt_id: "writer",
    prompt_version: 1,
    role: "writer",
    system: "x".repeat(3000),
    user: "y".repeat(3000),
    max_tokens: 1000,
  } as ModelRequest;

  it("the worst case covers a real call's cost", () => {
    const price =
      models.prices[(models.roles as Record<string, { model: string }>).writer?.model as string];
    expect(price).toBeTruthy();
    const worst = worstCaseGbp(models, req);
    // A real call of this size: ~1,500 input tokens (4 chars a token), up to 1,000 output.
    const real =
      ((1500 * (price?.input_usd_per_mtok ?? 0) + 1000 * (price?.output_usd_per_mtok ?? 0)) / 1e6) *
      models.usd_to_gbp;
    expect(worst).toBeGreaterThanOrEqual(real);
  });

  it("a refused hold means the model is never called; a failed call settles at £0", async () => {
    let calls = 0;
    const inner = new FakeModel({
      writer: () => {
        calls++;
        return "hi";
      },
    });
    const refused = guardedModel(inner, {
      models,
      guard: async () => {
        throw new Error("budget global: refused");
      },
    });
    await expect(refused.complete(req)).rejects.toThrow(/budget global/);
    expect(calls).toBe(0);
    const settled: number[] = [];
    const failing = guardedModel(
      {
        name: "boom",
        complete: async () => {
          throw new Error("network");
        },
      },
      { models, guard: async () => ({ settle: async (a) => void settled.push(a) }) },
    );
    await expect(failing.complete(req)).rejects.toThrow(/network/);
    expect(settled).toEqual([0]);
  });
});

describe("graphs on tickets", () => {
  it("a graph is pinned to its ticket; the same id@version with a different hash is refused", async () => {
    const ticket = await approvedTicket(5);
    const g = {
      graph_id: "g1",
      version: 1,
      hash: "a".repeat(64),
      nodes: [{ id: "n1", kind: "draft", agent: "campaign_manager" }],
    };
    await pinGraphOnTicket({ storage }, ticket.ticket_id, g);
    await pinGraphOnTicket({ storage }, ticket.ticket_id, g); // same hash: fine
    expect(
      await errCode(
        pinGraphOnTicket({ storage }, ticket.ticket_id, { ...g, hash: "b".repeat(64) }),
      ),
    ).toBe("graph_changed");
    const t = await storage.tickets.get(ticket.ticket_id);
    const graphs = (t?.graph as { graphs?: Record<string, { hash: string }> } | null)?.graphs;
    expect(graphs?.["g1@1"]?.hash).toBe(g.hash);
  });

  it("run errors are scrubbed of anything key-shaped before they are kept", () => {
    const out = scrubError(
      "401 from api: key sk-ant-abcdefghijklmnop rejected; Authorization: Bearer abcdefghijklmnopqrstuv",
    );
    expect(out).not.toMatch(/abcdefghijklmnop/);
    expect(out).toMatch(/401 from api/);
    expect(scrubError("x".repeat(2000)).length).toBeLessThanOrEqual(500);
  });
});

describe("routing config", () => {
  it("first matching rule wins; {month} and $1 are filled; unmatched refs route nowhere", () => {
    const c = loadTicketRoutingConfig();
    const at = new Date("2026-12-12T10:00:00Z");
    expect(routeTicket(c, "opportunity:o1@2:touch:1:entity:1", at)?.subject).toBe("campaign:o1");
    expect(routeTicket(c, "reply:abc", at)?.subject).toBe("replies:2026-12");
    expect(routeTicket(c, "gate:v2:entity:1", at)?.subject).toBe("testing:2026-12");
    expect(routeTicket(c, "card:c1:entity:1", at)).toMatchObject({
      subject: "idea_card:c1",
      type: "idea",
    });
    expect(routeTicket(c, "mystery", at)).toBeNull();
  });

  it("ticketForTask on an idea card's work needs the idea approved", async () => {
    expect(await errCode(ticketForTask({ storage }, { source_ref: "card:c1:entity:1" }))).toBe(
      "needs_approval",
    );
  });
});
