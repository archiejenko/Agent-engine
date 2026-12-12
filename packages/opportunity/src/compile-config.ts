import type { GraphPolicy, InfraConfig } from "@ae/config";
import {
  type CompiledGraph,
  type GraphNode,
  type GraphSpec,
  type MarketPacksConfig,
  OpportunityConfig,
  type SpecStateField,
} from "@ae/contracts";
import { canonicalJson, compile, type NodeLibrary, sha256Hex } from "@ae/graph";
import { ExprError, names, parseExpr } from "./expr.ts";
import { isKnownMetric } from "./metrics.ts";
import { SALES_UNLINKED, type SalesLink } from "./sales-link.ts";

/**
 * The opportunity compiler (v4 Phase 4, PLAN.md §4). Config → GraphSpec, built from its route's and
 * channel's template graph, then checked by the ONE graph compiler (lanes, outreach checks, checker before
 * outbound, autonomy, guardrail state...). Pure and deterministic: no model, no I/O, same config → same
 * hash and same graph.
 *
 * It refuses a config:
 * - that fails the schema;
 * - whose stage caps add up to more than the budget, or whose daily max is over the global daily cap;
 * - whose exit, kill or success rules don't parse, or name a metric we don't compute;
 * - whose route × channel has no template, or whose market pack doesn't exist for its market;
 * - that asks for a tool the library doesn't have;
 * - for LIVE work, that isn't signed (an `owner_approvals` row for this exact config hash).
 * Prices that are null or assumed don't refuse the config: they block `distribute` (and later stages)
 * only, so the smoke test can run before Archie sets them.
 */
export const STAGES = ["smoke_test", "build_minimum", "distribute", "serve"] as const;
export type StageName = (typeof STAGES)[number];

export interface ConfigError {
  rule:
    | "schema"
    | "caps"
    | "daily_cap"
    | "rules"
    | "template"
    | "market_pack"
    | "tools"
    | "unsigned"
    | "prices"
    | "sales_unlinked"
    | `graph:${string}`;
  path: string;
  message: string;
}

export interface Signature {
  approval_id: string;
  config_hash: string;
}

export interface CompileOpportunityOptions {
  library: NodeLibrary;
  policy: GraphPolicy;
  infra: InfraConfig;
  packs: MarketPacksConfig;
  /** "dry_run" compiles anything valid; "live" also needs a signature for this exact config. */
  purpose: "dry_run" | "live";
  signature?: Signature | null;
  /** The stage the graph is compiled for (prices and linked sales are needed from `distribute` on). */
  stage?: StageName;
  /**
   * The answer of `salesLinkage(storage, …)` for this opportunity. Missing means not linked: no
   * opportunity enters `distribute` until its sales are linked (Archie's hard precondition).
   */
  sales?: SalesLink;
}

export interface OpportunityCompileResult {
  ok: boolean;
  config: OpportunityConfig | null;
  config_hash: string | null;
  /** Stages this config can't enter yet, with why (e.g. prices not set). */
  blocked_stages: Partial<Record<StageName, string>>;
  spec: GraphSpec | null;
  compiled: CompiledGraph | null;
  errors: ConfigError[];
}

/** The hash a signature is for: canonical JSON of the parsed config (key order and spacing never matter). */
export async function configHash(c: OpportunityConfig): Promise<string> {
  return sha256Hex(canonicalJson(c));
}

/** Every rule in a config, with where it lives. */
export function configRules(c: OpportunityConfig): { path: string; src: string }[] {
  const out: { path: string; src: string }[] = [];
  for (const s of STAGES) {
    const e = c.stages[s].exit;
    if (e?.pass) out.push({ path: `stages.${s}.exit.pass`, src: e.pass });
    if (e?.fail) out.push({ path: `stages.${s}.exit.fail`, src: e.fail });
  }
  c.kill_rules.forEach((src, i) => {
    out.push({ path: `kill_rules.${i}`, src });
  });
  out.push({ path: "success.scale_when", src: c.success.scale_when });
  return out;
}

