import {
  DurableObject,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import {
  AgentService,
  fakeModel,
  handleJob,
  type Job,
  type JobRuntime,
  recordDeadLetter,
  scheduledJobs,
} from "@ae/agent-runner/runtime";
import {
  loadCompaniesHouseConfig,
  loadInfraConfig,
  loadModelsConfig,
  loadProductsConfig,
  loadSmartleadConfig,
  loadTelegramConfig,
  loadTriggersConfig,
} from "@ae/config";
import {
  BudgetBook,
  type BudgetPort,
  buildWorkflows,
  bundledDepartments,
  type ChangeFeedSource,
  chunkEvents,
  departmentHandlers,
  externalActionsAllowed,
  type FeedState,
  GRAPH_WORKFLOW,
  graphRunWorkflow,
  KeyRing,
  keyedModel,
  loadBundledPlaybooks,
  mailboxInbox,
  type ReserveResult,
  receiveRawEmail,
  runFeedOnce,
  runInboxOnce,
  type ScopeLimit,
  streamFeedSource,
  useErasureHash,
  type WorkflowDef,
  type WorkflowPort,
  wakeAt,
  workflowMayProceed,
} from "@ae/infra";
import { makeSuppressor, SmartleadEmailSender, SmartleadInbox } from "@ae/nodes";
import { HttpSmartleadApi, HttpTelegramApi, type Inbox, SecretsStoreKeyStore } from "@ae/ports";
import { AnthropicBatchModel, AnthropicModelClient } from "@ae/ports/anthropic";
import { HttpMcpToolClient } from "@ae/ports/mcp-real";
import { liveRefresh } from "@ae/products";
import {
  createD1Storage,
  type D1CallCounter,
  type DurableSqlLike,
  durableSqlDriver,
  type GraphNodeRunRow,
  type NodeFinish,
  RUN_STORE_SCHEMA,
  type RunCloseResult,
  type RunStore,
  r2BlobStore,
  runArchive,
  type StateValueRow,
  type Storage,
  sqlRunStore,
} from "@ae/storage";
import { CompaniesHouseClient, defaultContext, HttpChangeStream } from "@ae/verification";
import { jobRunLine } from "./job-log.ts";
import { outboundClients } from "./outbound-clients.ts";
import { safeLogLine } from "./safe-error.ts";

/**
 * The v2 runtime on Cloudflare (decision D3): Cron → Queue → consumer, a dead-letter queue, Workflows,
 * and the change-feed Durable Object. The same `handleJob` runs locally (apps/agent-runner).
 */
type Vars = Record<string, string | undefined>;

/** Storage over the three D1 databases (data layer plan, step 2): core, facts and telemetry. */
export function storageOf(env: Env, counter?: D1CallCounter): Storage {
  const storage = createD1Storage({
    core: env.DB,
    facts: env.FACTS,
    telemetry: env.TELEMETRY,
    files: env.FILES,
    ...(counter ? { counter } : {}),
  });
  // Erasure suppression entries are keyed hashes: the checks need the key ring (fail closed without it).
  useErasureHash(storage, new KeyRing(workerKeyStore(env), storage));
  return storage;
}

/**
 * v3 rule 20: keys come from Cloudflare Secrets Store bindings (or a Worker secret of the same name during
 * cutover). Writes from the Keys page use CF_SECRETS_TOKEN ("Account Secrets Store Edit" only).
 */
export function workerKeyStore(env: Env) {
  const vars = env as unknown as Vars;
  return new SecretsStoreKeyStore(env as unknown as Record<string, unknown>, {
    accountId: vars.CF_ACCOUNT_ID,
    storeId: vars.SECRETS_STORE_ID,
    token: vars.CF_SECRETS_TOKEN,
  });
}

/** Reads one key through the key ring (the only reader). Used for the clients built at start-up. */
export async function keyFor(ring: KeyRing, name: string) {
  try {
    return (await ring.forTool([name])).keys[name] ?? null;
  } catch {
    return null;
  }
}

/**
 * Core build Phase 3: the Telegram pieces, from the key ring (bot token, webhook secret; rule 20) and the
 * Worker's vars or secrets (Archie's chat and user id, the dashboard's address). Any missing piece leaves
 * Telegram silent and every incoming update refused.
 */
export async function telegramParts(env: Env, ring: KeyRing) {
  const vars = env as unknown as Vars;
  const token = await keyFor(ring, "TELEGRAM_BOT_TOKEN");
  const cfg = loadTelegramConfig();
  return {
    api: token
      ? new HttpTelegramApi({ token, timeoutMs: cfg.send.timeout_ms, retries: cfg.send.retries })
      : null,
    secret: await keyFor(ring, "TELEGRAM_WEBHOOK_SECRET"),
    chatId: vars.TELEGRAM_CHAT_ID?.trim() || null,
    userId: vars.TELEGRAM_USER_ID?.trim() || null,
    dashboardUrl: vars.DASHBOARD_URL?.trim() || null,
  };
}

/** Replies from both routes, in one poll (Email Routing mailbox and Smartlead reply webhooks). */
function bothInboxes(a: Inbox, b: Inbox): Inbox {
  return {
    poll: async (since) => [...(await a.poll(since)), ...(await b.poll(since))],
  };
}

async function runtimeFor(env: Env, counter?: D1CallCounter): Promise<JobRuntime> {
  const vars = env as unknown as Vars;
  const storage = storageOf(env, counter);
  const models = loadModelsConfig();
  const ring = new KeyRing(workerKeyStore(env), storage);
  // The real model only when explicitly switched on (cutover); otherwise the deterministic fake.
  const modelKey = vars.MODEL_LIVE === "1" ? await ring.modelKey() : null;
  const model = modelKey
    ? keyedModel(new AnthropicModelClient(models.roles, { apiKey: modelKey }), ring, modelKey)
    : fakeModel();
  const smartleadKey = await keyFor(ring, "SMARTLEAD_API_KEY");
  const smartleadApi = () =>
    smartleadKey
      ? new HttpSmartleadApi({
          apiKey: smartleadKey,
          baseUrl: loadSmartleadConfig().base_url,
          timeoutMs: loadSmartleadConfig().timeout_ms,
        })
      : null;
  // Outbound Phase 8 step 0: real treg, NeverBounce, Gemini and page fetcher (outbound-clients.ts).
  const clients = outboundClients(ring);
  const service = new AgentService({
    storage,
    // v4 Phase 4: the one suppression function; reply opt-outs pull a queued Smartlead lead at once.
    suppress: makeSuppressor({
      storage,
      api: smartleadApi,
      dryRun: async () =>
        !(await externalActionsAllowed(storage, loadInfraConfig(), "sme_outreach")),
    }),
    // Data layer step 1: graph run state in one RunState Durable Object per run; archives in R2.
    runs: durableRunStore(env),
    blobs: r2BlobStore(env.FILES),
    // Replies arrive by Email Routing into the mailbox, and (v4 Phase 3) as Smartlead reply webhooks;
    // the reply loop reads both.
    inbox: bothInboxes(mailboxInbox(storage), new SmartleadInbox(storage)),
    // v4 Phase 3: Smartlead is the last hop of send_email. It's built with the key the registry injects
    // on a live call; a dry run never reaches Smartlead.
    email: new SmartleadEmailSender(
      { storage, now: () => new Date(), synthetic: false },
      (keys) =>
        new HttpSmartleadApi({
          apiKey: keys.SMARTLEAD_API_KEY as string,
          baseUrl: loadSmartleadConfig().base_url,
          timeoutMs: loadSmartleadConfig().timeout_ms,
        }),
    ),
    playbooks: await loadBundledPlaybooks(),
    model,
    budget: budgetPort(env),
    models,
    keys: ring,
    // Integrations (I1): the real MCP transport. A tool still only goes to the network when it's
    // pinned, its source is connected, its key is set and the kill switch allows spending.
    mcp: new HttpMcpToolClient(),
    // Outbound Phase 8 step 0: the real treg and NeverBounce clients, behind the same registry gates.
    rest: clients.rest,
    // v4 Phase 3: non-urgent model work goes through the Batch API, only when the model is live.
    ...(modelKey ? { batch: new AnthropicBatchModel(models.roles, { apiKey: modelKey }) } : {}),
    // Task graph layer (G2): off unless the GRAPH_ENGINE_ENABLED var is "1".
    graphEngine: { enabled: vars.GRAPH_ENGINE_ENABLED === "1" },
    // v4 Phase 4b: email outreach through the signed opportunity's compiled graph. Off unless "1" (and
    // GRAPH_ENGINE_ENABLED is "1"); even on, nothing starts until the config is signed and running.
    opportunityGraph: { enabled: vars.OPPORTUNITY_GRAPH_ENABLED === "1" },
    graphDispatch: async (job) => {
      await env.JOBS.send(job);
    },
    workflowPort: cloudflareWorkflowPort(env),
  });
  const tg = await telegramParts(env, ring);
  const ch = loadCompaniesHouseConfig();
  const chKey = await keyFor(ring, "CH_API_KEY");
  const client = chKey ? new CompaniesHouseClient({ apiKey: chKey, config: ch }) : null;
  return {
    service,
    provider: () => ({ api: smartleadApi() }),
    send: async (job) => {
      await env.JOBS.send(job);
    },
    refresh: async (id) =>
      client ? liveRefresh(storage, defaultContext(), client, ch, id) : false,
    workflowPort: cloudflareWorkflowPort(env),
    // Outbound Phase 8 step 0: research only runs once the kill switches allow it (jobs.ts origins).
    gemini: clients.gemini,
    web: clients.web,
    // Core build Phase 3: Telegram (silent until the token and chat id are set and Archie turns it on).
    telegram:
      tg.api && tg.chatId
        ? { api: tg.api, chatId: tg.chatId, userId: tg.userId, dashboardUrl: tg.dashboardUrl }
        : null,
    // Departments plan PR 2: each department's inbox runs in its own Durable Object.
    wakeDepartment: (department) => wakeDepartment(env, department),
  };
}

export async function scheduled(env: Env) {
  await env.JOBS.sendBatch(scheduledJobs().map((body) => ({ body })));
  await storageOf(env).runtimeStatus.beat("cron", {
    jobs: scheduledJobs().map((j) => j.kind),
  });
  // Make sure the change feed's alarm is running (idempotent).
  const feed = env.CHANGE_FEED.getByName(
    "companies-house",
  ) as unknown as DurableObjectStub<ChangeFeed>;
  await feed.ensureRunning();
}

/** Cloudflare Email Routing → the outreach mailbox (decision D1). Stored as untrusted; never forwarded. */
export async function email(message: ForwardableEmailMessage, env: Env) {
  const raw = await new Response(message.raw).text();
  await receiveRawEmail(storageOf(env), { from: message.from, to: message.to, raw });
}

export async function queue(batch: MessageBatch<Job>, env: Env) {
  const storage = storageOf(env);
  if (batch.queue === "ae-jobs-dlq") {
    for (const m of batch.messages) {
      await recordDeadLetter(storage, {
        queue: "ae-jobs",
        body: m.body,
        attempts: m.attempts,
        error: "failed after the queue's retries",
      });
      m.ack();
    }
    return;
  }
  // One job per invocation (max_batch_size 1, 2026-12-17): each job gets its own subrequest budget.
  // Each job's run is logged with its D1 round trips (setup included), so a heavy job is named.
  for (const m of batch.messages) {
    const counter: D1CallCounter = { calls: 0 };
    const started = Date.now();
    let outcome: "ok" | "failed" = "ok";
    try {
      await handleJob(await runtimeFor(env, counter), m.body);
      m.ack();
    } catch (e) {
      outcome = "failed";
      // Review M3: one scrubbed line, never the raw message (a provider error can quote an address).
      console.error(safeLogLine(`job ${String(m.body?.kind ?? "?")}`, e));
      m.retry();
    } finally {
      console.log(jobRunLine(String(m.body?.kind ?? "?"), outcome, Date.now() - started, counter));
    }
  }
  await storage.runtimeStatus.beat("queue_consumer", { messages: batch.messages.length });
}

/**
 * The Companies House change feed. Holds the feed position (timepoint) in its own strongly consistent
 * storage and reads on an alarm. With the CH_STREAM_KEY secret it reads the stream (client flagged to
 * verify at cutover); without it, it reports "not configured" and the cron's polling fallback runs.
 */
export class ChangeFeed extends DurableObject<Env> {
  private async source(): Promise<ChangeFeedSource | null> {
    const key = await keyFor(
      new KeyRing(workerKeyStore(this.env), storageOf(this.env)),
      "CH_STREAM_KEY",
    );
    return key
      ? streamFeedSource(new HttpChangeStream(key), ["companies", "filings", "officers"])
      : null;
  }

  async ensureRunning() {
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  override async alarm() {
    const storage = storageOf(this.env);
    const source = await this.source();
    if (!source) {
      await storage.runtimeStatus.beat("change_feed", { configured: false, last_event_at: null });
      await this.ctx.storage.setAlarm(Date.now() + 60 * 60_000);
      return;
    }
    const state = ((await this.ctx.storage.get<FeedState>("state")) ?? {
      timepoint: null,
      last_event_at: null,
      last_read_at: null,
    }) as FeedState;
    const next = await runFeedOnce(
      source,
      state,
      async (events) => {
        for (const batch of chunkEvents(events, loadTriggersConfig()))
          await this.env.JOBS.send({ kind: "company_events", source: source.name, events: batch });
      },
      { budgetMs: 20_000 },
    );
    await this.ctx.storage.put("state", next);
    await storage.runtimeStatus.beat("change_feed", { configured: true, ...next });
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }
}

interface EngineParams {
  workflow: string;
  params: unknown;
  instance_id: string;
}

/**
 * Adapter from Cloudflare Workflows to the engine's step contract. Live instances check the kill switch
 * before each step and wait (sleeping, re-checking every 5 minutes) while it's on.
 */
export class EngineWorkflow extends WorkflowEntrypoint<Env, EngineParams> {
  override async run(event: WorkflowEvent<EngineParams>, step: WorkflowStep) {
    const { workflow, params, instance_id } = event.payload;
    const rt = await runtimeFor(this.env);
    const def = buildWorkflows({
      storage: rt.service.storage,
      cfg: rt.service.infra,
      products: loadProductsConfig(),
      tools: rt.service.tools,
      model: rt.service.model,
      playbooks: rt.service.playbooks,
    }).find((w) => w.name === workflow) as WorkflowDef<unknown, unknown> | undefined;
    if (!def) throw new Error(`unknown workflow ${workflow}`);
    const storage: Storage = storageOf(this.env);
    const cfg = loadInfraConfig();
    const inst = await step.do("load instance", async () => {
      const i = await storage.workflows.get(instance_id);
      return { playbook: i?.playbook ?? def.playbook, dry_run: i?.dry_run ?? true };
    });
    const out = await def.run(
      params,
      engineStep(step, async (name, i) => {
        const ok = await step.do(`kill check: ${name} #${i}`, () =>
          workflowMayProceed(storage, cfg, inst),
        );
        if (ok) return true;
        await step.do(`mark paused: ${name} #${i}`, async () => {
          await storage.workflows.update(instance_id, {
            status: "paused",
            pause_reason: "kill switch on",
          });
          return true;
        });
        await step.sleep(`wait for kill switch: ${name} #${i}`, "5 minutes");
        return false;
      }),
      { instanceId: instance_id, dryRun: inst.dry_run },
    );
    await step.do("complete", async () => {
      await storage.workflows.update(instance_id, { status: "complete", output: out ?? null });
      return true;
    });
    return out;
  }
}

/**
 * The engine's step contract on a Cloudflare WorkflowStep. Step results live only in Workflows' own
 * durable state (data layer plan, step 1): nothing on Cloudflare read the old D1 copy, and it cost one
 * write per step. D1 keeps one `workflow_instances` row per instance (start, pause, end) as the index
 * the dashboard lists. `guard` (optional) runs before every step and returns false to wait and re-check.
 */
function engineStep(
  step: WorkflowStep,
  guard?: (name: string, attempt: number) => Promise<boolean>,
) {
  return {
    do: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      for (let i = 0; guard && !(await guard(name, i)); i++) {
        // waiting while the guard says no
      }
      return (await step.do(name, async () => ((await fn()) ?? null) as never)) as T;
    },
    sleep: (name: string, ms: number) => step.sleep(name, ms),
    waitForEvent: async <T>(name: string, type: string, timeoutMs: number) => {
      try {
        const ev = await step.waitForEvent<Rpc.Serializable<unknown>>(name, {
          type,
          timeout: timeoutMs,
        });
        return (ev as unknown as { payload?: T }).payload ?? null;
      } catch {
        return null; // timed out
      }
    },
  };
}

/**
 * The task graph interpreter on Cloudflare (graph plan, G2): the same `graph_run` definition the local
 * engine runs. It checks the queue, kill switch, graph budget and pool before every node itself, so it
 * takes no extra guard. Role nodes are queued as `graph_node` jobs; their results come back as events.
 */
export class GraphRunWorkflow extends WorkflowEntrypoint<Env, EngineParams> {
  override async run(event: WorkflowEvent<EngineParams>, step: WorkflowStep) {
    const { params, instance_id } = event.payload;
    const rt = await runtimeFor(this.env);
    const storage: Storage = storageOf(this.env);
    const out = await graphRunWorkflow(rt.service.graphDeps).run(
      params as never,
      engineStep(step),
      { instanceId: instance_id, dryRun: true },
    );
    await step.do("complete", async () => {
      await storage.workflows.update(instance_id, { status: "complete", output: out ?? null });
      return true;
    });
    return out;
  }
}

/**
 * Per-run graph state (data layer plan, step 1): one object per run, named by the run id. It runs the
 * same run-store SQL as the local SQLite file, on its own SQLite storage. `close` archives the run to
 * R2 and then `deleteAll()`, so a finished run costs nothing to keep.
 */
export class RunState extends DurableObject<Env> {
  private readonly store: RunStore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const storage = ctx.storage as unknown as DurableSqlLike;
    ctx.blockConcurrencyWhile(async () => {
      for (const sql of RUN_STORE_SCHEMA) storage.sql.exec(sql);
    });
    this.store = sqlRunStore(durableSqlDriver(storage), r2BlobStore(env.FILES));
  }
  start(runId: string, nodeId: string, iteration: number) {
    return this.store.start(runId, nodeId, iteration);
  }
  get(runId: string, nodeId: string, iteration: number) {
    return this.store.get(runId, nodeId, iteration);
  }
  finish(runId: string, nodeId: string, iteration: number, p: NodeFinish) {
    return this.store.finish(runId, nodeId, iteration, p);
  }
  nodeRuns(runId: string) {
    return this.store.nodeRuns(runId);
  }
  put(v: StateValueRow) {
    return this.store.put(v);
  }
  putMany(vs: StateValueRow[]) {
    return this.store.putMany(vs);
  }
  latest(runId: string) {
    return this.store.latest(runId);
  }
  async close(runId: string): Promise<RunCloseResult> {
    const r = await this.store.close(runId);
    await this.ctx.storage.deleteAll();
    return r;
  }
}

