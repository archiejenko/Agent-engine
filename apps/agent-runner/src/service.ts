import {
  agentForPlaybook,
  type InfraConfig,
  loadAgentsConfig,
  loadDecisionsConfig,
  loadGraphPolicy,
  loadInfraConfig,
  loadMarketPacksConfig,
  loadModelsConfig,
  loadProductsConfig,
  loadSendRulesConfig,
  loadUniverseConfig,
  type ModelsConfig,
  rawOpportunity1,
  rawOpportunity1Signal,
} from "@ae/config";
import type { CompiledGraph } from "@ae/contracts";
import { compile, exportNodeLibrary } from "@ae/graph";
import { checkAllocation } from "@ae/guardrails";
import {
  assessCandidates,
  type BudgetPort,
  buildWorkflows,
  bundledGraph,
  type Candidate,
  type Channel,
  createPrintBatch,
  createTask,
  draftOfferReply,
  drawHoldout,
  estimatePaid,
  evGate,
  externalActionsAllowed,
  fakeIdeaAnswerer,
  fakeLetterWriter,
  fakeOutreachWriter,
  fakeReplyWriter,
  fakeSiteWriter,
  GRAPH_WORKFLOW,
  type GraphNodeJob,
  type GraphRuntimeDeps,
  graphRunWorkflow,
  holdoutSize,
  type KeyRing,
  type LoadedPlaybook,
  LocalBudgetPort,
  LocalWorkflowEngine,
  localWorkflowPort,
  openContractCard,
  outreachRoutes,
  type PlaybookImpl,
  PlaybookRunner,
  POST_REPLY,
  pinGraphOnTicket,
  playbooksPausedByKeys,
  processInbox,
  QUEUE_ORDER,
  recordBreach,
  recordContactBlocked,
  registerClaimTools,
  registerDepartmentTools,
  registerIntegrationTools,
  registerLetterTools,
  registerMailboxTools,
  registerOutreachTools,
  registerStandardTools,
  runGraphNodeJob,
  SME_LETTER,
  SME_OUTREACH,
  SpendGateway,
  type SuppressFn,
  sendGraphDecision,
  settleGraphRuns,
  signatureFor,
  storageMailbox,
  suggestPromotions,
  ToolRegistry,
  type WorkflowDef,
  type WorkflowPort,
} from "@ae/infra";
import {
  handleReplyNode,
  makeSuppressor,
  NODE_FAKE_HANDLERS,
  noteCandidateIcp,
  noticePageStatus,
  opportunityHost,
  providerRepliesSince,
  touchStartFor,
} from "@ae/nodes";
import {
  compileOpportunity,
  fakeExplainer,
  moduleStatus,
  STAGES,
  type StageName,
  salesLinkage,
} from "@ae/opportunity";
import {
  type AlertChannel,
  type BatchModelPort,
  type EmailSender,
  FakeAlertChannel,
  FakeBatchModel,
  FakeEmailSender,
  FakeInbox,
  FakeMcpToolClient,
  FakeModel,
  FakeRestToolClient,
  FakeWebFetcher,
  type Inbox,
  InMemoryQueue,
  type McpToolClient,
  type ModelClient,
  type ModelRequest,
  type QueueBus,
  type RestToolClient,
  type WebFetcher,
} from "@ae/ports";
import {
  HUMAN_REPORT,
  MONITORING_SUBSCRIPTION,
  queueAlerts,
  registerProductTools,
  WATCH_ALERT,
} from "@ae/products";
import {
  type BlobStore,
  memoryBlobStore,
  type RunStore,
  type SqlDriver,
  type Storage,
  type StoredTask,
  sqlRunStore,
} from "@ae/storage";
import {
  defaultContext,
  fakeWebsiteExtractor,
  SourceRegistry,
  type VerificationContext,
} from "@ae/verification";
import { fakePlanner } from "./fake-planner.ts";

export const PLAYBOOK_IMPLS = new Map<string, PlaybookImpl>([
  ["sme_outreach", SME_OUTREACH],
  ["sme_letter", SME_LETTER],
  ["human_report", HUMAN_REPORT],
  ["watch_alert", WATCH_ALERT],
  ["monitoring_subscription", MONITORING_SUBSCRIPTION],
  ["post_reply", POST_REPLY],
]);