export async function compileOpportunity(
  raw: unknown,
  o: CompileOpportunityOptions,
): Promise<OpportunityCompileResult> {
  const errors: ConfigError[] = [];
  const fail = (): OpportunityCompileResult => ({
    ok: false,
    config: null,
    config_hash: null,
    blocked_stages: {},
    spec: null,
    compiled: null,
    errors,
  });
  const parsed = OpportunityConfig.safeParse(raw);
  if (!parsed.success) {
    for (const i of parsed.error.issues)
      errors.push({ rule: "schema", path: i.path.join("."), message: i.message });
    return fail();
  }
  const c = parsed.data;
  const hash = await configHash(c);

  // Money: the stages can't promise more than the budget, and no day can spend more than the global cap.
  const capSum = STAGES.reduce((s, k) => s + c.stages[k].cap_gbp, 0);
  if (capSum > c.budget.total_gbp + 1e-9)
    errors.push({
      rule: "caps",
      path: "stages",
      message: `stage caps add up to £${capSum.toFixed(2)}, over the budget £${c.budget.total_gbp.toFixed(2)}`,
    });
  for (const k of STAGES)
    if (c.stages[k].cap_gbp > c.budget.total_gbp + 1e-9)
      errors.push({
        rule: "caps",
        path: `stages.${k}.cap_gbp`,
        message: `£${c.stages[k].cap_gbp} is over the budget £${c.budget.total_gbp}`,
      });
  const globalDaily = o.infra.caps.global_per_day_gbp;
  if (c.budget.daily_max_gbp > globalDaily + 1e-9)
    errors.push({
      rule: "daily_cap",
      path: "budget.daily_max_gbp",
      message: `£${c.budget.daily_max_gbp} a day is over the global daily cap £${globalDaily}`,
    });

  // Rules: parsed (never evaluated as code) and every name is a metric we compute.
  for (const r of configRules(c)) {
    try {
      for (const n of names(parseExpr(r.src)))
        if (!isKnownMetric(n))
          errors.push({ rule: "rules", path: r.path, message: `unknown metric ${n}` });
    } catch (e) {
      if (!(e instanceof ExprError)) throw e;
      errors.push({ rule: "rules", path: r.path, message: e.message });
    }
  }

  // The market pack must exist, for the segment's market.
  const [packId, packVersion] = c.channel.market_pack.split("@");
  const pack = o.packs.packs.find((p) => p.pack_id === packId && p.version === Number(packVersion));
  if (!pack)
    errors.push({
      rule: "market_pack",
      path: "channel.market_pack",
      message: `no market pack ${c.channel.market_pack}`,
    });
  else if (pack.market !== c.segment.market)
    errors.push({
      rule: "market_pack",
      path: "channel.market_pack",
      message: `${c.channel.market_pack} is for ${pack.market}, not ${c.segment.market}`,
    });

  for (const t of c.extra_tools)
    if (!o.library.tools.some((x) => x.ref === t))
      errors.push({ rule: "tools", path: "extra_tools", message: `no registered tool ${t}` });

  // Prices: null or assumed blocks distribute and everything after it (rule 23: assumed stays assumed).
  const blocked: Partial<Record<StageName, string>> = {};
  const unset = c.arms.price.filter((p) => p.monthly_gbp === null || p.assumed).map((p) => p.arm);
  const setupUnset = c.route.offer.setup_gbp === null;
  if (unset.length || setupUnset) {
    const why = [
      ...(unset.length ? [`price arms ${unset.join(", ")} not set by Archie`] : []),
      ...(setupUnset ? ["setup fee not set by Archie"] : []),
    ].join("; ");
    for (const s of ["distribute", "serve"] as const) blocked[s] = why;
  }
  const stage = o.stage ?? "smoke_test";
  if (blocked[stage])
    errors.push({ rule: "prices", path: "arms.price", message: `${stage}: ${blocked[stage]}` });
  // Sales linked: a hard precondition for distribute and every stage after it.
  const sales = o.sales ?? { linked: false, why: SALES_UNLINKED };
  if (!sales.linked) {
    for (const s of ["distribute", "serve"] as const)
      blocked[s] = blocked[s] ? `${blocked[s]}; ${sales.why}` : sales.why;
    if (stage === "distribute" || stage === "serve")
      errors.push({ rule: "sales_unlinked", path: "stage", message: `${stage}: ${sales.why}` });
  }

  if (o.purpose === "live") {
    if (!o.signature)
      errors.push({
        rule: "unsigned",
        path: "",
        message: "live work needs Archie's signature on this config (one decision card)",
      });
    else if (o.signature.config_hash !== hash)
      errors.push({
        rule: "unsigned",
        path: "",
        message: "the signature is for a different version of this config",
      });
  }

  const template = TEMPLATES[`${c.route.route_id}×${c.channel.channel_id}`];
  if (!template) {
    errors.push({
      rule: "template",
      path: "route",
      message: `no template graph for ${c.route.route_id} × ${c.channel.channel_id}`,
    });
    return { ...fail(), config: c, config_hash: hash, blocked_stages: blocked };
  }
  const spec = template(c, hash, o.library);
  const r = await compile(spec, o.library, o.policy, {
    taskLane: c.lane,
    // One run is one company: it may never spend more than the opportunity's daily max.
    perTaskCapGbp: c.budget.daily_max_gbp,
    // D1 at the start: every draft approved before it's sent (L1). The ceiling never raises this.
    earnedAutonomy: "L1",
  });
  for (const e of r.errors)
    errors.push({ rule: `graph:${e.rule}`, path: e.nodeId ?? "", message: e.message });
  return {
    ok: errors.length === 0,
    config: c,
    config_hash: hash,
    blocked_stages: blocked,
    spec,
    compiled: errors.length === 0 ? r.compiled : null,
    errors,
  };
}

