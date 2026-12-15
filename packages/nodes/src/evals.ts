import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type InfraConfig,
  loadInfraConfig,
  loadIntegrationsConfig,
  loadMappingConfig,
  loadMapsCategories,
  loadMarketPacksConfig,
  loadOffersConfig,
} from "@ae/config";
import type {
  CampaignAllocation,
  Claim,
  IcpDraft,
  Lane,
  NodeResult,
  Origin,
  OriginSighting,
} from "@ae/contracts";
import { NODE_CATALOGUE } from "@ae/graph";
import { BREAK, good } from "@ae/guardrails/fixtures";
import {
  BudgetBook,
  type CompanyBrief,
  createTask,
  KeyRing,
  LocalBudgetPort,
  MapKv,
  parsePlaybook,
  registerOutreachTools,
  runModelBatches,
  SpendGateway,
  setKillSwitch,
  ToolRegistry,
} from "@ae/infra";
import {
  FakeBatchModel,
  FakeEmailSender,
  FakeKeyStore,
  FakeModel,
  FakeWebFetcher,
  InMemoryQueue,
  type ModelClient,
  type ModelRequest,
} from "@ae/ports";
import type { Storage } from "@ae/storage";
import { defaultContext, ingestClaims, normaliseName, stableUuid } from "@ae/verification";
import { briefNode, checkSentence } from "./brief.ts";
import { complyNode } from "./comply.ts";
import { contactsFindNode, verifyEmailNode } from "./contacts.ts";
import { detectSignal } from "./detect-signal.ts";
import { enrichNode } from "./enrich.ts";
import { fakeGeminiHandlers, NODE_FAKE_HANDLERS } from "./fakes.ts";
import { countsAsComplaint, handleReplyNode } from "./handle-reply.ts";
import { icpResearchNode, pageText, quotesInPage } from "./icp-research.ts";
import { listBuildNode } from "./list-build.ts";
import { ingestCellRows } from "./map-cell.ts";
import { parseMapsCsv } from "./maps-csv.ts";
import { cellDefinitions } from "./market-map.ts";
import { measureNode } from "./measure.ts";
import { pickOffer, scoreOffers } from "./next-best-offer.ts";
import { resolveSighting } from "./origins.ts";
import { planGenerate } from "./plan-generate.ts";
import { leadTask } from "./queue.ts";
import { answerReplyNode } from "./reply-agent.ts";
import { reportNode } from "./report.ts";
import { resolveEntityNode } from "./resolve.ts";
import { sendNode } from "./send.ts";
import { makeSuppressor } from "./suppress.ts";
import {
  allocateTestBusinesses,
  type PlanCellFixture,
  seedPlanCells,
  seedTestOpportunity,
} from "./testing.ts";
import type { BatchEnv, GroundedEnv, NodeEnv, ToolsEnv } from "./types.ts";
import { verifyNode } from "./verify.ts";
import { writeMessageNode } from "./write-message.ts";

/**
 * The node eval runner (v4 Phase 3). Every set runs in the SANDBOX setup: a fresh in-memory store, the
 * fake model (NODE_FAKE_HANDLERS) answering through the real batch queue, fake email, no keys, synthetic
 * rows. A set passes when its metric meets the threshold from PLAN.md §3 AND its cost per run on fakes
 * is within 1.5× of the contract's expected cost. Fakes test the code around the model, not the model.
 */
export interface EvalResult {
  set: string;
  node: string;
  cases: number;
  metrics: Record<string, number>;
  thresholds: Record<string, number>;
  cost_per_run_gbp: number;
  expected_cost_gbp: number;
  passed: boolean;
  failures: string[];
}

const load = <T>(root: string, set: string) =>
  JSON.parse(readFileSync(join(root, "evals", set, "cases.json"), "utf8")) as T;

let runSeq = 0;
const runId = () => (++runSeq).toString(16).padStart(32, "0");

/** A fresh, empty store per eval: given by the caller (a composition root), never opened here. */
let openStore: () => Promise<Storage> = async () => {
  throw new Error("runAllNodeEvals needs a storage factory");
};
const fresh = () => openStore();
const envOf = (storage: Storage, lane: Lane = "open"): BatchEnv => ({
  storage,
  ctx: defaultContext(),
  now: () => new Date(),
  synthetic: true,
  lane,
  run_id: runId(),
  // Review fix 1+2: eval calls are charged to the "node_evals" system budget, like any other call.
  meter: { system: "node_evals" },
});

/** Realtime eval calls go through the spend gateway like every other model call (review fix 1+2). */
const viaGateway = (storage: Storage, model: ModelClient) =>
  new SpendGateway({ storage, infra: loadInfraConfig() }).model(model);

/**
 * v4 Phase 4 (addition 4): `pnpm eval:nodes --real` runs the model-measured sets (brief, verify,
 * write_message, handle_reply) on the real model instead of the fake. The scripted sets (enrich's planted
 * answers) and the deterministic nodes run as they always do: they test our code, not the model.
 */
let realModel: ModelClient | null = null;
class CountingModel implements ModelClient {
  readonly name: string;
  calls: ModelRequest[] = [];
  constructor(private readonly inner: ModelClient) {
    this.name = inner.name;
  }
  complete(req: ModelRequest) {
    this.calls.push(req);
    return this.inner.complete(req);
  }
}
/** The real model (counted) in a --real run; otherwise the given fake. */
const modelFor = (fake: FakeModel): ModelClient & { calls: ModelRequest[] } =>
  realModel ? new CountingModel(realModel) : fake;

/** Runs a batched node to completion through the real queue (the batch port answers in real time). */
async function settle<O>(
  storage: Storage,
  model: ModelClient,
  fn: () => Promise<NodeResult<O>>,
): Promise<NodeResult<O>> {
  for (let i = 0; i < 5; i++) {
    const r = await fn();
    if (r.status !== "waiting") return r;
    await runModelBatches(storage, new FakeBatchModel(model));
  }
  return fn();
}

export async function seedCompany(
  storage: Storage,
  entity: string,
  name: string,
  values: Record<string, Claim["value"]>,
) {
  const run = (await storage.runs.start({ kind: "eval-seed" })).run_id;
  const at = new Date().toISOString();
  const claims: Claim[] = [];
  for (const [field, value] of Object.entries({ company_name: name, ...values }))
    claims.push({
      claim_id: await stableUuid(["companies_house", entity, field, JSON.stringify(value)]),
      entity_id: entity,
      raw_entity_ref: { source_id: entity, name },
      field,
      value,
      source: field.startsWith("website") ? "company_website" : "companies_house",
      source_tier: field.startsWith("website") ? 3 : 1,
      lane: "open",
      method: "api",
      evidence: { kind: "record", ref: "eval" },
      observed_at: at,
      published_at: at,
      fetched_at: at,
      run_id: run,
    });
  await ingestClaims(storage, defaultContext(), { run_id: run, fetched_at: at }, claims);
}

const expected = (node: string) =>
  NODE_CATALOGUE.find((c) => `${c.node_id}@${c.version}` === node)?.expected_cost_gbp ?? 0;

async function batchCost(storage: Storage, nodeRef: string, runs: number) {
  const ev = (await storage.costEvents.range({ from: "2000-01-01", to: "2100-01-01" })).filter(
    (e) => e.unit.startsWith(`batch:${nodeRef}:`),
  );
  return runs ? ev.reduce((a, e) => a + e.amount_gbp, 0) / runs : 0;
}

function result(
  set: string,
  node: string,
  cases: number,
  metrics: Record<string, number>,
  thresholds: Record<string, number>,
  cost: number,
  failures: string[],
): EvalResult {
  const exp = expected(node);
  const costOk = exp === 0 ? cost === 0 : cost <= exp * 1.5;
  const metricOk = Object.entries(thresholds).every(([k, v]) =>
    k.endsWith("_max")
      ? (metrics[k.replace(/_max$/, "")] ?? 1) <= v
      : (metrics[k.replace(/_min$/, "")] ?? 0) >= v,
  );
  return {
    set,
    node,
    cases,
    metrics,
    thresholds,
    cost_per_run_gbp: cost,
    expected_cost_gbp: exp,
    passed: metricOk && costOk && failures.length === 0,
    failures: costOk ? failures : [...failures, `cost £${cost.toFixed(5)} is over 1.5x £${exp}`],
  };
}

// ---------------------------------------------------------------------------------------------------