/** The run store on Cloudflare: each call goes to that run's RunState object. */
export function durableRunStore(env: Env): RunStore {
  const blobs = r2BlobStore(env.FILES);
  const stub = (runId: string) =>
    env.RUN_STATE.getByName(runId) as unknown as DurableObjectStub<RunState>;
  return {
    start: async (r, n, i) => (await stub(r).start(r, n, i)) as GraphNodeRunRow,
    get: async (r, n, i) => (await stub(r).get(r, n, i)) as GraphNodeRunRow | null,
    finish: async (r, n, i, p) => {
      await stub(r).finish(r, n, i, p);
    },
    // A closed run reads from its archive, without waking (and re-creating) its emptied object.
    nodeRuns: async (r) =>
      (await runArchive(blobs, r))?.node_runs ?? ((await stub(r).nodeRuns(r)) as GraphNodeRunRow[]),
    put: async (v) => {
      await stub(v.run_id).put(v);
    },
    putMany: async (vs) => {
      const runId = vs[0]?.run_id;
      if (!runId) return;
      if (vs.some((v) => v.run_id !== runId)) throw new Error("putMany: one run at a time");
      await stub(runId).putMany(vs);
    },
    latest: async (r) => (await stub(r).latest(r)) as Awaited<ReturnType<RunStore["latest"]>>,
    close: async (r) => (await stub(r).close(r)) as RunCloseResult,
  };
}