/** Deterministic: restates Archie's feedback as the "why" and a rule built from the first topic. */
export function fakeLessonDistiller(r: ModelRequest): string {
  const u = JSON.parse(r.user) as { archies_feedback?: string; topics?: string[] };
  const fb = (u.archies_feedback ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  return JSON.stringify({
    why: `Archie rejected it because: ${fb || "no reason given"}`.slice(0, 600),
    principle:
      `On ${u.topics?.[0] ?? "this topic"}, apply Archie's feedback before drafting.`.slice(0, 300),
  });
}

/** The deterministic fake model used everywhere until cutover. */
export function fakeModel(): FakeModel {
  return new FakeModel({
    website_extract: fakeWebsiteExtractor,
    opportunity_explain: fakeExplainer,
    sme_outreach_draft: fakeOutreachWriter,
    sme_letter_draft: fakeLetterWriter,
    post_reply_draft: fakeReplyWriter,
    claim_site_draft: fakeSiteWriter,
    idea_answer: fakeIdeaAnswerer,
    graph_plan: fakePlanner,
    // v4: reply handling's classifier (handle_reply@1), the same fake the node evals use.
    handle_reply: NODE_FAKE_HANDLERS.handle_reply as (r: ModelRequest) => string,
    // Departments step 3: a lesson's "why it was wrong" and "principle" (typed JSON, checked by code).
    lesson_distill: fakeLessonDistiller,
  });
}

function sqlDriverOf(storage: Storage): SqlDriver {
  const driver = (storage as { driver?: SqlDriver }).driver;
  if (!driver)
    throw new Error("no run store given and the storage has no SQL driver to put one on");
  return driver;
}

export interface ServiceDeps {
  storage: Storage;
  /**
   * Per-run graph state (data layer plan, step 1): the RunState Durable Objects on Cloudflare, a
   * SQLite file locally. Absent: the run tables sit beside the storage's own database (tests, gates).
   */
  runs?: RunStore;
  /** Where closed runs are archived (R2 on Cloudflare, data/blobs locally). Absent: in memory. */
  blobs?: BlobStore;
  playbooks: Map<string, LoadedPlaybook>;
  model?: ModelClient;
  fetcher?: WebFetcher;
  queue?: QueueBus;
  ctx?: VerificationContext;
  infra?: InfraConfig;
  models?: ModelsConfig;
  impls?: Map<string, PlaybookImpl>;
  email?: EmailSender;
  alerts?: AlertChannel;
  inbox?: Inbox;
  now?: () => Date;
  /** Simulator runs: every task this service creates is marked synthetic (never learned from). */
  synthetic?: boolean;
  /** Hard budgets: the Budget Durable Object on Cloudflare; a locked in-process book locally. */
  budget?: BudgetPort;
  /** v3 rule 20: where tool keys come from (Secrets Store on Cloudflare). Absent = no keys (fakes). */
  keys?: KeyRing;
  /**
   * Integrations I1: the MCP transport behind the integration tools (`integrations.json`). The real
   * adapter on Cloudflare; a fake (no network) everywhere else. Calls still go through the registry.
   */
  mcp?: McpToolClient;
  /**
   * Outbound Phase 8 step 0: the REST transport behind treg and NeverBounce (a RoutingRestClient over the
   * real clients on Cloudflare). Absent: those tools can't run live. Calls still go through the registry
   * (allocation gate, caps, kill switches, effect records).
   */
  rest?: RestToolClient;
  /**
   * v4 Phase 3: the Batch API (non-urgent model work). The real adapter on Cloudflare when the model is
   * live; otherwise a fake over this service's model, so batched work runs end to end locally.
   */
  batch?: BatchModelPort;
  /**
   * v4 Phase 4 (Archie, 2026-12-02): the one suppression function. Reply handling suppresses through it,
   * so a lead queued at Smartlead is pulled at once. Default: our list only (no provider client).
   */
  suppress?: SuppressFn;
  /**
   * Task graph runtime (graph plan G2), behind GRAPH_ENGINE_ENABLED. Off: every task runs on the old
   * runner exactly as before. On: the listed playbooks run as graphs on the `graph_run` workflow.
   */
  graphEngine?: { enabled: boolean; playbooks?: string[] };
  /**
   * v4 Phase 4b, behind OPPORTUNITY_GRAPH_ENABLED (and GRAPH_ENGINE_ENABLED): email outreach for an
   * approved lead runs as a touch of the signed opportunity config (`raw`, default opportunity #1)
   * through its compiled graph, instead of the hand-built `sme_outreach` playbook.
   */
  opportunityGraph?: { enabled: boolean; raw?: Record<string, unknown> };
  /** Where graph_node jobs go (the queue on Cloudflare); locally they're drained in-process. */
  graphDispatch?: (job: GraphNodeJob) => Promise<void>;
  /** Starting workflows and sending them events (Cloudflare Workflows); defaults to the local engine. */
  workflowPort?: WorkflowPort;
  /**
   * Sandbox (graph plan G3). Every port must be a fake (the model may be real, for real costs); the
   * registry runs every external tool dry and injects no key; every task is synthetic; graph spend is
   * recorded as sandbox spend, never live. Construction refuses any live adapter.
   */
  sandbox?: boolean;
}

export class SandboxIsolationError extends Error {
  constructor(readonly port: string) {
    super(`sandbox refuses a live ${port}`);
  }
}

/** The ports a sandbox may be given: fakes only (the model is the one exception, for real costs). */
export function assertSandboxPorts(d: ServiceDeps): void {
  const live = (port: string, ok: boolean) => {
    if (!ok) throw new SandboxIsolationError(port);
  };
  live("key ring", d.keys === undefined);
  live("workflow port", d.workflowPort === undefined);
  live("graph dispatch", d.graphDispatch === undefined);
  live("email sender", d.email === undefined || d.email instanceof FakeEmailSender);
  live("inbox", d.inbox === undefined || d.inbox instanceof FakeInbox);
  live("alert channel", d.alerts === undefined || d.alerts instanceof FakeAlertChannel);
  live("web fetcher", d.fetcher === undefined || d.fetcher instanceof FakeWebFetcher);
  live("budget port", d.budget === undefined);
  live("MCP client", d.mcp === undefined || d.mcp instanceof FakeMcpToolClient);
  live("REST client", d.rest === undefined || d.rest instanceof FakeRestToolClient);
  live("batch model", d.batch === undefined || d.batch instanceof FakeBatchModel);
}

interface OpenCohort {
  id: string;
  seed: string;
  ranked: number;
  entities: Set<string>;
}

/**
 * The agent runner service. One tick: approved leads → tasks; Archie's dashboard decisions → applied;
 * queued tasks → run (customer work first); stuck tasks → timed out.
 */
export class AgentService {
  readonly storage: Storage;
  readonly infra: InfraConfig;
  readonly queue: QueueBus;
  readonly runner: PlaybookRunner;
  readonly playbooks: Map<string, LoadedPlaybook>;
  readonly tools: ToolRegistry;
  readonly model: ModelClient;
  /** Review fix 1+2: the one spend gateway (model calls, Batch API items, Gemini clients, paid tools). */
  readonly gateway: SpendGateway;
  /** Non-urgent model work (v4 Phase 3): submitted and collected by the `model_batches` job. */
  readonly batch: BatchModelPort;
  readonly suppress: SuppressFn;
  readonly email: EmailSender;
  /** D11: the Article 14 notice page's live status (named-person switch; fail closed). */
  readonly noticeStatus: () => Promise<number | null>;
  readonly alerts: AlertChannel;
  readonly inbox: Inbox;
  readonly ctx: VerificationContext;
  readonly synthetic: boolean;
  /** Local workflow engine (claim fulfilment); on Cloudflare, Workflows runs them instead. */
  readonly workflows: LocalWorkflowEngine;
  readonly workflowPort: WorkflowPort;
  readonly graphEngine: { enabled: boolean; playbooks: string[] };
  readonly opportunityGraph: {
    enabled: boolean;
    raw: Record<string, unknown>;
    /** True when the caller chose the config; otherwise the running version of opportunity #1 is used. */
    fixed: boolean;
  };
  readonly graphDeps: GraphRuntimeDeps;
  readonly sandbox: boolean;
  /** graph_node jobs waiting to run locally (on Cloudflare they go to the queue). */
  readonly graphJobs: GraphNodeJob[] = [];
  /** Test hooks applied to every locally processed graph job (gates inject crashes here). */
  graphJobHooks: Parameters<typeof runGraphNodeJob>[3] = {};

  constructor(d: ServiceDeps) {
    if (d.sandbox) assertSandboxPorts(d);
    this.sandbox = d.sandbox === true;
    this.storage = d.storage;
    this.infra = d.infra ?? loadInfraConfig();
    this.queue = d.queue ?? new InMemoryQueue();
    this.playbooks = d.playbooks;
    // One hard budget for every model call, Batch API item and paid tool (integrations I1).
    const budget = d.budget ?? new LocalBudgetPort();
    // Review fix 1+2 (2026-12-14): the ONE spend gateway. Every model call the service makes (runner,
    // workflows, planner, replies, idea answers, lead explanations, Telegram questions, the watcher) is
    // charged to a task, ticket or system budget, holds its worst case before it runs and writes its
    // cost event when it returns. A call that names nobody is refused.
    this.gateway = new SpendGateway({
      storage: d.storage,
      infra: this.infra,
      models: d.models ?? loadModelsConfig(),
      budget,
      mode: this.sandbox ? "sandbox" : "live",
      ...(d.now ? { now: d.now } : {}),
    });
    this.model = this.gateway.model(d.model ?? fakeModel());
    this.batch = d.batch ?? new FakeBatchModel(d.model ?? fakeModel());
    // The registry's per-minute limits run on the service's clock (a test or gate clock included).
    this.tools = new ToolRegistry(
      d.storage,
      this.infra,
      d.now ? () => (d.now as () => Date)().getTime() : undefined,
    );
    this.tools.keys = d.keys ?? null;
    this.tools.sandbox = this.sandbox;
    this.tools.budget = budget;
    const ctx = d.ctx ?? defaultContext();
    this.ctx = ctx;
    this.synthetic = d.synthetic === true || this.sandbox;
    this.suppress =
      d.suppress ??
      makeSuppressor({
        storage: d.storage,
        api: () => null,
        dryRun: async () => !(await externalActionsAllowed(d.storage, this.infra, "sme_outreach")),
        synthetic: this.synthetic,
      });
    this.email = d.email ?? new FakeEmailSender();
    this.alerts = d.alerts ?? new FakeAlertChannel();
    this.inbox = d.inbox ?? new FakeInbox();
    registerStandardTools(this.tools, {
      storage: d.storage,
      ctx,
      fetcher: d.fetcher ?? new FakeWebFetcher(new Map()),
    });
    const fetcher = d.fetcher ?? new FakeWebFetcher(new Map());
    // D11: send_email reads the Article 14 notice page's live status itself (fail closed).
    this.noticeStatus = () =>
      noticePageStatus(fetcher, loadSendRulesConfig().named_person.notice_url);
    registerOutreachTools(this.tools, {
      storage: d.storage,
      cfg: this.infra,
      email: this.email,
      noticeStatus: this.noticeStatus,
    });
    registerLetterTools(this.tools, { storage: d.storage, cfg: this.infra });
    registerMailboxTools(this.tools, { mailbox: storageMailbox(d.storage) });
    // Departments plan PR 3: set_followup (internal; the department's timers).
    registerDepartmentTools(this.tools, { storage: d.storage });
    // Integrations (I1): every outside tool in integrations.json, through this same registry.
    registerIntegrationTools(this.tools, {
      storage: d.storage,
      mcp: d.mcp ?? new FakeMcpToolClient(),
      // Phase 8 step 0: the real treg and NeverBounce clients on Cloudflare; none locally.
      ...(d.rest ? { rest: d.rest } : {}),
      sources: new SourceRegistry({ storage: d.storage, fetchers: {}, synthetic: this.synthetic }),
      synthetic: this.synthetic,
      ...(d.now ? { now: () => (d.now as () => Date)().getTime() } : {}),
    });
    registerClaimTools(this.tools, {
      storage: d.storage,
      cfg: this.infra,
      products: loadProductsConfig(),
      email: this.email,
    });
    registerProductTools(this.tools, {
      storage: d.storage,
      ctx,
      email: this.email,
      alerts: this.alerts,
      infra: this.infra,
      products: loadProductsConfig(),
    });
    // Any guardrail breach is recorded and auto-demotes the playbook one level.
    this.tools.onBreach = (b) =>
      recordBreach(d.storage, { ...b, base: d.playbooks.get(b.playbook)?.spec.autonomy ?? "L0" });
    this.runner = new PlaybookRunner({
      storage: d.storage,
      infra: this.infra,
      models: d.models ?? loadModelsConfig(),
      model: this.model,
      tools: this.tools,
      playbooks: d.playbooks,
      budget,
      impls: d.impls ?? PLAYBOOK_IMPLS,
      costMode: this.sandbox ? "sandbox" : "live",
      ...(d.now ? { now: d.now } : {}),
    });
    this.graphEngine = {
      enabled: d.graphEngine?.enabled === true,
      playbooks: d.graphEngine?.playbooks ?? ["sme_outreach"],
    };
    this.opportunityGraph = {
      enabled: d.opportunityGraph?.enabled === true && this.graphEngine.enabled,
      raw: d.opportunityGraph?.raw ?? rawOpportunity1(),
      fixed: !!d.opportunityGraph?.raw,
    };
    this.graphDeps = {
      opportunity: opportunityHost({
        storage: d.storage,
        cfg: this.infra,
        ctx,
        now: d.now ?? (() => new Date()),
        synthetic: this.synthetic,
        tools: this.tools,
        batch: this.batch,
        gateway: this.gateway,
      }),
      storage: d.storage,
      cfg: this.infra,
      policy: loadGraphPolicy(),
      models: d.models ?? loadModelsConfig(),
      runner: this.runner,
      dispatch:
        d.graphDispatch ??
        (async (job) => {
          this.graphJobs.push(job);
        }),
      runs: d.runs ?? sqlRunStore(sqlDriverOf(d.storage), d.blobs ?? memoryBlobStore()),
      toolPrice: (t) => this.tools.get(t)?.cost_gbp_per_call ?? 0,
      realSpend: this.model.name !== "fake-model",
      mode: this.sandbox ? "sandbox" : "live",
    };
    this.workflows = new LocalWorkflowEngine(
      d.storage,
      this.infra,
      [
        ...buildWorkflows({
          storage: d.storage,
          cfg: this.infra,
          products: loadProductsConfig(),
          tools: this.tools,
          model: this.model,
          playbooks: d.playbooks,
        }),
        graphRunWorkflow(this.graphDeps) as WorkflowDef<never, unknown>,
      ],
      d.now,
    );
    this.workflowPort = d.workflowPort ?? localWorkflowPort(this.workflows);
  }

  // ---- Task graph runtime (graph plan G2)

  /** Is this task's playbook routed to the graph runtime? */
  runsAsGraph(playbook: string): boolean {
    return this.graphEngine.enabled && this.graphEngine.playbooks.includes(playbook);
  }

  /** A task created from an approved plan: runs that graph (compiled when it was planned). */
  async startPlannedRun(task: StoredTask): Promise<StoredTask> {
    const ref = (task.state as { graph_spec: { graph_id: string; version: number } }).graph_spec;
    const row = await this.storage.graphSpecs.get(ref.graph_id, ref.version);
    if (row?.status !== "approved" || !row.compiled) {
      await this.storage.tasks.update(task.task_id, {
        status: "failed",
        error: `plan ${ref.graph_id}@${ref.version} isn't approved`,
      });
      return (await this.storage.tasks.get(task.task_id)) as StoredTask;
    }
    return this.startCompiledRun(task, row.compiled as CompiledGraph);
  }

  /** Compiles the playbook's converted graph (stored once) and starts a graph_run for the task. */
  async startGraphRun(task: StoredTask): Promise<StoredTask> {
    const pb = this.playbooks.get(task.playbook) as LoadedPlaybook;
    const spec = await bundledGraph(task.playbook);
    if (!spec) throw new Error(`${task.playbook} has no graph.json`);
    const lib = await this.nodeLibrary();
    const r = await compile(spec, lib, this.graphDeps.policy, {
      taskLane: task.lane,
      perTaskCapGbp: pb.spec.budget_gbp,
      earnedAutonomy: pb.spec.autonomy,
    });
    if (!r.compiled) {
      await this.storage.tasks.update(task.task_id, {
        status: "failed",
        error: `graph rejected: ${r.errors.map((e) => `${e.rule}: ${e.message}`).join("; ")}`.slice(
          0,
          500,
        ),
      });
      return (await this.storage.tasks.get(task.task_id)) as StoredTask;
    }
    return this.startCompiledRun(task, r.compiled);
  }

  /** The node library the compiler and the planner see: registered tools, roles, functions, playbooks. */
  async nodeLibrary() {
    return exportNodeLibrary({
      tools: this.tools.list(),
      models: this.graphDeps.models,
      policy: this.graphDeps.policy,
      playbooks: [...this.playbooks.values()].map((p) => ({
        name: p.spec.playbook,
        version: p.spec.version,
        autonomy: p.spec.autonomy,
        revenue_path: p.spec.revenue_path,
        steps: p.spec.steps as never,
        stats: { runs: 0, success_rate: null, avg_cost_gbp: null },
      })),
    });
  }

  /** Starts a graph_run for the task from an already compiled graph (a playbook's, or an approved plan). */
  async startCompiledRun(task: StoredTask, c: CompiledGraph): Promise<StoredTask> {
    const existing = await this.storage.graphSpecs.get(c.spec.graphId, c.spec.version);
    if (!existing)
      await this.storage.graphSpecs.add({
        graph_id: c.spec.graphId,
        version: c.spec.version,
        parent_version: null,
        task_id: c.spec.taskId,
        opportunity_id: (c.spec as { opportunityId?: string }).opportunityId ?? null,
        hypothesis_id: null,
        spec: c.spec,
        content_hash: null,
        registry_version: null,
        compiled: null,
        lane: null,
        worst_case_cost_gbp: null,
        autonomy: null,
        shape_fingerprint: null,
        status: "approved",
        attempt: 1,
        synthetic: false,
        created_by: "converter",
      });
    if (!existing || existing.content_hash !== c.contentHash)
      await this.storage.graphSpecs.setCompiled(c.spec.graphId, c.spec.version, {
        content_hash: c.contentHash,
        registry_version: c.registryVersion,
        compiled: c,
        lane: c.lane,
        worst_case_cost_gbp: c.worstCaseCostGbp,
        autonomy: c.autonomy,
        shape_fingerprint: c.shapeFingerprint,
      });
    // Core build Phase 2: the compiled graph is written to the task's ticket before it runs (id@version
    // → hash and node → agent). A graph already pinned there with another hash is refused.
    const agent = agentForPlaybook(loadAgentsConfig(), task.playbook)?.id ?? null;
    if (task.ticket_id)
      await pinGraphOnTicket({ storage: this.storage }, task.ticket_id, {
        graph_id: c.spec.graphId,
        version: c.spec.version,
        hash: c.contentHash,
        nodes: c.spec.nodes.map((n) => ({ id: n.id, kind: n.kind, agent })),
      });
    const run_id = crypto.randomUUID().replace(/-/g, "");
    const instance_id = `graph-${run_id}`;
    await this.storage.graphRuns.add({
      run_id,
      graph_id: c.spec.graphId,
      version: c.spec.version,
      instance_id,
      mode: this.sandbox ? "sandbox" : "live",
      status: "pending",
      started_at: new Date().toISOString(),
      synthetic: this.synthetic || task.synthetic,
      ticket_id: task.ticket_id,
      agent,
    });
    await this.storage.tasks.update(task.task_id, {
      status: "running",
      state: {
        ...(task.state ?? {}),
        graph_run: { run_id, instance_id, graph_id: c.spec.graphId, version: c.spec.version },
      },
    });
    await this.workflowPort.start(
      GRAPH_WORKFLOW,
      { run_id, task_id: task.task_id, graph_id: c.spec.graphId, version: c.spec.version },
      { id: instance_id, synthetic: this.synthetic || task.synthetic },
    );
    await this.processGraphJobs();
    return (await this.storage.tasks.get(task.task_id)) as StoredTask;
  }

  /**
   * v4 Phase 4b: one company's touch of the signed opportunity, run through its compiled graph on the
   * `graph_run` workflow. Refused (nothing started, with why) unless the config is signed at its current
   * hash, the opportunity is running, its current stage compiles (prices and linked sales from
   * `distribute` on), and the company has a verified role address. Idempotent per company.
   */
  /**
   * Outbound Phase 5: offers opportunity #1's signal version (v2) for signing, once. Its card is the one
   * contract path (rule 18); the safe default is "not now". Returns the card's status, or why there's none.
   */
  async proposeSignalVersion(): Promise<string> {
    const raw = rawOpportunity1Signal();
    const c = raw as { opportunity_id: string; version: number };
    const row = await this.storage.portfolio.opportunities.get(c.opportunity_id, c.version);
    if (row && row.status !== "proposed") return `v${c.version} is ${row.status}`;
    const r = await compileOpportunity(raw, {
      library: await this.nodeLibrary(),
      policy: this.graphDeps.policy,
      infra: this.infra,
      packs: loadMarketPacksConfig(),
      purpose: "dry_run",
    });
    if (!r.ok) return `v${c.version} doesn't compile: ${r.errors.map((e) => e.rule).join(", ")}`;
    const card = await openContractCard(this.storage, loadDecisionsConfig(), r, {
      synthetic: this.synthetic,
    });
    return `card ${card.id} (${card.status})`;
  }

  /**
   * Opportunity #1's config to run (outbound Phase 5): its signal version (v2) once Archie has signed it
   * and it runs; until then version 1, as signed. A caller-chosen config is always used as given.
   */
  async opportunityRaw(): Promise<Record<string, unknown>> {
    if (this.opportunityGraph.fixed) return this.opportunityGraph.raw;
    const v2 = rawOpportunity1Signal() as { opportunity_id: string; version: number };
    const row = await this.storage.portfolio.opportunities.get(v2.opportunity_id, v2.version);
    return row?.status === "running" ? (v2 as Record<string, unknown>) : this.opportunityGraph.raw;
  }

  async startOpportunityTouch(
    entityId: string,
    o: { holdout: boolean; cohort?: { id: string; arm: "ranked" | "holdout" } },
  ): Promise<{ task: StoredTask | null; created: boolean; refused?: string }> {
    const refuse = (why: string) => ({ task: null, created: false, refused: why });
    const library = await this.nodeLibrary();
    const common = {
      library,
      policy: this.graphDeps.policy,
      infra: this.infra,
      packs: loadMarketPacksConfig(),
    };
    const raw = await this.opportunityRaw();
    const pre = await compileOpportunity(raw, {
      ...common,
      purpose: "dry_run",
    });
    if (!pre.config) return refuse(`config invalid: ${pre.errors.map((e) => e.rule).join(", ")}`);
    const c = pre.config;
    const row = await this.storage.portfolio.opportunities.get(c.opportunity_id, c.version);
    if (row?.status !== "running")
      return refuse(`${c.opportunity_id}@${c.version} isn't running (${row?.status ?? "missing"})`);
    if (!(STAGES as readonly string[]).includes(row.stage ?? ""))
      return refuse(`${c.opportunity_id} is at ${row.stage}, which doesn't send`);
    const r = await compileOpportunity(raw, {
      ...common,
      purpose: "live",
      signature: await signatureFor(this.storage, c.opportunity_id, c.version),
      stage: row.stage as StageName,
      sales: await salesLinkage(this.storage, c.opportunity_id, c.version),
    });
    if (!r.ok || !r.compiled)
      return refuse(r.errors.map((e) => `${e.rule}: ${e.message}`).join("; "));
    // The hard gate (PLAN-outbound.md §7), before a touch or a run exists: only a company Archie
    // approved into this campaign. The graph's allocation_gate node and send@1 check it again.
    const gate = await checkAllocation(this.storage, {
      business_id: entityId,
      opportunity_id: c.opportunity_id,
      action: "write",
    });
    if (!gate.allowed) return refuse(`not in an approved campaign: ${gate.reason}`);
    const ts = await touchStartFor(
      {
        storage: this.storage,
        ctx: this.ctx,
        cfg: this.infra,
        now: () => new Date(),
        noticeStatus: this.noticeStatus,
      },
      c,
      entityId,
      { holdout: o.holdout },
    );
    if ("refused" in ts) return refuse(ts.refused);
    const pb = this.playbooks.get("sme_outreach") as LoadedPlaybook;
    const t = await createTask(this.storage, this.infra, this.playbooks, this.queue, {
      idempotency_key: `touch:${ts.touch_id}`,
      playbook: "sme_outreach",
      revenue_path: pb.spec.revenue_path,
      source_ref: `opportunity:${c.opportunity_id}@${c.version}:touch:${ts.touch_id}:entity:${entityId}`,
      lane: c.lane,
      state: {
        opportunity_inputs: ts.inputs,
        opportunity_touch: {
          opportunity_id: c.opportunity_id,
          version: c.version,
          config_hash: r.config_hash,
          touch_id: ts.touch_id,
          entity_id: entityId,
        },
        ...(o.cohort ? { cohort: o.cohort } : {}),
      },
      synthetic: this.synthetic,
    });
    if (!t.created) return { task: t.task, created: false };
    return { task: await this.startCompiledRun(t.task, r.compiled), created: true };
  }

  /** Runs queued graph_node jobs locally until none are left (each one wakes its run). */
  async processGraphJobs(
    hooks: Parameters<typeof runGraphNodeJob>[3] = this.graphJobHooks,
  ): Promise<number> {
    let n = 0;
    while (this.graphJobs.length) {
      const job = this.graphJobs.shift() as GraphNodeJob;
      await runGraphNodeJob(this.graphDeps, job, this.workflowPort, hooks);
      n++;
    }
    return n;
  }

  /** Approved opportunities become tasks (idempotent on the opportunity id). */
  async intakeApproved(): Promise<number> {
    const approved = await this.storage.opportunities.list({ status: "approved", limit: 500 });
    let created = 0;
    let cohort: OpenCohort | null = null;
    const pilotUsed = new Map<string, number>();
    for (const o of approved) {
      // Pilot modules (no backtest ≥ 3× lift yet) are capped per week; live modules aren't.
      if ((await moduleStatus(this.storage, o.module)) === "pilot") {
        if (!pilotUsed.has(o.module)) {
          const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
          const recent = (
            await this.storage.opportunities.list({
              module: o.module,
              status: "actioned",
              limit: 100_000,
            })
          ).filter((x) => (x.decided_at ?? "") >= weekAgo);
          pilotUsed.set(o.module, recent.length);
        }
        if ((pilotUsed.get(o.module) as number) >= this.infra.modules.pilot_weekly_limit) {
          await this.storage.alerts.raise(
            "pilot_limit",
            `${o.module} is in pilot: weekly limit of ${this.infra.modules.pilot_weekly_limit} reached; ${o.opportunity_id} waits`,
            {},
          );
          continue;
        }
        pilotUsed.set(o.module, (pilotUsed.get(o.module) as number) + 1);
      }
      let playbook = this.infra.playbook_for_module[o.module];
      if (!playbook) continue;
      if (this.infra.letters.fallback_for.includes(playbook)) {
        // Outreach: the same eligibility checks as the holdout (suppression, cooldown, PECR routing,
        // deliverable non-accountant registered office for letters), then the expected-value gate.
        cohort ??= await this.openCohort();
        const cand = (
          await assessCandidates(this.storage, this.ctx, this.infra, [o.entity_id])
        ).get(o.entity_id) as Candidate;
        const skip = async (
          reason: string,
          channel: Channel | null,
          pPaid: number | null,
          ev: number | null,
        ) => {
          await this.storage.cohorts.addMember({
            cohort_id: cohort?.id as string,
            entity_id: o.entity_id,
            arm: "ranked",
            channel,
            p_paid: pPaid,
            ev_gbp: ev,
            task_id: null,
            status: "skipped",
            reason,
          });
          await this.storage.opportunities.setStatus(o.opportunity_id, "actioned");
        };
        if (!cand.eligible) {
          if (cand.reason?.startsWith("cooldown: "))
            await recordContactBlocked(
              this.storage,
              o.entity_id,
              playbook,
              cand.reason.slice("cooldown: ".length),
            );
          await skip(cand.reason ?? "not eligible", null, null, null);
          continue;
        }
        const channel = cand.channel as Channel;
        if (channel === "letter") playbook = this.infra.letters.playbook;
        const pb = this.playbooks.get(playbook);
        if (!pb) continue;
        const est = await estimatePaid(this.storage, this.infra, playbook);
        const ev = evGate(this.infra, channel, est);
        if (!ev.send) {
          await skip(ev.reason as string, channel, ev.p_paid, ev.ev_gbp);
          continue;
        }
        // v4 Phase 4b: email goes through the signed opportunity's compiled graph when it's switched on.
        const viaGraph = this.opportunityGraph.enabled && channel === "email";
        const r = viaGraph
          ? await this.startOpportunityTouch(o.entity_id, {
              holdout: false,
              cohort: { id: cohort.id, arm: "ranked" },
            })
          : await createTask(this.storage, this.infra, this.playbooks, this.queue, {
              idempotency_key: `opportunity:${o.opportunity_id}`,
              playbook,
              revenue_path: pb.spec.revenue_path,
              source_ref: `opportunity:${o.opportunity_id}:entity:${o.entity_id}`,
              lane: o.lane,
              state: { cohort: { id: cohort.id, arm: "ranked" } },
              synthetic: this.synthetic,
            });
        if (!r.task) {
          // Refused before anything started (unsigned, not running, no role address): the lead waits
          // as a recorded skip, and Archie sees why.
          const why = (r as { refused?: string }).refused ?? "refused";
          await this.storage.alerts.raise("opportunity_touch_refused", `${o.entity_id}: ${why}`, {
            entity_id: o.entity_id,
          });
          await skip(why, channel, ev.p_paid, ev.ev_gbp);
          continue;
        }
        await this.storage.cohorts.addMember({
          cohort_id: cohort.id,
          entity_id: o.entity_id,
          arm: "ranked",
          channel,
          p_paid: ev.p_paid,
          ev_gbp: ev.ev_gbp,
          task_id: r.task.task_id,
          status: "assigned",
          reason: null,
        });
        if (r.created) {
          created++;
          cohort.ranked++;
          cohort.entities.add(o.entity_id);
        }
        await this.storage.opportunities.setStatus(o.opportunity_id, "actioned");
        continue;
      }
      const pb = this.playbooks.get(playbook);
      if (!pb) continue;
      const r = await createTask(this.storage, this.infra, this.playbooks, this.queue, {
        idempotency_key: `opportunity:${o.opportunity_id}`,
        playbook,
        revenue_path: pb.spec.revenue_path,
        source_ref: `opportunity:${o.opportunity_id}:entity:${o.entity_id}`,
        lane: o.lane,
        synthetic: this.synthetic,
      });
      if (r.created) created++;
      await this.storage.opportunities.setStatus(o.opportunity_id, "actioned");
    }
    if (cohort) created += await this.closeCohort(cohort);
    return created;
  }

  /** A new outreach cohort for this intake, with a recorded seed for its holdout draw. */
  private async openCohort(): Promise<OpenCohort> {
    const id = crypto.randomUUID();
    const seed = `${id}:${new Date().toISOString()}`;
    await this.storage.cohorts.create({
      id,
      seed,
      holdout_share: this.infra.measurement.holdout_share,
      ranked: 0,
      holdout: 0,
      synthetic: this.synthetic,
    });
    return { id, seed, ranked: 0, entities: new Set() };
  }

  /**
   * Draws the cohort's holdout: random, unranked, eligible companies (same compliance checks), sent the
   * same playbook for their channel. The EV gate is NOT applied to them, or they wouldn't be random.
   * Their drafts look identical in Review (decision D4).
   */
  private async closeCohort(c: OpenCohort): Promise<number> {
    const k = holdoutSize(c.ranked, this.infra.measurement.holdout_share);
    const picks = await drawHoldout(this.storage, this.ctx, this.infra, {
      seed: c.seed,
      k,
      universeName: loadUniverseConfig().name,
      exclude: c.entities,
    });
    let created = 0;
    for (const p of picks) {
      const playbook = p.channel === "letter" ? this.infra.letters.playbook : "sme_outreach";
      const pb = this.playbooks.get(playbook);
      if (!pb) continue;
      const est = await estimatePaid(this.storage, this.infra, playbook);
      const ev = evGate(this.infra, p.channel as Channel, est);
      // Holdout sends take the same route as the ranked ones (D4: they look identical in review).
      const r =
        this.opportunityGraph.enabled && p.channel === "email"
          ? await this.startOpportunityTouch(p.entity_id, {
              holdout: true,
              cohort: { id: c.id, arm: "holdout" },
            })
          : await createTask(this.storage, this.infra, this.playbooks, this.queue, {
              idempotency_key: `holdout:${c.id}:${p.entity_id}`,
              playbook,
              revenue_path: pb.spec.revenue_path,
              source_ref: `cohort:${c.id}:entity:${p.entity_id}`,
              lane: "open",
              state: { cohort: { id: c.id, arm: "holdout" } },
              synthetic: this.synthetic,
            });
      if (!r.task) continue;
      await this.storage.cohorts.addMember({
        cohort_id: c.id,
        entity_id: p.entity_id,
        arm: "holdout",
        channel: p.channel,
        p_paid: ev.p_paid,
        ev_gbp: ev.ev_gbp,
        task_id: r.task.task_id,
        status: "assigned",
        reason: null,
      });
      if (r.created) created++;
    }
    await this.storage.cohorts.setCounts(c.id, c.ranked, created);
    return created;
  }

  /**
   * Can we email this company within the outreach rules? A verified role address from its own website
   * and a corporate company type (anything else needs prior consent). Routing only, not a claim.
   */
  async emailable(entityId: string): Promise<boolean> {
    return (
      (await outreachRoutes(this.storage, this.ctx, this.infra, [entityId])).get(entityId) ===
      "email"
    );
  }

  /**
   * Reply handling for a reply to an opportunity's email: handle_reply@1 classifies it (rules first, then
   * the model on the words as untrusted data). Interested (`positive`) → the reply with a checkout link on
   * the Email draft card. True when that card exists; false hands it to the ordinary reply path.
   */
  async answerInterested(
    m: {
      message_id: string;
      touch_id: string;
      from: string;
      subject: string;
      body: string;
      received_at: string;
    },
    synthetic: boolean,
  ): Promise<boolean> {
    const r = await handleReplyNode(
      { message: { ...m } },
      {
        storage: this.storage,
        ctx: this.ctx,
        now: () => new Date(),
        synthetic,
        lane: "open",
        run_id: `reply:${m.message_id}`,
        model: this.model,
      },
    );
    if (r.status !== "done" || r.output?.class !== "positive") return false;
    // Outbound Phase 4 (icp ↔ local): a local business that replies positively but fits no ICP becomes
    // a candidate ICP for the next research run. Rules only; no model call here.
    const touch = await this.storage.touches.get(m.touch_id);
    if (touch?.business_id)
      await noteCandidateIcp(this.storage, {
        business_id: touch.business_id,
        reply_id: m.message_id,
        at: m.received_at,
        synthetic,
      });
    const d = await draftOfferReply(this.storage, {
      message_id: m.message_id,
      from: m.from,
      subject: m.subject,
      received_at: m.received_at,
      touch_id: m.touch_id,
      synthetic,
    });
    return "task" in d;
  }

  /** Decisions recorded by the dashboard API (which can't run playbooks itself). */
  async applyPendingDecisions(): Promise<number> {
    const waiting = await this.storage.tasks.list({ status: "awaiting_approval", limit: 500 });
    let n = 0;
    for (const t of waiting) {
      const pd = (
        t.state as {
          pending_decision?: {
            decision: "approve" | "edit" | "reject";
            edited_text: string | null;
            defaulted?: boolean;
          };
        }
      ).pending_decision;
      if (!pd) continue;
      const state = { ...(t.state as Record<string, unknown>) };
      delete state.pending_decision;
      await this.storage.tasks.update(t.task_id, { state });
      // Through `decide`, so a graph-run task's answer reaches its waiting workflow (v4 Phase 4b fix:
      // this used to call the old runner directly, which can't resume a graph run).
      await this.decide(t.task_id, pd.decision, pd.edited_text, {
        defaulted: pd.defaulted === true,
      });
      n++;
    }
    return n;
  }

  async decide(
    taskId: string,
    decision: "approve" | "edit" | "reject",
    editedText: string | null,
    o: { defaulted?: boolean } = {},
  ) {
    const task = await this.storage.tasks.get(taskId);
    if (task && (task.state as { graph_run?: unknown }).graph_run) {
      // A graph-run task: Archie's decision is the event its approval node is waiting for.
      if (
        !(await sendGraphDecision(this.storage, this.workflowPort, task, decision, editedText, o))
      )
        throw new Error(`task ${taskId} isn't waiting for approval`);
      await this.processGraphJobs();
      return (await this.storage.tasks.get(taskId)) as StoredTask;
    }
    return this.runner.decide(taskId, decision, editedText);
  }

  /** Run queued tasks, customer-waiting first. Uses the queue, falling back to the tasks table. */
  async runQueued(max = 50): Promise<StoredTask[]> {
    const done: StoredTask[] = [];
    const queued = await this.storage.tasks.list({ status: "queued", limit: 5000, order: "asc" });
    const rank = (p: string) => QUEUE_ORDER.indexOf(p as (typeof QUEUE_ORDER)[number]);
    // Tasks of playbooks paused by a failing key wait without taking a slot (v3 rule 20).
    const paused = await playbooksPausedByKeys(this.storage);
    const runnable = queued.filter((t) => !paused.has(t.playbook));
    for (const t of runnable.sort((a, b) => rank(a.priority) - rank(b.priority)).slice(0, max)) {
      done.push(
        (t.state as { graph_spec?: unknown }).graph_spec
          ? await this.startPlannedRun(t)
          : this.runsAsGraph(t.playbook)
            ? await this.startGraphRun(t)
            : await this.runner.run(t.task_id),
      );
    }
    for (const q of QUEUE_ORDER) await this.queue.receive(q, 10_000); // drained: the table is the source of truth locally
    return done;
  }

  /** Due follow-ups → new outreach tasks (each still needs its own approval at L1). */
  async processFollowups(now = new Date()): Promise<number> {
    let created = 0;
    for (const f of await this.storage.followups.due(now.toISOString())) {
      const opp = f.opportunity_id;
      const r = await createTask(this.storage, this.infra, this.playbooks, this.queue, {
        idempotency_key: `followup:${f.thread_id}:${f.attempt}`,
        playbook: "sme_outreach",
        revenue_path: "sme_outreach",
        source_ref: opp
          ? `opportunity:${opp}:entity:${f.entity_id}`
          : `followup:${f.thread_id}:entity:${f.entity_id}`,
        lane: "open",
        state: { followup: { thread_id: f.thread_id, attempt: f.attempt } },
      });
      await this.storage.followups.mark(f.thread_id, f.attempt, "created");
      if (r.created) created++;
    }
    return created;
  }

  async tick(max = 50) {
    const now = new Date();
    const lastCheck =
      (await this.storage.controls.get<string>("watch:last_check")) ?? "1970-01-01T00:00:00Z";
    const alerts = await queueAlerts(
      this.storage,
      this.infra,
      this.playbooks,
      this.queue,
      lastCheck,
    );
    await this.storage.controls.set("watch:last_check", now.toISOString(), "runner");
    const lastInbox =
      (await this.storage.controls.get<string>("inbox:last_poll")) ?? "1970-01-01T00:00:00Z";
    const inbox = await processInbox(
      this.storage,
      this.infra,
      this.inbox,
      lastInbox,
      this.suppress,
    );
    // Each reply to our outreach (not an opt-out) gets a drafted answer for Archie (post_reply, L0).
    // An interested reply to an opportunity's email gets the reply with a checkout link instead
    // (Archie, 2026-12-04): same Email draft card, link made only on approval.
    for (const r of inbox.to_answer) {
      const touchId = r.task_id
        ? (
            (await this.storage.tasks.get(r.task_id))?.state as
              | {
                  opportunity_touch?: { touch_id?: string };
                }
              | undefined
          )?.opportunity_touch?.touch_id
        : undefined;
      if (
        touchId &&
        (await this.answerInterested(
          { ...r.message, message_id: r.message.id, touch_id: touchId },
          r.synthetic,
        ))
      )
        continue;
      if (this.playbooks.has("post_reply"))
        await createTask(this.storage, this.infra, this.playbooks, this.queue, {
          idempotency_key: `reply:${r.message.id}`,
          playbook: "post_reply",
          revenue_path: "sme_outreach",
          source_ref: `reply:${r.message.id}:entity:${r.entity_id}`,
          lane: "open",
          state: { reply: r.message, thread_id: r.thread_id },
          synthetic: r.synthetic,
        });
    }
    await this.storage.controls.set("inbox:last_poll", now.toISOString(), "runner");
    // Smartlead replies (opportunity sends): the same interested-reply card.
    const lastProvider =
      (await this.storage.controls.get<string>("provider:last_reply_answer")) ??
      "1970-01-01T00:00:00Z";
    for (const r of await providerRepliesSince(this.storage, lastProvider)) {
      const touch = await this.storage.touches.get(r.touch_id);
      await this.answerInterested(r, touch?.synthetic ?? this.synthetic);
    }
    await this.storage.controls.set("provider:last_reply_answer", now.toISOString(), "runner");
    const followups = await this.processFollowups(now);
    const intake = await this.intakeApproved();
    const decisions = await this.applyPendingDecisions();
    // Task graph G5 (behind GRAPH_ENGINE_ENABLED): settle finished runs, then suggest promotions.
    if (this.graphEngine.enabled) {
      await settleGraphRuns(this.storage, this.graphDeps.policy, { now });
      await suggestPromotions(this.storage, this.graphDeps.policy, now);
    }
    const ran = await this.runQueued(max);
    const timedOut = await this.runner.timeoutStuck();
    // Weekly print batch of prepared letters (at most one per batch_every_days).
    const batch = await createPrintBatch(this.storage, this.infra, { now });
    return {
      intake,
      decisions,
      ran: ran.length,
      timed_out: timedOut,
      alerts,
      inbox,
      followups,
      print_batch: batch?.id ?? null,
    };
  }
}