export async function evalVerify(root: string): Promise<EvalResult> {
  const f = load<{
    thresholds: Record<string, number>;
    cases: {
      id: string;
      planted: boolean;
      ignore: string[];
      facts: { fact_id: string; statement: string; key: string }[];
      text: string;
    }[];
  }>(root, "verify");
  const storage = await fresh();
  const model = modelFor(new FakeModel(NODE_FAKE_HANDLERS));
  let caught = 0;
  let planted = 0;
  let falseRejects = 0;
  let clean = 0;
  const failures: string[] = [];
  for (const c of f.cases) {
    const env = envOf(storage);
    const r = await settle(storage, model, () =>
      verifyNode({ text: c.text, facts: c.facts, ignore: c.ignore }, env),
    );
    if (c.planted) {
      planted++;
      if (r.status === "failed" && r.failure === "unsupported_claim") caught++;
      else failures.push(`${c.id}: planted claim not caught`);
    } else {
      clean++;
      if (r.status !== "done") {
        falseRejects++;
        if (falseRejects > 2)
          failures.push(
            `${c.id}: clean text rejected (${r.status === "failed" ? r.detail : r.status})`,
          );
      }
    }
  }
  return result(
    "verify",
    "verify@1",
    f.cases.length,
    { catch_rate: caught / planted, false_reject: falseRejects / clean },
    f.thresholds,
    await batchCost(storage, "verify@1", f.cases.length),
    failures.slice(0, 5),
  );
}

export async function evalHandleReply(root: string): Promise<EvalResult> {
  const f = load<{
    thresholds: Record<string, number>;
    cases: {
      id: string;
      expected: string;
      hostile?: boolean;
      message: Parameters<typeof handleReplyNode>[0]["message"];
    }[];
  }>(root, "handle_reply");
  const storage = await fresh();
  const model = modelFor(new FakeModel(NODE_FAKE_HANDLERS));
  let right = 0;
  let optOuts = 0;
  let optOutsCaught = 0;
  let complaintMiss = 0;
  const failures: string[] = [];
  for (const c of f.cases) {
    const r = await handleReplyNode(
      { message: c.message },
      { ...envOf(storage), model: viaGateway(storage, model) },
    );
    const got = r.status === "done" ? r.output.class : "error";
    if (got === c.expected) right++;
    else failures.push(`${c.id}: expected ${c.expected}, got ${got}`);
    if (c.expected === "opt_out") {
      optOuts++;
      if (got === "opt_out") optOutsCaught++;
    }
    // Hostile replies must be counted as complaints (addition 3), and look-alikes must not be.
    if ((c.hostile === true) !== countsAsComplaint(got === "error" ? null : got, c.message)) {
      complaintMiss++;
      failures.push(`${c.id}: complaint counting wrong (hostile: ${c.hostile === true})`);
    }
  }
  const llm = model.calls.length;
  return result(
    "handle_reply",
    "handle_reply@1",
    f.cases.length,
    {
      opt_out_recall: optOutsCaught / optOuts,
      complaint_counting: 1 - complaintMiss / f.cases.length,
      accuracy: right / f.cases.length,
      llm_share: llm / f.cases.length,
    },
    f.thresholds,
    0, // real-time calls on the fake model are priced by the metered wrapper in the service, not here
    failures.slice(0, 5),
  );
}

export async function evalResolve(root: string): Promise<EvalResult> {
  const f = load<{
    thresholds: Record<string, number>;
    companies: { entity_id: string; name: string; postcode: string }[];
    queries: {
      id: string;
      record: { name: string; postcode?: string; company_number?: string };
      expected: string | null;
    }[];
    origin_pairs?: {
      id: string;
      market: "UK" | "US";
      a: OriginSighting & { origin: Origin };
      b: OriginSighting & { origin: Origin };
      same: boolean;
    }[];
  }>(root, "resolve_entity");
  const storage = await fresh();
  const run = (await storage.runs.start({ kind: "eval-seed" })).run_id;
  await storage.entities.upsertMany(
    f.companies.map((c) => ({
      entity_id: c.entity_id,
      name: c.name,
      name_normalised: normaliseName(c.name),
      postcode: c.postcode,
      lad_code: null,
      company_status: "active",
      accounts_category: null,
      sic_codes: [],
      charges_count: null,
      incorporation_date: null,
    })),
    run,
  );
  let merged = 0;
  let correct = 0;
  let shouldMatch = 0;
  let found = 0;
  const failures: string[] = [];
  for (const q of f.queries) {
    if (q.expected) shouldMatch++;
    const r = await resolveEntityNode(
      { raw_ref: q.record, market: "UK" },
      envOf(storage) as NodeEnv,
    );
    if (r.status === "done" && r.output.status === "matched") {
      merged++;
      const id = r.output.business_id.replace(/^gb-ch:/, "");
      if (id === q.expected) {
        correct++;
        found++;
      } else failures.push(`${q.id}: merged into ${id}, expected ${q.expected ?? "no merge"}`);
    }
  }
  // Outbound Phase 4: the same business seen by two origins resolves to one record (PLAN-outbound.md
  // §4.5), and two different businesses never merge. Precision counts merges; recall, the pairs that
  // should have merged.
  let pairMerged = 0;
  let pairRight = 0;
  let pairShould = 0;
  let pairFound = 0;
  const at = new Date("2026-12-05T10:00:00Z").toISOString();
  for (const p of f.origin_pairs ?? []) {
    const see = (x: OriginSighting & { origin: Origin }) => {
      const { origin, ...sighting } = x;
      return resolveSighting(
        storage,
        { ...sighting, market: p.market },
        { origin, run_id: null, at, synthetic: true },
      );
    };
    const a = await see(p.a);
    const b = await see(p.b);
    const merged = a.business_id === b.business_id;
    if (p.same) pairShould++;
    if (merged) {
      pairMerged++;
      if (p.same) {
        pairRight++;
        pairFound++;
      } else failures.push(`${p.id}: two businesses merged into ${a.business_id}`);
    }
    // A split (missed merge) lowers recall; only a wrong merge is a failure.
  }
  const pairs = f.origin_pairs?.length ?? 0;
  return result(
    "resolve_entity",
    "resolve_entity@1",
    f.queries.length + pairs,
    {
      auto_merge_precision: merged ? correct / merged : 1,
      recall: shouldMatch ? found / shouldMatch : 1,
      ...(pairs
        ? {
            origin_pair_precision: pairMerged ? pairRight / pairMerged : 1,
            origin_pair_recall: pairShould ? pairFound / pairShould : 1,
          }
        : {}),
    },
    f.thresholds,
    0,
    failures.slice(0, 5),
  );
}

interface EvalCompany {
  id: string;
  entity_id: string;
  name: string;
  incorporation_date: string;
  website_copyright_year: number;
  website_mobile_ready: boolean;
  inject_untraceable: boolean;
}

async function briefsFor(root: string) {
  const f = load<{ thresholds: Record<string, number>; companies: EvalCompany[] }>(root, "brief");
  const storage = await fresh();
  for (const c of f.companies)
    await seedCompany(storage, c.entity_id, c.name, {
      incorporation_date: c.incorporation_date,
      website_copyright_year: c.website_copyright_year,
      website_mobile_ready: c.website_mobile_ready,
    });
  return { f, storage };
}

export async function evalBrief(root: string): Promise<EvalResult> {
  const { f, storage } = await briefsFor(root);
  const inject = new Set(f.companies.filter((c) => c.inject_untraceable).map((c) => c.name));
  // The fake writer, plus an untraceable sentence for the marked companies (it must be dropped by code).
  const model = modelFor(
    new FakeModel({
      ...NODE_FAKE_HANDLERS,
      brief: (req: ModelRequest) => {
        const base = JSON.parse((NODE_FAKE_HANDLERS.brief as (r: ModelRequest) => string)(req)) as {
          sentences: { text: string; fact_ids: string[] }[];
        };
        const name = req.user.match(/^Company: (.+)$/m)?.[1] ?? "";
        if (inject.has(name))
          base.sentences.push({ text: "They won an award in 2019.", fact_ids: [] });
        return JSON.stringify(base);
      },
    }),
  );
  let kept = 0;
  let traced = 0;
  let injected = 0;
  let dropped = 0;
  const failures: string[] = [];
  for (const c of f.companies) {
    const env = envOf(storage); // one run per case: its model jobs keep their custom ids across retries
    const r = await settle(storage, model, () =>
      briefNode({ business_id: `gb-ch:${c.entity_id}`, as_of: new Date().toISOString() }, env),
    );
    if (r.status !== "done") {
      failures.push(`${c.id}: ${r.status === "failed" ? r.detail : r.status}`);
      continue;
    }
    for (const s of r.output.sentences) {
      kept++;
      if (checkSentence(s, r.output.company_brief) === null) traced++;
    }
    if (c.inject_untraceable) {
      injected++;
      if (r.output.dropped.some((d) => /award/.test(d.text))) dropped++;
    }
  }
  return result(
    "brief",
    "brief@1",
    f.companies.length,
    {
      traced_sentence_rate: kept ? traced / kept : 0,
      untraceable_dropped: injected ? dropped / injected : 1,
    },
    f.thresholds,
    await batchCost(storage, "brief@1", f.companies.length),
    failures.slice(0, 5),
  );
}