/** Wakes one department's inbox (its Durable Object, named after the department). */
export async function wakeDepartment(env: Env, department: string): Promise<void> {
  const stub = env.DEPT_INBOX.getByName(
    department,
  ) as unknown as DurableObjectStub<DepartmentInbox>;
  await stub.wake(department);
}

/**
 * Departments plan PR 2: one inbox per department, the department's single worker. A wake sets an alarm
 * after the batch window (an alarm already set stays, so quick events share a run); the alarm runs one
 * batch at a time and keeps going while events wait. The run logic is runtime-neutral (runInboxOnce);
 * this object only gives it one place to run per department, and a timer.
 */
export class DepartmentInbox extends DurableObject<Env> {
  private running = false;

  async wake(department: string): Promise<void> {
    const depts = await bundledDepartments();
    const spec = depts.get(department)?.spec;
    if (!spec) return;
    await this.ctx.storage.put("department", department);
    const current = await this.ctx.storage.getAlarm();
    const at = wakeAt(current, Date.now(), spec.inbox.batch_window_s);
    if (at !== current) await this.ctx.storage.setAlarm(at);
  }

  override async alarm(): Promise<void> {
    const department = await this.ctx.storage.get<string>("department");
    if (!department) return;
    if (this.running) {
      await this.ctx.storage.setAlarm(Date.now() + 5_000);
      return;
    }
    this.running = true;
    try {
      const storage = storageOf(this.env);
      const r = await runInboxOnce(
        {
          storage,
          departments: await bundledDepartments(),
          handlers: departmentHandlers(),
          now: () => new Date(),
        },
        department,
      );
      // More waiting (a full batch, or events that arrived mid-run): run again shortly. A failed run
      // backs off a minute. A busy answer means a run elsewhere holds the lease: check back later.
      if (r.ran && r.status === "failed") await this.ctx.storage.setAlarm(Date.now() + 60_000);
      else if (r.ran) await this.ctx.storage.setAlarm(Date.now() + 1_000);
      else if (r.reason === "busy") await this.ctx.storage.setAlarm(Date.now() + 60_000);
      await storage.runtimeStatus.beat(`inbox:${department}`, r);
    } catch (e) {
      console.error(safeLogLine(`inbox ${department}`, e));
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
    } finally {
      this.running = false;
    }
  }
}

