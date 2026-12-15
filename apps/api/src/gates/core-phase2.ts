import { join } from "node:path";
import {
  AgentService,
  buildSyntheticWorld,
  fakeModel,
  type GateCriterion,
  loadPlaybooks,
} from "@ae/agent-runner";
import {
  loadAgentsConfig,
  loadDecisionsConfig,
  loadInfraConfig,
  loadModelsConfig,
} from "@ae/config";
import {
  BudgetBook,
  createTask,
  createTicket,
  decide,
  expireDecisions,
  guardedModel,
  K,
  LocalBudgetPort,
  MapKv,
  pinGraphOnTicket,
  reserveForStep,
  scopesFor,
  setKillSwitch,
  TicketError,
  ToolRegistry,
  transitionTicket,
} from "@ae/infra";
import type { ModelClient, ModelRequest } from "@ae/ports";
import type { Storage, StoredTask } from "@ae/storage";
import { migrate, rollback } from "@ae/storage";
import {
  loadDownMigrations,
  loadMigrations,
  migrationsDirFor,
  migrationsDownDirFor,
} from "@ae/storage/migrations-fs";
import { openSqliteStorage, sqliteDriver } from "@ae/storage/sqlite";

/**
 * Core build Phase 2 gate: orchestration glue (core-build-plan.md §4.2). Every task hangs off a ticket;
 * ticket and agent caps sit under the global daily cap; every cost names its ticket, agent and provider;
 * a model call holds its worst case first; a graph run is pinned to its ticket and keeps a scrubbed
 * error. Synthetic data on scratch SQLite databases, fakes only, dry-run.
 * `pnpm gate:core --phase 2` → docs/gates/core-phase2.md.
 */