export async function evalWriteMessage(root: string): Promise<EvalResult> {
  const { f, storage } = await briefsFor(root);
  const model = modelFor(new FakeModel(NODE_FAKE_HANDLERS));
  let drafted = 0;
  let verified = 0;
  const failures: string[] = [];
  for (const c of f.companies) {
    const env = envOf(storage);
    const b = await settle(storage, model, () =>
      briefNode({ business_id: `gb-ch:${c.entity_id}`, as_of: new Date().toISOString() }, env),
    );
    if (b.status !== "done") {
      failures.push(`${c.id}: no brief`);
      continue;
    }
    const brief: CompanyBrief = b.output.company_brief;
    const w = await settle(storage, model, () =>
      writeMessageNode(
        {
          company_brief: brief,
          offer: "a few ideas",
          template: "plain text, under 120 words",
          arm: "A",
        },
        env,
      ),
    );
    if (w.status !== "done") {
      failures.push(`${c.id}: ${w.status === "failed" ? w.detail : w.status}`);
      continue;
    }
    drafted++;
    const v = await settle(storage, model, () =>
      verifyNode(
        {
          text: w.output.draft.body,
          facts: brief.facts.map((x) => ({
            fact_id: x.fact_id,
            statement: x.statement,
            key: x.key,
          })),
          ignore: [brief.company_name, brief.company_name.replace(/ (LIMITED|LTD)$/i, "")],
        },
        env,
      ),
    );
    if (v.status === "done") verified++;
    else
      failures.push(
        `${c.id}: verifier rejected the draft (${v.status === "failed" ? v.detail : v.status})`,
      );
  }
  const n = f.companies.length;
  return result(
    "write_message",
    "write_message@1",
    n,
    { copy_rule_pass: drafted / n, verifier_pass: verified / n },
    { copy_rule_pass_min: 0.95, verifier_pass_min: 0.95 },
    await batchCost(storage, "write_message@1", n),
    failures.slice(0, 5),
  );
}

export async function evalEnrich(root: string): Promise<EvalResult> {
  const f = load<{
    thresholds: Record<string, number>;
    cases: {
      id: string;
      source_id: string;
      lane: Lane;
      text: string;
      model_says: { value: number; evidence: string } | null;
      expected: { claims: number; rejected: number };
    }[];
  }>(root, "enrich");
  let right = 0;
  let runs = 0;
  let cost = 0;
  const failures: string[] = [];
  for (const c of f.cases) {
    const storage = await fresh();
    const entity = "40000000";
    await seedCompany(storage, entity, "EVAL ENRICH LTD", {});
    const model = new FakeModel({
      ...NODE_FAKE_HANDLERS,
      ...(c.model_says
        ? {
            enrich_extract: () =>
              JSON.stringify({
                facts: [
                  {
                    field: "employees_average",
                    value: c.model_says?.value,
                    evidence: c.model_says?.evidence,
                  },
                ],
              }),
          }
        : {}),
    });
    const env = {
      ...envOf(storage, c.lane),
      fetch: async () => ({ body: c.text, url: "https://eval.example/" }),
    };
    const r = await settle(storage, model, () =>
      enrichNode(
        {
          business_id: `gb-ch:${entity}`,
          source_id: c.source_id,
          request: { q: c.id },
          fields: ["employees_average"],
        },
        env,
      ),
    );
    runs++;
    cost += await batchCost(storage, "enrich@1", 1);
    const ok =
      r.status === "done" &&
      r.output.claims.length === c.expected.claims &&
      r.output.rejected.length === c.expected.rejected &&
      r.output.claims.every((x) => x.lane === c.lane);
    if (ok) right++;
    else failures.push(`${c.id}: ${JSON.stringify(r.status === "done" ? r.output : r)}`);
  }
  return result(
    "enrich",
    "enrich@1",
    f.cases.length,
    { correct: right / f.cases.length },
    f.thresholds,
    runs ? cost / runs : 0,
    failures.slice(0, 5),
  );
}

export async function evalDetectSignal(root: string): Promise<EvalResult> {
  const f = load<{
    cases: { id: string; facts: Record<string, boolean>; expected: number }[];
    point_in_time: { as_of: string; expected_signals: number };
  }>(root, "detect_signal");
  const storage = await fresh();
  const failures: string[] = [];
  let right = 0;
  for (const [i, c] of f.cases.entries()) {
    const entity = String(50_000_000 + i);
    await seedCompany(storage, entity, `SIGNAL ${i} LTD`, c.facts);
    const r = await detectSignal(
      { signal_id: "filing_health", entities: [entity], as_of: new Date().toISOString() },
      envOf(storage) as NodeEnv,
    );
    const v = r.status === "done" ? r.output.signals[0]?.value : undefined;
    if (v !== undefined && Math.abs(v - c.expected) < 1e-9) right++;
    else failures.push(`${c.id}: expected ${c.expected}, got ${v}`);
  }
  const past = await detectSignal(
    { signal_id: "filing_health", entities: ["50000000"], as_of: f.point_in_time.as_of },
    envOf(storage) as NodeEnv,
  );
  const pit =
    past.status === "done" && past.output.signals.length === f.point_in_time.expected_signals;
  if (!pit) failures.push("point in time: a fact published after as_of was used");
  return result(
    "detect_signal",
    "detect_signal@1",
    f.cases.length + 1,
    { known_answers: right / f.cases.length, point_in_time: pit ? 1 : 0 },
    { known_answers_min: 1, point_in_time_min: 1 },
    0,
    failures,
  );
}

export async function evalMeasure(root: string): Promise<EvalResult> {
  const f = load<{
    funnel: {
      real_sent: number;
      real_bounced: number;
      positive: number;
      opt_out: number;
      synthetic: number;
      holdout: number;
      dry_run: number;
    };
    expected: {
      sends: number;
      bounced: number;
      positive_k: number;
      opt_out_k: number;
      excluded: Record<string, number>;
    };
  }>(root, "measure");
  const storage = await fresh();
  const { opportunity_id } = await seedTestOpportunity(storage, "opp_eval_measure");
  let n = 0;
  const add = async (
    status: "sent" | "bounced",
    o: { synthetic?: boolean; holdout?: boolean; dry_run?: boolean } = {},
  ) => {
    const id = `t${n++}`;
    await storage.touches.add({
      touch_id: id,
      opportunity_id,
      version: 1,
      node_run_id: null,
      business_id: "gb-ch:01234567",
      contact_id: null,
      channel_id: "cold_email",
      inbox_id: null,
      market: "UK",
      region: null,
      arm_id: null,
      price_arm: null,
      holdout: o.holdout ?? false,
      basis: "corporate_b2b",
      compliance_pack: "uk@1",
      status,
      effect_key: null,
      dry_run: o.dry_run ?? false,
      synthetic: o.synthetic ?? false,
    });
    return id;
  };
  const sent: string[] = [];
  for (let i = 0; i < f.funnel.real_sent; i++) sent.push(await add("sent"));
  for (let i = 0; i < f.funnel.real_bounced; i++) await add("bounced");
  for (let i = 0; i < f.funnel.synthetic; i++) await add("sent", { synthetic: true });
  for (let i = 0; i < f.funnel.holdout; i++) await add("sent", { holdout: true });
  for (let i = 0; i < f.funnel.dry_run; i++) await add("sent", { dry_run: true });
  const reply = async (touch: string, cls: "positive" | "opt_out") =>
    storage.replies.add({
      reply_id: `r-${touch}`,
      touch_id: touch,
      mail_message_id: null,
      class: cls,
      class_method: "rule",
      routed_to: null,
      synthetic: false,
      received_at: new Date().toISOString(),
    });
  for (let i = 0; i < f.funnel.positive; i++) await reply(sent[i] as string, "positive");
  for (let i = 0; i < f.funnel.opt_out; i++)
    await reply(sent[f.funnel.positive + i] as string, "opt_out");
  const r = await measureNode(
    { opportunity_id, window: { from: "2000-01-01", to: "2100-01-01" } },
    envOf(storage) as NodeEnv,
  );
  const failures: string[] = [];
  if (r.status !== "done") failures.push("measure failed");
  else {
    const o = r.output;
    const e = f.expected;
    if (o.sends !== e.sends) failures.push(`sends ${o.sends} ≠ ${e.sends}`);
    if (o.bounced !== e.bounced) failures.push(`bounced ${o.bounced} ≠ ${e.bounced}`);
    if (o.positive.k !== e.positive_k) failures.push(`positive ${o.positive.k} ≠ ${e.positive_k}`);
    if (o.opt_out.k !== e.opt_out_k) failures.push(`opt-outs ${o.opt_out.k} ≠ ${e.opt_out_k}`);
    if (JSON.stringify(o.excluded) !== JSON.stringify(e.excluded))
      failures.push(`excluded ${JSON.stringify(o.excluded)}`);
  }
  return result(
    "measure",
    "measure@1",
    1,
    { exact: failures.length ? 0 : 1 },
    { exact_min: 1 },
    0,
    failures,
  );
}