// ---- template graphs (route × channel). Data, not code paths: each returns a plain GraphSpec.

type Template = (c: OpportunityConfig, hash: string, lib: NodeLibrary) => GraphSpec;

const field = (type: SpecStateField["type"], untrusted = false): SpecStateField =>
  ({ type, untrusted }) as SpecStateField;

const DAY = 86_400;

/**
 * service_retainer × cold_email (opportunity #1). One run = one company already chosen by the segment
 * filters (deterministic code before the run, never a model):
 * allocation_gate (outbound Phase 3: only a business Archie approved into this campaign; nothing is
 * briefed or written otherwise) → detect_signal → has_signal → brief → write_message → verify → comply →
 * approval (D1: Archie sees every draft) → suppression_check → contact_cooldown → send. send@1 checks
 * the allocation again at send time.
 * Replies don't wait inside this graph: they arrive per inbox on the shared inbound path (Smartlead
 * webhook / inbox poll → handle_reply@1 → the one suppress()), which serves every touch. That also keeps
 * the graph inside the policy's depth limit (10) without raising a safety limit. `measure` runs per
 * opportunity in the lifecycle tick, not per company.
 */
const serviceRetainerColdEmail: Template = (c, hash, lib) => {
  const cost = (ref: string) => {
    const e = lib.nodes?.find((n) => n.ref === ref)?.expected_cost_gbp ?? 0;
    // 1.5× the contract cost: the same tolerance the evals allow.
    return Math.round(e * 1.5 * 1e6) / 1e6;
  };
  const sub = (
    id: string,
    ref: string,
    reads: string[],
    writes: string[],
    config?: Record<string, unknown>,
  ): GraphNode => ({
    id,
    kind: "subgraph",
    ref,
    reads,
    writes,
    ...(config ? { config } : {}),
    budget: { maxCostGbp: cost(ref), maxDurationS: DAY },
  });
  const sig = c.signals[0] as OpportunityConfig["signals"][number];
  const nodes: GraphNode[] = [
    {
      id: "allocation",
      kind: "function",
      ref: "allocation_gate",
      reads: ["recipient", "touch"],
      writes: ["outreach_allowed"],
      budget: { maxCostGbp: 0, maxDurationS: 60 },
    },
    sub("detect", "detect_signal@1", ["business_id", "as_of"], ["signal_hit", "signal_facts"], {
      signal_id: sig.definition_id.split("@")[0],
      min_confidence: sig.min_confidence,
    }),
    {
      id: "has_signal",
      kind: "condition",
      ref: "signal_hit",
      reads: [],
      writes: [],
      budget: { maxCostGbp: 0, maxDurationS: 60 },
    },
    sub("brief", "brief@1", ["business_id", "as_of"], ["company_brief"]),
    sub("write", "write_message@1", ["company_brief", "offer", "template", "arm"], ["draft"]),
    sub("check", "verify@1", ["draft", "company_brief"], ["verified", "verify_report"]),
    sub("comply", "comply@1", ["draft", "recipient", "touch"], ["send_allowed", "comply_report"], {
      market_pack: c.channel.market_pack,
    }),
    {
      id: "approve",
      kind: "approval",
      ref: "archie",
      reads: ["company_brief", "draft", "verify_report", "comply_report"],
      writes: ["approved", "draft"],
      config: { kind: "gate" },
      budget: { maxCostGbp: 0, maxDurationS: 7 * DAY },
    },
    {
      id: "suppression",
      kind: "function",
      ref: "suppression_check",
      reads: ["recipient", "touch"],
      writes: ["outreach_allowed"],
      budget: { maxCostGbp: 0, maxDurationS: 60 },
    },
    {
      id: "cooldown",
      kind: "function",
      ref: "contact_cooldown",
      reads: ["recipient", "touch"],
      writes: ["outreach_allowed"],
      budget: { maxCostGbp: 0, maxDurationS: 60 },
    },
    sub("send", "send@1", ["draft", "recipient", "touch", "comply_report"], ["delivery"]),
  ];
  const yes = (key: string) => ({ key, op: "eq" as const, value: true });
  const spec: GraphSpec = {
    graphId: `${c.opportunity_id.replace(/_/g, "-")}-v${c.version}`.slice(0, 64),
    version: c.version,
    taskId: `opportunity:${c.opportunity_id}@${c.version}`,
    opportunityId: c.opportunity_id,
    goal: `Opportunity ${c.opportunity_id} v${c.version}: one company through ${c.route.route_id} × ${c.channel.channel_id}.`,
    successMetric: { name: "replies", target: 1, unit: "replies", measuredBy: "count_replies" },
    stopConditions: [
      "no signal",
      "verifier rejected the draft",
      "compliance blocked the send",
      "rejected by Archie",
      "suppressed or in cooldown",
      "budget reached",
    ],
    budgetGbp: 0,
    state: {
      business_id: field("string"),
      as_of: field("string"),
      recipient: field("json"),
      touch: field("json"),
      offer: field("string"),
      template: field("string"),
      arm: field("string"),
      signal_hit: field("boolean"),
      signal_facts: field("list"),
      company_brief: field("json"),
      draft: field("json"),
      verified: field("boolean"),
      verify_report: field("json"),
      send_allowed: field("boolean"),
      comply_report: field("json"),
      approved: field("boolean"),
      outreach_allowed: field("boolean"),
      delivery: field("json"),
    },
    inputs: ["business_id", "as_of", "recipient", "touch", "offer", "template", "arm"],
    nodes,
    edges: [
      { from: "allocation", to: "detect", when: yes("outreach_allowed") },
      { from: "detect", to: "has_signal" },
      { from: "has_signal", to: "brief", when: yes("signal_hit") },
      { from: "brief", to: "write" },
      { from: "write", to: "check" },
      { from: "check", to: "comply", when: yes("verified") },
      { from: "comply", to: "approve", when: yes("send_allowed") },
      { from: "approve", to: "suppression" },
      { from: "suppression", to: "cooldown", when: yes("outreach_allowed") },
      { from: "cooldown", to: "send", when: yes("outreach_allowed") },
    ],
    entry: "allocation",
    exits: ["send"],
    planner: {
      model: "none",
      promptVersion: "opportunity-compiler@1",
      rationale: `Compiled from opportunity config ${c.opportunity_id} v${c.version} (config hash ${hash.slice(0, 16)}).`,
      assumptions: [],
    },
  };
  // The budget is the worst case of the nodes themselves (no loops or fan-outs here), rounded up.
  const worst = nodes.reduce((s, n) => s + n.budget.maxCostGbp, 0);
  spec.budgetGbp = Math.max(0.01, Math.ceil(worst * 100) / 100);
  return spec;
};

const TEMPLATES: Record<string, Template> = {
  "service_retainer×cold_email": serviceRetainerColdEmail,
};
export const TEMPLATE_KEYS = Object.keys(TEMPLATES);