/**
 * Hard budgets (v2 Phase 3). One Budget Durable Object holds every reservation. Its methods use the
 * SQLite-backed synchronous KV API, so each runs to completion before the next starts: parallel
 * reservations can't jointly exceed a cap.
 */
export class BudgetObject extends DurableObject<Env> {
  private book() {
    return new BudgetBook(this.ctx.storage.kv);
  }
  reserve(id: string, amount: number, scopes: ScopeLimit[]): ReserveResult {
    return this.book().reserve(id, amount, scopes);
  }
  settle(id: string, actual: number): { overrun: number } {
    return this.book().settle(id, actual);
  }
  release(id: string): void {
    this.book().release(id);
  }
}

export function budgetPort(env: Env): BudgetPort {
  const stub = () => env.BUDGET.getByName("global") as unknown as DurableObjectStub<BudgetObject>;
  return {
    reserve: async (id, amount, scopes) =>
      (await stub().reserve(id, amount, scopes)) as ReserveResult,
    settle: async (id, actual) => (await stub().settle(id, actual)) as { overrun: number },
    release: async (id) => {
      await stub().release(id);
    },
  };
}

/** Workflows on Cloudflare: a row for the dashboard, then the Workflow instance (idempotent on id). */
export function cloudflareWorkflowPort(env: Env): WorkflowPort {
  const storage = storageOf(env);
  return {
    start: async (workflow, params, o) => {
      if (await storage.workflows.get(o.id)) return; // already started (webhook replay)
      const graph = workflow === GRAPH_WORKFLOW;
      const taskId = (params as { task_id?: string }).task_id;
      const playbook = graph
        ? ((taskId ? await storage.tasks.get(taskId) : null)?.playbook ?? "graph")
        : "claim_site";
      await storage.workflows.create({
        id: o.id,
        workflow,
        playbook,
        params,
        dry_run: !(await externalActionsAllowed(storage, loadInfraConfig(), playbook)),
        synthetic: o.synthetic,
      });
      await (graph ? env.GRAPH : env.ENGINE).create({
        id: o.id,
        params: { workflow, params, instance_id: o.id },
      });
    },
    // Events are buffered by Workflows itself; the D1 copy was never read on Cloudflare.
    sendEvent: async (id, type, payload) => {
      try {
        const graph = (await storage.workflows.get(id))?.workflow === GRAPH_WORKFLOW;
        await (await (graph ? env.GRAPH : env.ENGINE).get(id)).sendEvent({ type, payload });
      } catch (e) {
        console.error(safeLogLine(`sendEvent ${type} for ${id}`, e));
      }
    },
  };
}