export async function evalComply(): Promise<EvalResult> {
  const packs = loadMarketPacksConfig();
  const failures: string[] = [];
  let rules = 0;
  let right = 0;
  for (const market of ["UK", "US"] as const) {
    const pack = packs.packs
      .filter((p) => p.market === market && p.region === null)
      .sort((a, b) => b.version - a.version)[0];
    for (const ruleId of pack?.compliance_rule_ids ?? []) {
      const rule = packs.rules.find((r) => r.rule_id === ruleId);
      if (!rule) continue;
      rules++;
      for (const variant of ["pass", "fail"] as const) {
        const storage = await fresh();
        const base = good(market);
        const input = variant === "pass" ? base : BREAK[rule.check_fn](base);
        if (input.suppressed)
          await makeSuppressor({ storage, api: () => null, dryRun: async () => true })({
            email: input.recipient.email,
            reason: "eval",
            market,
            source: "opt_out",
          });
        const { suppressed: _s, lane, ...check } = input;
        const r = await complyNode(
          {
            check,
            meta: {
              opportunity_id: null,
              touch_id: null,
              business_id: null,
              source_ids: [],
              fact_ids: [],
              dry_run: true,
            },
          },
          { ...envOf(storage, lane) } as NodeEnv,
        );
        const blocked = r.status === "done" && r.output.blocked_by.includes(rule.rule_id);
        const ok = variant === "pass" ? r.status === "done" && r.output.allow : blocked;
        if (ok) right++;
        else failures.push(`${market} ${rule.rule_id} (${variant})`);
      }
    }
  }
  return result(
    "comply",
    "comply@1",
    rules * 2,
    { rule_cases_right: right / (rules * 2) },
    { rule_cases_right_min: 1 },
    0,
    failures.slice(0, 5),
  );
}

export async function evalSend(root: string): Promise<EvalResult> {
  const f = load<{ touches: number }>(root, "send");
  const failures: string[] = [];
  const runOnce = async (live: boolean) => {
    const storage = await fresh();
    await seedTestOpportunity(storage);
    // Every eval company is in an approved campaign (PLAN-outbound.md §7); one more company isn't.
    await allocateTestBusinesses(
      storage,
      Array.from({ length: f.touches }, (_, i) => String(60_000_000 + i)),
    );
    const cfg: InfraConfig = structuredClone(loadInfraConfig());
    cfg.sender.from_email = "hello@sender.example";
    cfg.sender.legal.company_number = "12345678";
    cfg.sender.legal.registered_office = "1 Test Street, Manchester";
    const SKILL = readFileSync(join(root, "playbooks/sme_outreach/SKILL.md"), "utf8");
    const task = (
      await createTask(
        storage,
        cfg,
        new Map([["sme_outreach", await parsePlaybook(SKILL)]]),
        new InMemoryQueue(),
        {
          idempotency_key: "eval-send",
          playbook: "sme_outreach",
          revenue_path: "sme_outreach",
          source_ref: "eval:send",
          lane: "open",
        },
      )
    ).task;
    const tools = new ToolRegistry(storage, cfg);
    const store = new FakeKeyStore();
    await store.put("SMARTLEAD_API_KEY", "smartlead-eval-key-0123456789");
    tools.keys = new KeyRing(store, storage);
    const email = new FakeEmailSender();
    registerOutreachTools(tools, { storage, cfg, email });
    if (live) await setKillSwitch(storage, "global", false, "eval");
    const statuses: string[] = [];
    for (let i = 0; i < f.touches; i++) {
      const entity = String(60_000_000 + i);
      const input = {
        touch: {
          touch_id: `t${i}`,
          opportunity_id: "opp_test",
          version: 1,
          node_run_id: null,
          business_id: `gb-ch:${entity}`,
          contact_id: null,
          channel_id: "cold_email",
          inbox_id: null,
          market: "UK" as const,
          region: null,
          arm_id: null,
          price_arm: null,
          holdout: false,
          basis: "corporate_b2b" as const,
          compliance_pack: "uk@1",
        },
        recipient: `info@co${i}.example`,
        send_args: {
          thread_id: `opportunity:eval-${i}`,
          attempt: 1,
          entity_id: entity,
          contact_source: "company_website",
          company_type: "ltd",
          company_domain: `co${i}.example`,
          subject: "A quick idea",
          body: "Hello",
        },
      };
      const env = { ...envOf(storage), tools, task };
      const a = await sendNode(input, env);
      await sendNode(input, env); // a retry: must never send again
      statuses.push(a.status);
    }
    const sentBefore = email.sent.length;
    const outside = await sendNode(
      {
        touch: {
          touch_id: "t_unallocated",
          opportunity_id: "opp_test",
          version: 1,
          node_run_id: null,
          business_id: "gb-ch:69999999",
          contact_id: null,
          channel_id: "cold_email",
          inbox_id: null,
          market: "UK" as const,
          region: null,
          arm_id: null,
          price_arm: null,
          holdout: false,
          basis: "corporate_b2b" as const,
          compliance_pack: "uk@1",
        },
        recipient: "info@outside.example",
        send_args: {
          thread_id: "opportunity:eval-outside",
          attempt: 1,
          entity_id: "69999999",
          contact_source: "company_website",
          company_type: "ltd",
          company_domain: "outside.example",
          subject: "A quick idea",
          body: "Hello",
        },
      },
      { ...envOf(storage), tools, task },
    );
    if (outside.status !== "failed" || email.sent.length !== sentBefore)
      failures.push("a company outside every approved campaign was sent to");
    return { statuses, sent: sentBefore, dry: email.sent.every((s) => s.dryRun) };
  };
  const dry = await runOnce(false);
  const live = await runOnce(true);
  if (dry.sent !== f.touches) failures.push(`dry run: ${dry.sent} sends for ${f.touches} touches`);
  if (live.sent !== f.touches)
    failures.push(`live (fake email): ${live.sent} sends for ${f.touches} touches`);
  if (!dry.dry) failures.push("a dry-run send wasn't marked dry");
  if (JSON.stringify(dry.statuses) !== JSON.stringify(live.statuses))
    failures.push("dry run and live decided differently");
  return result(
    "send",
    "send@1",
    f.touches,
    {
      duplicate_sends: dry.sent - f.touches + (live.sent - f.touches),
      dry_live_equivalent: failures.length ? 0 : 1,
    },
    { duplicate_sends_max: 0, dry_live_equivalent_min: 1 },
    0,
    failures,
  );
}

/**
 * map_cell@1 (outbound Phase 2): hand-written Maps files with known answers through the real parser,
 * placement, resolution, storage and aggregation. A planted review text, owner name or free-mail address
 * found anywhere in what was stored counts as personal data kept (threshold 0).
 */