export async function runCorePhase2Gate(storage: Storage, root: string) {
  const cfg = loadInfraConfig();
  const dcfg = loadDecisionsConfig();
  const pass = (ok: boolean) => (ok ? "passed (synthetic)" : "failed") as GateCriterion["status"];
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
      return "ok";
    } catch (e) {
      return e instanceof TicketError ? e.code : (e as Error).message.slice(0, 80);
    }
  };

  // ---- A synthetic world on the graph runtime (as graph G2), with a model we can make fail.
  const base = fakeModel();
  let failWith: string | null = null;
  const model: ModelClient = {
    name: base.name,
    complete: async (req: ModelRequest) => {
      if (failWith) throw new Error(failWith);
      return base.complete(req);
    },
  };
  await buildSyntheticWorld(storage, base, { count: 12, seed: 7 });
  const facts = (await storage.facts.listCurrent({ status: "verified", limit: 2000, offset: 0 }))
    .rows;
  const withEmail = new Set(
    facts.filter((f) => f.field === "contact_email").map((f) => f.entity_id),
  );
  const entities = [...new Set(facts.map((f) => f.entity_id))].sort(
    (a, b) => Number(withEmail.has(b)) - Number(withEmail.has(a)) || a.localeCompare(b),
  );
  const service = new AgentService({
    storage,
    playbooks: await loadPlaybooks(join(root, "playbooks")),
    model,
    graphEngine: { enabled: true },
    synthetic: true,
  });
  const newTask = (key: string, source_ref: string, ticket_id?: string) =>
    createTask(storage, cfg, service.playbooks, service.queue, {
      idempotency_key: key,
      playbook: "sme_outreach",
      revenue_path: "sme_outreach",
      source_ref,
      lane: "open",
      synthetic: true,
      ...(ticket_id ? { ticket_id } : {}),
    });
  const approvedTicket = async (cap: number, subject: string) => {
    const t = await createTicket(
      { storage },
      {
        type: "task",
        title: `Gate work (${subject})`,
        summary: "synthetic",
        created_by: "archie",
        subject_ref: subject,
        budget_cap_gbp: cap,
        synthetic: true,
      },
    );
    return transitionTicket({ storage }, t.ticket_id, "approved", { actor: "archie" });
  };

  // 1. The one door: no ticket, no task.
  const unrouted = await codeOf(newTask("u1", "mystery:1"));
  const rawRow = await codeOf(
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
      synthetic: true,
      ticket_id: null as unknown as string,
    }),
  );
  // Campaign work routes to one ticket at the level Archie recognises, with per-company tasks under it.
  const campaign = await Promise.all(
    entities
      .slice(0, 5)
      .map((e, i) => newTask(`c${i}`, `opportunity:gate-camp:touch:${i}:entity:${e}`)),
  );
  const campaignTickets = new Set(campaign.map((c) => c.task.ticket_id));
  const campaignTicket = await storage.tickets.get([...campaignTickets][0] as string);
  for (const c of campaign) await storage.tasks.update(c.task.task_id, { status: "cancelled" });

  // 2. End to end: an approved ticket's task runs the sme_outreach graph (dry run).
  const ticket = await approvedTicket(5, "gate:core-phase2");
  const { task } = await newTask("e2e", `test:e2e:entity:${entities[0]}`, ticket.ticket_id);
  await service.runQueued();
  const ran = (await storage.tasks.get(task.task_id)) as StoredTask;
  const runRef = (ran.state as { graph_run?: { run_id: string } }).graph_run;
  const run = runRef ? await storage.graphRuns.get(runRef.run_id) : null;
  const runCosts = runRef ? await storage.costEvents.forRun(runRef.run_id) : [];
  const ticketAfter = await storage.tickets.get(ticket.ticket_id);
  const pinned = (
    ticketAfter?.graph as {
      graphs?: Record<string, { hash: string; nodes: { agent: string | null }[] }>;
    } | null
  )?.graphs;
  const [pinKey, pin] = Object.entries(pinned ?? {})[0] ?? [];
  const [gid, gver] = (pinKey ?? "x@0").split("@");
  const changed = await codeOf(
    pinGraphOnTicket({ storage }, ticket.ticket_id, {
      graph_id: gid as string,
      version: Number(gver),
      hash: "0".repeat(64),
      nodes: [],
    }),
  );

  // 3. A failing run keeps its error, scrubbed of anything key-shaped.
  const PLANTED = "sk-ant-gate0000000000000000PLANTED";
  failWith = `provider said 401: key ${PLANTED} rejected`;
  const { task: bad } = await newTask(
    "e2e-fail",
    // The same company as the run above (it is in an approved campaign), so the MODEL is what fails.
    `test:e2e-fail:entity:${entities[0]}`,
    ticket.ticket_id,
  );
  await service.runQueued();
  failWith = null;
  const badTask = (await storage.tasks.get(bad.task_id)) as StoredTask;
  const badRun = await storage.graphRuns.get(
    (badTask.state as { graph_run?: { run_id: string } }).graph_run?.run_id ?? "",
  );

  // 4. A ticket's cap: refused before the call, ticket blocked, ONE decision; default keeps it blocked;
  //    only Archie's top-up resumes it. Its own cap stops only its own work (no global queue pause).
  const cs = await openSqliteStorage(":memory:");
  await setKillSwitch(cs, "global", false, "gate");
  const capped = await (async () => {
    const t = await createTicket(
      { storage: cs },
      {
        type: "task",
        title: "Capped",
        summary: "s",
        created_by: "archie",
        subject_ref: "gate:cap",
        budget_cap_gbp: 0.15,
        synthetic: true,
      },
    );
    return transitionTicket({ storage: cs }, t.ticket_id, "approved", { actor: "archie" });
  })();
  const capTask = (
    await createTask(cs, cfg, service.playbooks, service.queue, {
      idempotency_key: "cap",
      playbook: "sme_outreach",
      revenue_path: "sme_outreach",
      source_ref: "test:cap",
      lane: "open",
      ticket_id: capped.ticket_id,
    })
  ).task;
  let paidCalls = 0;
  const reg = new ToolRegistry(cs, cfg);
  reg.register(
    {
      name: "paid_lookup",
      description: "A fixed-price paid lookup (gate)",
      allowed_lanes: ["open"],
      external: false,
      serves_customer: false,
      allowed_roles: ["researcher"],
      rate_limit_per_min: 1000,
      cost_gbp_per_call: 0.1,
      spends: true,
      action: "spend",
      provider: "acme",
    },
    async () => {
      paidCalls++;
      return { result: { ok: true } };
    },
  );
  reg.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  const callPaid = (n: number) =>
    codeOf(
      reg.call(
        "paid_lookup",
        { n },
        { task: capTask, role: "researcher", step_tools: ["paid_lookup"] },
      ),
    );
  const capCalls = [await callPaid(1), await callPaid(2), await callPaid(3)];
  const blocked = await cs.tickets.get(capped.ticket_id);
  const asks = (await cs.decisions.list({ type: "ticket_budget", limit: 10 })).filter(
    (d) => d.status === "open",
  );
  const queuePaused =
    (await cs.controls.get<boolean>(K.queuePaused)) === true ||
    (await cs.controls.get<boolean>(K.budgetPaused)) === true;
  const [costEvent] = await cs.costEvents.range({ from: "2000-01-01", to: "2100-01-01" });
  await expireDecisions({
    storage: cs,
    cfg,
    dcfg,
    now: () => new Date(Date.now() + 365 * 86_400_000),
  });
  const afterDefault = await cs.tickets.get(capped.ticket_id);
  await callPaid(4);
  const ask2 = (await cs.decisions.list({ type: "ticket_budget", limit: 10 })).find(
    (d) => d.status === "open",
  );
  if (ask2) await decide({ storage: cs, cfg, dcfg }, ask2.id, "top_up", "archie");
  const afterTopUp = await cs.tickets.get(capped.ticket_id);
  const resumed = await callPaid(5);

  // 5. The global day is the ceiling over every other cap (agent, ticket, tier).
  const low = structuredClone(cfg);
  low.caps.global_per_day_gbp = 0.05;
  await cs.controls.set("spend_tier:sme_outreach", "S3", "gate");
  const roomy = loadAgentsConfig();
  for (const a of roomy.agents) a.daily_cap_gbp = 20;
  const scopes = await scopesFor(cs, low, capTask, new Date(), roomy);
  const ceiling = await codeOf(
    reserveForStep(
      cs,
      low,
      new LocalBudgetPort(new BudgetBook(new MapKv())),
      capTask,
      0.1,
      new Date(),
      roomy,
    ),
  );
  await cs.controls.set(K.queuePaused, false, "gate");
  await cs.controls.set(K.budgetPaused, false, "gate");

  // 6. A model call holds its worst case first: a refused hold means the model is never called.
  let modelCalls = 0;
  const guarded = guardedModel(
    {
      name: "counting",
      complete: async (r) => {
        modelCalls++;
        return base.complete(r);
      },
    },
    {
      models: loadModelsConfig(),
      guard: async () => {
        throw new Error("budget global: refused");
      },
    },
  );
  const guardRefused = await codeOf(
    guarded.complete({
      prompt_id: "draft",
      prompt_version: 1,
      role: "writer",
      system: "s",
      user: "u",
      max_tokens: 100,
    } as ModelRequest),
  );
  await cs.close();

  // 7. Migration 0049 runs up, down and up again to the same schema.
  const n = "0049_ticket_work.sql";
  const ups = loadMigrations(migrationsDirFor("core")).filter((m) => m.name <= n);
  const db = sqliteDriver(":memory:");
  await migrate(db, ups);
  const snap = async () =>
    JSON.stringify(
      await db.all(
        "SELECT type, name, sql FROM sqlite_master WHERE name <> 'sqlite_sequence' ORDER BY type, name",
      ),
    );
  const up = await snap();
  await rollback(
    db,
    ups.find((m) => m.name === n) as never,
    loadDownMigrations(migrationsDownDirFor("core")).get(n) as string,
  );
  const down = await snap();
  const reapplied = await migrate(db, ups);
  const upAgain = await snap();

  const criteria: GateCriterion[] = [
    {
      criterion:
        "Every task belongs to a ticket: work with no ticket is refused, in code and by the database",
      status: pass(unrouted === "no_ticket" && /a task needs a ticket/.test(rawRow)),
      evidence: `createTask for an unrouted ref → ${unrouted}; a raw task row with no ticket → "${rawRow}"`,
    },
    {
      criterion:
        "Tickets stay at the level Archie recognises: one campaign's per-company tasks share one ticket",
      status: pass(
        campaignTickets.size === 1 &&
          campaignTicket?.subject_ref === "campaign:gate-camp" &&
          campaignTicket.status === "in_progress",
      ),
      evidence: `5 parallel tasks → ${campaignTickets.size} ticket (${campaignTicket?.subject_ref}, ${campaignTicket?.status}, cap £${campaignTicket?.budget_cap_gbp} assumed)`,
    },
    {
      criterion:
        "An approved ticket runs a graph end to end; the run and every cost say which ticket, agent and provider",
      status: pass(
        !!run &&
          run.ticket_id === ticket.ticket_id &&
          run.agent === "campaign_manager" &&
          runCosts.length > 0 &&
          runCosts.every(
            (e) =>
              e.ticket_id === ticket.ticket_id && e.agent === "campaign_manager" && !!e.provider,
          ),
      ),
      evidence: `task ${ran.status}; graph run ${run?.status} (ticket ${run?.ticket_id === ticket.ticket_id ? "linked" : "MISSING"}, agent ${run?.agent}); ${runCosts.length} cost events, providers: ${[...new Set(runCosts.map((e) => e.provider))].join(", ")}`,
    },
    {
      criterion:
        "The graph is pinned to its ticket (hash + node → agent); the same version with another hash is refused",
      status: pass(
        !!pin &&
          pin.hash.length === 64 &&
          pin.nodes.length > 0 &&
          pin.nodes.every((x) => x.agent === "campaign_manager") &&
          changed === "graph_changed",
      ),
      evidence: `${pinKey} pinned with hash ${pin?.hash.slice(0, 12)}…, ${pin?.nodes.length} nodes; a different hash → ${changed}`,
    },
    {
      criterion: "A failed run keeps its error, with anything key-shaped scrubbed",
      status: pass(
        badRun?.status === "failed" &&
          !!badRun.error &&
          badRun.error.includes("[redacted]") &&
          !badRun.error.includes(PLANTED) &&
          !(badTask.error ?? "").includes(PLANTED),
      ),
      evidence: `run ${badRun?.status}; stored error: "${badRun?.error?.slice(0, 120)}"`,
    },
    {
      criterion:
        "A ticket's cap refuses the call before it runs, blocks the ticket and asks Archie once; the safe default keeps it blocked; only Archie's top-up resumes it",
      status: pass(
        capCalls[0] === "ok" &&
          /budget ticket:/.test(capCalls[1] ?? "") &&
          /budget ticket:/.test(capCalls[2] ?? "") &&
          blocked?.status === "blocked" &&
          asks.length === 1 &&
          !queuePaused &&
          afterDefault?.status === "blocked" &&
          afterDefault.budget_cap_gbp === 0.15 &&
          afterTopUp?.status === "in_progress" &&
          resumed === "ok" &&
          paidCalls === 2 &&
          costEvent?.ticket_id === capped.ticket_id &&
          costEvent.agent === "campaign_manager" &&
          costEvent.provider === "acme",
      ),
      evidence: `calls: ${capCalls.join(" | ")}; ticket ${blocked?.status}, ${asks.length} ticket_budget decision, queue paused: ${queuePaused}; after default: ${afterDefault?.status} at £${afterDefault?.budget_cap_gbp}; after Archie's top-up: ${afterTopUp?.status} at £${afterTopUp?.budget_cap_gbp.toFixed(2)}, next call ${resumed}; provider calls ${paidCalls}`,
    },
    {
      criterion:
        "The global daily cap is the ceiling: no tier, agent or ticket cap gets past it, and a model call holds its worst case before it runs",
      status: pass(
        ["task:", "ticket:", "playbook:", "agent:", "global:"].every((k) =>
          scopes.some((s) => s.key.startsWith(k)),
        ) &&
          /budget global:/.test(ceiling) &&
          /budget global/.test(guardRefused) &&
          modelCalls === 0,
      ),
      evidence: `scopes on every reservation: ${scopes.map((s) => s.key.split(":")[0]).join(", ")}; global £0.05 with S3 tier and £20 agent cap → "${ceiling}"; refused model hold → model called ${modelCalls} times`,
    },
    {
      criterion: "Migration 0049 runs up, down and up again",
      status: pass(up !== down && reapplied.length === 1 && upAgain === up),
      evidence: `up/down/up schema identical: ${upAgain === up}`,
    },
  ];
  return { criteria };
}