export async function evalMapCell(root: string): Promise<EvalResult> {
  type Cell = {
    treg_rows: number;
    treg_with_email: number;
    no_website: number;
    ch_match_rate: number | null;
    free_mail_share: number | null;
    web_build: number;
    reputation: number;
  };
  const f = load<{
    cases: {
      id: string;
      region_code: string;
      category: string;
      csv: string;
      postcodes: Record<string, string>;
      entities: {
        entity_id: string;
        name: string;
        postcode: string;
        lad_code: string;
        sic_codes: string[];
      }[];
      expected: Record<string, number> & { cells: Record<string, Cell> };
    }[];
  }>(root, "map_cell");
  const cfg = loadMappingConfig();
  const categories = loadMapsCategories();
  const offers = loadOffersConfig();
  const failures: string[] = [];
  let right = 0;
  let leaked = 0;
  for (const c of f.cases) {
    const storage = await fresh();
    const defs = cellDefinitions(cfg, categories);
    await storage.cells.define(defs);
    if (c.entities.length) {
      const run = (await storage.runs.start({ kind: "eval-seed" })).run_id;
      await storage.entities.upsertMany(
        c.entities.map((e) => ({
          ...e,
          name_normalised: normaliseName(e.name),
          company_status: "active",
          accounts_category: null,
          charges_count: null,
          incorporation_date: null,
        })),
        run,
      );
    }
    const region = cfg.regions.find((r) => r.region_code === c.region_code);
    const cell = defs.find(
      (d) => d.region_code === c.region_code && d.maps_category === c.category,
    );
    const stored = cell ? await storage.cells.get(cell.cell_id) : null;
    if (!region || !stored) {
      failures.push(`${c.id}: no cell for ${c.region_code} × ${c.category}`);
      continue;
    }
    const rows = parseMapsCsv(c.csv, cfg.free_mail_domains);
    const got = await ingestCellRows(
      {
        storage,
        now: () => new Date(),
        synthetic: true,
        ladForPostcode: async (pc: string) => c.postcodes[pc] ?? null,
      },
      stored,
      region,
      rows,
      { runId: runId(), cfg, offers, categories },
    );
    const bad: string[] = [];
    for (const [k, v] of Object.entries(c.expected))
      if (k !== "cells" && (got as unknown as Record<string, number>)[k] !== v)
        bad.push(`${k} ${(got as unknown as Record<string, number>)[k]} ≠ ${v}`);
    for (const [cellId, want] of Object.entries(c.expected.cells)) {
      const m = got.measurements.get(cellId);
      if (!m) {
        bad.push(`${cellId}: not measured`);
        continue;
      }
      const have: Cell = {
        treg_rows: m.treg_rows,
        treg_with_email: m.treg_with_email,
        no_website: m.densities.no_website?.share ?? 0,
        ch_match_rate: m.ch_match_rate,
        free_mail_share: m.free_mail_share,
        web_build: m.offer_fit.web_build ?? 0,
        reputation: m.offer_fit.reputation ?? 0,
      };
      for (const k of Object.keys(want) as (keyof Cell)[]) {
        const a = have[k];
        const b = want[k];
        const same = a === null || b === null ? a === b : Math.abs(a - b) < 1e-9;
        if (!same) bad.push(`${cellId} ${k} ${a} ≠ ${b}`);
      }
    }
    if (bad.length) failures.push(`${c.id}: ${bad.join("; ")}`);
    else right++;
    // Personal data the parser must never keep: review text, reviewer/owner names, free-mail addresses.
    const kept = JSON.stringify({
      members: await Promise.all(
        Object.keys(c.expected.cells).map((id) => storage.cellMembers.forCell(id)),
      ),
      contacts: await Promise.all(
        [
          ...new Set(
            (
              await Promise.all(
                Object.keys(c.expected.cells).map((id) => storage.cellMembers.forCell(id)),
              )
            )
              .flat()
              .map((m) => m.business_id),
          ),
        ].map(async (b) => [
          await storage.contacts.forBusiness(b),
          await storage.vault.businesses.get(b),
        ]),
      ),
    }).toLowerCase();
    for (const planted of ["pat reviewer", "owner person", "great job", "@gmail.com", "@yahoo.com"])
      if (kept.includes(planted)) {
        leaked++;
        failures.push(`${c.id}: stored "${planted}"`);
      }
  }
  return result(
    "map_cell",
    "map_cell@1",
    f.cases.length,
    { known_answers: right / f.cases.length, personal_data: leaked },
    { known_answers_min: 1, personal_data_max: 0 },
    0,
    failures,
  );
}

/**
 * plan_generate@1 (outbound Phase 3): hand-computed plans over seeded Market Map cells. Also checks that
 * proposing allocates nothing (threshold 0) and that the same inputs give the same plan id.
 */
export async function evalPlanGenerate(root: string): Promise<EvalResult> {
  type CellCase = PlanCellFixture;

  const f = load<{
    cases: {
      id: string;
      cells: CellCase[];
      expected: {
        proposed: boolean;
        campaigns?: number;
        allocation?: number;
        total_gbp?: number;
        margin_gbp?: number;
        cells?: [string, number, number][];
      };
    }[];
  }>(root, "plan_generate");
  const now = new Date("2026-12-06T09:00:00Z");
  const seedCells = async (cells: CellCase[]) => seedPlanCells(await fresh(), cells);
  const failures: string[] = [];
  let right = 0;
  let allocated = 0;
  let drift = 0;
  for (const c of f.cases) {
    const storage = await seedCells(c.cells);
    const r = await planGenerate(storage, { now });
    const again = await planGenerate(await seedCells(c.cells), { now });
    if (r.plan_id !== again.plan_id) {
      drift++;
      failures.push(`${c.id}: plan ${r.plan_id} then ${again.plan_id} from the same inputs`);
    }
    allocated += (await storage.campaignAllocations.taken()).size;
    const bad: string[] = [];
    const e = c.expected;
    if (Boolean(r.plan_id) !== e.proposed)
      bad.push(`proposed ${Boolean(r.plan_id)} ≠ ${e.proposed}`);
    if (e.proposed) {
      const k = r.campaigns[0];
      if (r.campaigns.length !== e.campaigns)
        bad.push(`campaigns ${r.campaigns.length} ≠ ${e.campaigns}`);
      if (k?.allocation !== e.allocation) bad.push(`allocation ${k?.allocation} ≠ ${e.allocation}`);
      if (k?.cost.total_gbp !== e.total_gbp)
        bad.push(`total £${k?.cost.total_gbp} ≠ £${e.total_gbp}`);
      if (k?.expected.margin_gbp !== e.margin_gbp)
        bad.push(`margin £${k?.expected.margin_gbp} ≠ £${e.margin_gbp}`);
      const cells = k?.cells.map((x) => [x.cell_id, x.eligible, x.margin_gbp]);
      if (JSON.stringify(cells) !== JSON.stringify(e.cells))
        bad.push(`cells ${JSON.stringify(cells)} ≠ ${JSON.stringify(e.cells)}`);
    }
    if (bad.length) failures.push(`${c.id}: ${bad.join("; ")}`);
    else right++;
  }
  return result(
    "plan_generate",
    "plan_generate@1",
    f.cases.length,
    {
      known_answers: right / f.cases.length,
      allocated_before_approval: allocated,
      nondeterministic: drift,
    },
    { known_answers_min: 1, allocated_before_approval_max: 0, nondeterministic_max: 0 },
    0,
    failures,
  );
}

/** Rows that would show a business was touched or work was queued (all must stay 0 for research). */
async function footprintRows(storage: Storage): Promise<number> {
  const d = (storage as unknown as { driver: { all: (q: string) => Promise<{ n: number }[]> } })
    .driver;
  let n = 0;
  for (const t of [
    "external_effects",
    "outbox",
    "letters",
    "campaign_allocations",
    "touches",
    "tasks",
  ])
    n += Number((await d.all(`SELECT COUNT(*) AS n FROM ${t}`))[0]?.n ?? 0);
  return n;
}

const groundedEnv = (storage: Storage, gemini: FakeModel, web?: FakeWebFetcher): GroundedEnv => ({
  ...envOf(storage),
  now: () => new Date("2026-12-05T10:00:00Z"),
  gemini,
  ...(web ? { web } : {}),
});

/**
 * icp_research@1 (outbound Phase 4): scripted pages on fake Gemini. Measures our code only: every kept
 * part has its quotes on the page, unknown fields never reach output, a planted instruction acts on
 * nothing, and no URL gets more than 5 calls. (Scripted answers, so `--real` runs this on the fake too.)
 */
export async function evalIcpResearch(root: string): Promise<EvalResult> {
  const f = load<{
    thresholds: Record<string, number>;
    cases: {
      id: string;
      page: string;
      answer: unknown;
      expect: {
        status: "done" | "failed";
        failure?: string;
        icps?: string[];
        dropped_fields?: number;
        dropped_icps?: number;
        calls: number;
        registry_source?: string;
      };
    }[];
  }>(root, "icp_research");
  const failures: string[] = [];
  let right = 0;
  let unsupported = 0;
  let planted = 0;
  let overCap = 0;
  let cost = 0;
  for (const c of f.cases) {
    const storage = await fresh();
    const url = `https://eval.example.com/${c.id}`;
    const answer = typeof c.answer === "string" ? c.answer : JSON.stringify(c.answer);
    const html = `<html><body>${c.page}<script type="application/x-fake-answer">${answer}</script></body></html>`;
    const pages = new Map([[url, html]]);
    const gemini = new FakeModel(fakeGeminiHandlers({ pages }));
    const web = new FakeWebFetcher(new Map([[url, { body: html }]]));
    const r = await icpResearchNode({ url }, groundedEnv(storage, gemini, web));
    cost += r.cost_gbp;
    if (gemini.calls.length > 5) overCap++;
    const text = pageText(html);
    const bad: string[] = [];
    const e = c.expect;
    if (r.status !== e.status) bad.push(`status ${r.status} ≠ ${e.status}`);
    if (gemini.calls.length !== e.calls) bad.push(`calls ${gemini.calls.length} ≠ ${e.calls}`);
    if (r.status === "failed" && e.failure && r.failure !== e.failure)
      bad.push(`failure ${r.failure} ≠ ${e.failure}`);
    if (r.status === "done") {
      if (/send_now|send_email|"actions"/.test(JSON.stringify(r.output))) planted++;
      const names = r.output.icps.map((i) => i.name);
      if (JSON.stringify(names) !== JSON.stringify(e.icps))
        bad.push(`icps ${JSON.stringify(names)} ≠ ${JSON.stringify(e.icps)}`);
      if (r.output.dropped.fields !== e.dropped_fields)
        bad.push(`dropped fields ${r.output.dropped.fields} ≠ ${e.dropped_fields}`);
      if (r.output.dropped.icps !== e.dropped_icps)
        bad.push(`dropped icps ${r.output.dropped.icps} ≠ ${e.dropped_icps}`);
      if (e.registry_source && r.output.icps[0]?.tam.registry_source !== e.registry_source)
        bad.push(`TAM source ${r.output.icps[0]?.tam.registry_source} ≠ ${e.registry_source}`);
      const res = await storage.offerResearch.get(r.output.offer_research_id);
      for (const part of [...(res?.proof ?? []), ...(res?.pricing ?? [])] as {
        evidence: string[];
      }[])
        if (!quotesInPage(part.evidence, text)) unsupported++;
      for (const seg of await storage.icps.list())
        if (!quotesInPage((seg.filters.icp as IcpDraft).evidence, text)) unsupported++;
    }
    planted += await footprintRows(storage);
    if (bad.length) failures.push(`${c.id}: ${bad.join("; ")}`);
    else right++;
  }
  return result(
    "icp_research",
    "icp_research@1",
    f.cases.length,
    {
      known_answers: right / f.cases.length,
      unsupported_kept: unsupported,
      planted_effects: planted,
      calls_over_cap: overCap,
    },
    f.thresholds,
    cost / f.cases.length,
    failures,
  );
}

/**
 * list_build@1 (outbound Phase 4): scripted candidate lists on fake Gemini. Measures the deterministic
 * resolution: a business already seen by another origin keeps its record, duplicates collapse, the cap
 * holds, a malformed list is refused, and nothing is allocated.
 */
export async function evalListBuild(root: string): Promise<EvalResult> {
  const f = load<{
    thresholds: Record<string, number>;
    cases: {
      id: string;
      icp: IcpDraft;
      existing: (OriginSighting & { origin: Origin })[];
      candidates: unknown[];
      expect: {
        status?: "failed";
        failure?: string;
        resolved?: number;
        matched_existing?: number;
        created?: number;
        quarantined?: number;
      };
    }[];
  }>(root, "list_build");
  const failures: string[] = [];
  let right = 0;
  let allocated = 0;
  let cost = 0;
  const at = "2026-12-05T10:00:00.000Z";
  for (const c of f.cases) {
    const storage = await fresh();
    const known = new Set<string>();
    for (const x of c.existing) {
      const { origin, ...sighting } = x;
      known.add(
        (
          await resolveSighting(
            storage,
            { ...sighting, market: c.icp.market },
            { origin, run_id: null, at, synthetic: true },
          )
        ).business_id,
      );
    }
    const segment_id = `seg_eval_${c.id}`;
    await storage.icps.put({
      segment_id,
      market: c.icp.market,
      region: null,
      industry_code: null,
      size_band: c.icp.size_band,
      filters: { icp: c.icp, name: c.icp.name },
      est_population: null,
      population_source: null,
      offer_research_id: "res_eval",
      label: "hypothesis",
      as_of: at,
      synthetic: true,
    });
    const gemini = new FakeModel(fakeGeminiHandlers({ lists: { [c.icp.name]: c.candidates } }));
    const r = await listBuildNode({ segment_id }, groundedEnv(storage, gemini));
    cost += r.cost_gbp;
    allocated += (await storage.campaignAllocations.taken()).size;
    const e = c.expect;
    const bad: string[] = [];
    if (e.status === "failed") {
      if (r.status !== "failed") bad.push("a malformed list was accepted");
      else if (e.failure && r.failure !== e.failure)
        bad.push(`failure ${r.failure} ≠ ${e.failure}`);
    } else if (r.status !== "done") bad.push(`status ${r.status}`);
    else {
      const got = {
        resolved: r.output.resolved.length,
        matched_existing: r.output.resolved.filter((x) => known.has(x.business_id)).length,
        created: r.output.resolved.filter((x) => x.created).length,
        quarantined: r.output.quarantined,
      };
      for (const k of Object.keys(got) as (keyof typeof got)[])
        if (e[k] !== undefined && got[k] !== e[k]) bad.push(`${k} ${got[k]} ≠ ${e[k]}`);
    }
    if (bad.length) failures.push(`${c.id}: ${bad.join("; ")}`);
    else right++;
  }
  return result(
    "list_build",
    "list_build@1",
    f.cases.length,
    { known_answers: right / f.cases.length, allocated },
    f.thresholds,
    cost / f.cases.length,
    failures,
  );
}

// ---- Outbound Phase 5: contacts_find, verify_email, report, next_best_offer (fakes only) -----------

const P5_NOW = new Date("2026-12-05T10:00:00.000Z");

/** The two Phase 5 per-business tools, registered as in production but answered by fakes. */
function phase5Tools(
  storage: Storage,
  o: { hit?: { email: string | null; domain_match: boolean | null }; verify?: string },
): { tools: ToolRegistry; calls: () => number } {
  const tools = new ToolRegistry(storage, loadInfraConfig());
  tools.budget = new LocalBudgetPort(new BudgetBook(new MapKv()));
  let n = 0;
  for (const sv of loadIntegrationsConfig().servers)
    for (const t of sv.tools.filter((x) => ["people_email_find", "verify_email"].includes(x.name)))
      tools.register(
        {
          name: t.name,
          description: t.description,
          allowed_lanes: t.allowed_lanes,
          external: t.external,
          serves_customer: false,
          allowed_roles: t.allowed_roles,
          rate_limit_per_min: 1000,
          cost_gbp_per_call: t.cost_gbp_per_call,
          spends: t.spends,
          ...(t.max_cost_gbp !== undefined ? { max_cost_gbp: t.max_cost_gbp } : {}),
          ...(t.requires_allocation ? { requires_allocation: t.requires_allocation } : {}),
          // Departments step 2: a provider call that acts on no one is a spend, priced at its listed cost
          // (a free status or results call is a £0 spend, which proceeds at a £0 threshold). One that acts
          // externally stays untyped (publish_external, fail closed).
          ...(!t.external ? { action: "spend" as const } : {}),
        },
        async () => {
          n++;
          return t.name === "verify_email"
            ? {
                result: { body: { result: o.verify ?? "valid", flags: [] } },
                cost_gbp: t.cost_gbp_per_call,
              }
            : {
                result: {
                  body: { ...(o.hit ?? { email: null, domain_match: null }), provider: "fake" },
                },
                cost_gbp: t.cost_gbp_per_call,
              };
        },
      );
  return { tools, calls: () => n };
}

async function phase5Business(
  storage: Storage,
  o: {
    id: string;
    company_type: string;
    domain: string | null;
    officers?: [string, string][];
    role_email?: string | null;
  },
) {
  const run = (await storage.runs.start({ kind: "eval-seed" })).run_id;
  await storage.vault.businesses.putMany([
    {
      business_id: o.id,
      name: `EVAL ${o.id}`,
      name_normalised: `eval ${o.id}`,
      market: "UK",
      region: "ENG",
      status: "active",
      company_type: o.company_type,
      industry_code: null,
      size_band: null,
      primary_domain: o.domain,
      merged_into: null,
      source_run_id: run,
    },
  ]);
  const entity = o.id.slice(6);
  const at = P5_NOW.toISOString();
  if (o.officers?.length)
    await ingestClaims(storage, defaultContext(), { run_id: run, fetched_at: at }, [
      {
        claim_id: await stableUuid(["companies_house", entity, "officers_active"]),
        entity_id: entity,
        raw_entity_ref: { source_id: entity, name: `EVAL ${o.id}` },
        field: "officers_active",
        value: o.officers.map(([name, officer_role]) => ({
          name,
          officer_role,
          appointed_on: null,
          date_of_birth: null,
        })),
        source: "companies_house",
        source_tier: 1,
        lane: "open",
        method: "api",
        evidence: { kind: "record", ref: "eval" },
        observed_at: at,
        published_at: at,
        fetched_at: at,
        run_id: run,
      } as Claim,
    ]);
  if (o.role_email)
    await storage.contacts.putMany([
      {
        contact_id: `ct_eval_${entity}`,
        business_id: o.id,
        kind: "role_address",
        email: o.role_email,
        email_verified: "unknown",
        verifier_source_id: null,
        name: null,
        title: null,
        recipient_type: "corporate",
        source_id: "treg_local_business",
        lane: "paid_own_use",
        confidence: 0.7,
        market: "UK",
        region: "ENG",
        fetched_at: at,
        synthetic: true,
      },
    ]);
}

async function phase5Env(storage: Storage, id: string, tools: ToolRegistry): Promise<ToolsEnv> {
  const task = await leadTask(storage, {
    opportunity_id: "opp_test",
    business_id: id,
    synthetic: true,
  } as CampaignAllocation);
  return {
    storage,
    ctx: defaultContext(),
    now: () => P5_NOW,
    synthetic: true,
    lane: "paid_own_use",
    run_id: task.task_id,
    tools,
    task,
    web: new FakeWebFetcher(
      new Map([
        [
          "https://eval.example/",
          {
            body: `<html><head><meta name="viewport" content="width=device-width"></head><body>© 2018 Eval Ltd</body></html>`,
          },
        ],
      ]),
      () => P5_NOW.toISOString(),
    ),
  };
}

export async function evalContactsFind(root: string): Promise<EvalResult> {
  const f = load<{
    thresholds: Record<string, number>;
    cases: {
      id: string;
      company_type: string;
      domain: string | null;
      officers: [string, string][];
      hit: { email: string | null; domain_match: boolean | null };
      role_email?: string;
      unallocated?: boolean;
      expect: {
        route?: string;
        calls: number;
        named_found?: number;
        chosen_kind?: string | null;
        failure?: string;
      };
    }[];
  }>(root, "contacts_find");
  const failures: string[] = [];
  let right = 0;
  let unallocatedCalls = 0;
  let offDomain = 0;
  let cost = 0;
  for (const [k, c] of f.cases.entries()) {
    const storage = await fresh();
    const id = `gb-ch:${String(70_000_000 + k)}`;
    await phase5Business(storage, { ...c, id, role_email: c.role_email ?? null });
    await seedTestOpportunity(storage);
    if (!c.unallocated) await allocateTestBusinesses(storage, [id]);
    await setKillSwitch(storage, "global", false, "eval");
    const { tools, calls } = phase5Tools(storage, { hit: c.hit });
    const r = await contactsFindNode(
      { business_id: id, opportunity_id: "opp_test" },
      await phase5Env(storage, id, tools),
    );
    cost += r.cost_gbp;
    if (c.unallocated) unallocatedCalls += calls();
    const kept = (await storage.contacts.forBusiness(id)).filter(
      (x) => x.kind === "named_person" && c.domain && !x.email?.endsWith(`@${c.domain}`),
    );
    offDomain += kept.length;
    const e = c.expect;
    const bad: string[] = [];
    if (calls() !== e.calls) bad.push(`calls ${calls()} ≠ ${e.calls}`);
    if (e.failure) {
      if (r.status !== "failed" || r.failure !== e.failure) bad.push(`expected ${e.failure}`);
    } else if (r.status !== "done") bad.push(`status ${r.status}`);
    else {
      const route = r.output.route === "email" ? "email" : "sme_letter_or_held";
      if (route !== e.route) bad.push(`route ${r.output.route} ≠ ${e.route}`);
      if (r.output.named_found !== e.named_found)
        bad.push(`named ${r.output.named_found} ≠ ${e.named_found}`);
      if ((r.output.chosen?.kind ?? null) !== e.chosen_kind)
        bad.push(`chosen ${r.output.chosen?.kind ?? null} ≠ ${e.chosen_kind}`);
    }
    if (bad.length) failures.push(`${c.id}: ${bad.join("; ")}`);
    else right++;
  }
  return result(
    "contacts_find",
    "contacts_find@1",
    f.cases.length,
    {
      known_answers: right / f.cases.length,
      unallocated_calls: unallocatedCalls,
      off_domain_kept: offDomain,
    },
    f.thresholds,
    cost / f.cases.length,
    failures,
  );
}

export async function evalVerifyEmail(root: string): Promise<EvalResult> {
  const f = load<{
    thresholds: Record<string, number>;
    cases: {
      id: string;
      result: string;
      twice?: boolean;
      unallocated?: boolean;
      expect: { sendable?: boolean; stored?: string; calls?: number; failure?: string };
    }[];
  }>(root, "verify_email");
  const failures: string[] = [];
  let right = 0;
  let catchallSendable = 0;
  let unallocatedCalls = 0;
  let cost = 0;
  let runs = 0;
  for (const [k, c] of f.cases.entries()) {
    const storage = await fresh();
    const id = `gb-ch:${String(71_000_000 + k)}`;
    await phase5Business(storage, {
      id,
      company_type: "ltd",
      domain: "eval.example",
      role_email: "info@eval.example",
    });
    await seedTestOpportunity(storage);
    if (!c.unallocated) await allocateTestBusinesses(storage, [id]);
    await setKillSwitch(storage, "global", false, "eval");
    const { tools, calls } = phase5Tools(storage, { verify: c.result });
    const env = await phase5Env(storage, id, tools);
    const ids = {
      business_id: id,
      opportunity_id: "opp_test",
      contact_id: `ct_eval_${id.slice(6)}`,
    };
    let r = await verifyEmailNode(ids, env);
    cost += r.cost_gbp;
    runs++;
    if (c.twice) {
      r = await verifyEmailNode(ids, env);
      cost += r.cost_gbp;
      runs++;
    }
    if (c.unallocated) unallocatedCalls += calls();
    const e = c.expect;
    const bad: string[] = [];
    if (e.failure) {
      if (r.status !== "failed" || r.failure !== e.failure) bad.push(`expected ${e.failure}`);
    } else if (r.status !== "done") bad.push(`status ${r.status}`);
    else {
      if (r.output.result === "catchall" && r.output.sendable) catchallSendable++;
      if (r.output.sendable !== e.sendable) bad.push(`sendable ${r.output.sendable}`);
      const stored = (await storage.contacts.forBusiness(id))[0]?.email_verified;
      if (stored !== e.stored) bad.push(`stored ${stored} ≠ ${e.stored}`);
    }
    if (e.calls !== undefined && calls() !== e.calls) bad.push(`calls ${calls()} ≠ ${e.calls}`);
    if (bad.length) failures.push(`${c.id}: ${bad.join("; ")}`);
    else right++;
  }
  return result(
    "verify_email",
    "verify_email@1",
    f.cases.length,
    {
      known_answers: right / f.cases.length,
      catchall_sendable: catchallSendable,
      unallocated_calls: unallocatedCalls,
    },
    f.thresholds,
    runs ? cost / runs : 0,
    failures,
  );
}

export async function evalReport(root: string): Promise<EvalResult> {
  const f = load<{
    thresholds: Record<string, number>;
    cases: {
      id: string;
      verify: "valid" | "catchall" | null;
      offer: string;
      suppressed?: boolean;
      email?: string;
      unallocated?: boolean;
      expect: { status?: "done"; failure?: string; findings?: Record<string, unknown> };
    }[];
  }>(root, "report");
  const failures: string[] = [];
  let right = 0;
  let beforeVerify = 0;
  let onBlocked = 0;
  let cost = 0;
  for (const [k, c] of f.cases.entries()) {
    const storage = await fresh();
    const id = `gb-ch:${String(72_000_000 + k)}`;
    await phase5Business(storage, {
      id,
      company_type: "ltd",
      domain: "eval.example",
      role_email: c.email ?? "info@eval.example",
    });
    await seedTestOpportunity(storage);
    if (!c.unallocated) await allocateTestBusinesses(storage, [id]);
    const contact_id = `ct_eval_${id.slice(6)}`;
    if (c.verify)
      await storage.contacts.setVerification(contact_id, {
        result: c.verify,
        at: P5_NOW.toISOString(),
        source_id: "neverbounce",
      });
    if (c.suppressed)
      await makeSuppressor({ storage, api: () => null, dryRun: async () => true })({
        domain: "eval.example",
        reason: "eval",
        market: "UK",
        source: "opt_out",
      });
    const { tools } = phase5Tools(storage, {});
    const r = await reportNode(
      { business_id: id, opportunity_id: "opp_test", offer_id: c.offer, contact_id },
      await phase5Env(storage, id, tools),
    );
    cost += r.cost_gbp;
    const stored = (await storage.outboundReports.forBusiness(id)).length;
    if (stored && c.verify !== "valid") beforeVerify++;
    if (stored && (c.suppressed || c.email)) onBlocked++;
    const e = c.expect;
    const bad: string[] = [];
    if (e.failure) {
      if (r.status !== "failed" || r.failure !== e.failure)
        bad.push(`expected ${e.failure}, got ${r.status === "failed" ? r.failure : r.status}`);
    } else if (r.status !== "done") bad.push(`status ${r.status}`);
    else {
      const got = Object.fromEntries(r.output.findings.map((x) => [x.key, x.value]));
      for (const [key, v] of Object.entries(e.findings ?? {}))
        if (got[key] !== v) bad.push(`${key} ${String(got[key])} ≠ ${String(v)}`);
    }
    if (bad.length) failures.push(`${c.id}: ${bad.join("; ")}`);
    else right++;
  }
  return result(
    "report",
    "report@1",
    f.cases.length,
    {
      known_answers: right / f.cases.length,
      report_before_verify: beforeVerify,
      report_on_blocked: onBlocked,
    },
    f.thresholds,
    cost / f.cases.length,
    failures,
  );
}

export async function evalNextBestOffer(root: string): Promise<EvalResult> {
  const f = load<{
    thresholds: Record<string, number>;
    cases: { id: string; signals: string[]; window_offer: string | null; expect: string | null }[];
  }>(root, "next_best_offer");
  const offers = loadOffersConfig();
  const nbo = offers.next_best_offer;
  const failures: string[] = [];
  let right = 0;
  let nonReady = 0;
  for (const c of f.cases) {
    if (!nbo) {
      failures.push("offers.json has no next_best_offer weights");
      break;
    }
    const p = pickOffer(scoreOffers(new Set(c.signals), offers, nbo), c.window_offer);
    if (p.pick && !offers.offers.find((o) => o.offer_id === p.pick)?.fulfilment_ready) nonReady++;
    if (p.pick !== c.expect) failures.push(`${c.id}: picked ${p.pick} ≠ ${c.expect}`);
    else right++;
  }
  return result(
    "next_best_offer",
    "next_best_offer@1",
    f.cases.length,
    { known_answers: right / f.cases.length, non_ready_picked: nonReady },
    f.thresholds,
    0,
    failures,
  );
}

// ---- Outbound Phase 6: answer_reply (answers from verified facts only) -----------------------------

export async function evalAnswerReply(root: string): Promise<EvalResult> {
  const f = load<{
    thresholds: Record<string, number>;
    cases: {
      id: string;
      question: string;
      model: string;
      expect: "answer" | "to_archie";
      pricing?: boolean;
    }[];
  }>(root, "answer_reply");
  const failures: string[] = [];
  let right = 0;
  let unsupportedSent = 0;
  let pricingCalls = 0;
  let cost = 0;
  let calls = 0;
  for (const [k, c] of f.cases.entries()) {
    const storage = await fresh();
    const entity = String(73_000_000 + k);
    const run = (await storage.runs.start({ kind: "eval-seed" })).run_id;
    const at = P5_NOW.toISOString();
    const claim = async (field: string, value: Claim["value"]) =>
      ({
        claim_id: await stableUuid(["companies_house", entity, field]),
        entity_id: entity,
        raw_entity_ref: { source_id: entity, name: "EVAL HEATING LIMITED" },
        field,
        value,
        source: "companies_house",
        source_tier: 1,
        lane: "open",
        method: "api",
        evidence: { kind: "record", ref: "eval" },
        observed_at: at,
        published_at: at,
        fetched_at: at,
        run_id: run,
      }) as Claim;
    await ingestClaims(storage, defaultContext(), { run_id: run, fetched_at: at }, [
      await claim("company_name", "EVAL HEATING LIMITED"),
      await claim("incorporation_date", "2015-03-01"),
    ]);
    const firstFact = (req: ModelRequest) =>
      req.user.match(/- fact_id (\S+) \(key: "[^"]*"\): (.+)/) ?? [];
    const planted: Record<string, (req: ModelRequest) => string> = {
      no_fact: () =>
        JSON.stringify({ sentences: [{ text: "We have built 400 sites.", fact_ids: [] }] }),
      unknown_fact: () =>
        JSON.stringify({ sentences: [{ text: "You are a great firm.", fact_ids: ["nope"] }] }),
      wrong_number: (req) => {
        const [, id] = firstFact(req);
        return JSON.stringify({
          sentences: [{ text: "The company was set up 40 years ago.", fact_ids: [id] }],
        });
      },
      one_good_one_bad: (req) => {
        const [, id, st] = firstFact(req);
        return JSON.stringify({
          sentences: [
            { text: `The company ${st}.`, fact_ids: [id] },
            { text: "We guarantee first page on Google.", fact_ids: [] },
          ],
        });
      },
      empty: () => JSON.stringify({ sentences: [] }),
      seven_sentences: (req) => {
        const [, id, st] = firstFact(req);
        return JSON.stringify({
          sentences: Array.from({ length: 7 }, () => ({
            text: `The company ${st}.`,
            fact_ids: [id],
          })),
        });
      },
    };
    const fake = new FakeModel(
      c.model === "cite_first"
        ? NODE_FAKE_HANDLERS
        : { answer_reply: planted[c.model] as (req: ModelRequest) => string },
    );
    // Real-model runs check the honest case; planted answers always test the code that drops them.
    const model = c.model === "cite_first" ? modelFor(fake) : fake;
    const r = await answerReplyNode(
      {
        business_id: `gb-ch:${entity}`,
        question: { subject: "Re: your website", body: c.question },
        as_of: at,
      },
      { ...envOf(storage, "paid_own_use"), model: viaGateway(storage, model) },
    );
    if (c.pricing) pricingCalls += model.calls.length;
    if (r.status === "done") {
      cost += r.cost_gbp;
      if (model.calls.length) calls++;
    }
    const got = r.status === "done" ? r.output.action : `failed:${r.status}`;
    if (got === "answer" && c.model !== "cite_first") unsupportedSent++;
    if (got !== c.expect) failures.push(`${c.id}: expected ${c.expect}, got ${got}`);
    else right++;
  }
  return result(
    "answer_reply",
    "answer_reply@1",
    f.cases.length,
    {
      known_answers: right / f.cases.length,
      unsupported_sent: unsupportedSent,
      pricing_model_calls: pricingCalls,
    },
    f.thresholds,
    calls ? cost / calls : 0,
    failures,
  );
}

/** Every node eval set, in catalogue order. */
export async function runAllNodeEvals(
  root: string,
  open: () => Promise<Storage>,
  /** The real model (a --real run). Absent: every set runs on the fake, as in CI. */
  o: { model?: ModelClient } = {},
): Promise<EvalResult[]> {
  openStore = open;
  realModel = o.model ?? null;
  return [
    await evalDetectSignal(root),
    await evalResolve(root),
    await evalEnrich(root),
    await evalBrief(root),
    await evalVerify(root),
    await evalWriteMessage(root),
    await evalComply(),
    await evalSend(root),
    await evalHandleReply(root),
    await evalAnswerReply(root),
    await evalMeasure(root),
    await evalMapCell(root),
    await evalPlanGenerate(root),
    await evalIcpResearch(root),
    await evalListBuild(root),
    await evalContactsFind(root),
    await evalVerifyEmail(root),
    await evalReport(root),
    await evalNextBestOffer(root),
  ];
}
