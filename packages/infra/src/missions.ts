import {
  classifySector,
  loadMissionSectors,
  loadMissionStepsConfig,
  loadMissionsConfig,
  loadPlacesConfig,
  type MissionSectors,
  type MissionStepsConfig,
  type MissionsConfig,
  type PlacesConfig,
  placeOfCodes,
} from "@ae/config";
import {
  type AgentActionRow,
  type IndustryCode,
  type Mission,
  MissionBlock,
  MissionStep,
  type MissionStepView,
  type MissionTargets,
  naics2022,
  type OpportunityRow,
  sic2007,
} from "@ae/contracts";
import type { ExperimentRow, Storage } from "@ae/storage";

/**
 * The mission read model (missions plan §2). A mission is an approved bet worked by several agents: a
 * v4 opportunity that is approved, running, paused or scaled (D1), or, until v4 Phase 4 compiles
 * opportunity #1, a running experiment (D3). No missions table: each store is read on its own and
 * joined here, in code (CLAUDE.md rule 4: all maths in code).
 *
 * Definitions (logged in docs/decisions.md):
 * - a step's count = distinct companies an agent finished that step for on this mission (agent_actions);
 * - spend = real cost events (live, not dry run) against the mission; dry-run spend is shown apart;
 * - result = real revenue only ("none" until there is some);
 * - tag: earning (real revenue in 30 days) > needs you (an open decision) > live (an agent acting now)
 *   > paused/running.
 */

const DAY_MS = 86_400_000;
const NATIONS: Record<string, string> = {
  ENG: "England",
  SCO: "Scotland",
  WAL: "Wales",
  NIR: "Northern Ireland",
};
/** A region's display name: a UK nation, or a US state named in places.json (else its code). */
const regionName = (region: string, places: PlacesConfig) =>
  NATIONS[region] ?? places.us_state_names[region] ?? region;

export interface MissionDeps {
  storage: Storage;
  now: Date;
  includeSynthetic?: boolean;
  cfg?: MissionsConfig;
  steps?: MissionStepsConfig;
  sectors?: MissionSectors;
  places?: PlacesConfig;
  /** Only missions in this market (UK or US). */
  market?: "UK" | "US";
}

/** One source of missions. Two adapters: v4 opportunities and today's experiments. */
export interface MissionSource {
  readonly kind: Mission["kind"];
  list(d: MissionDeps): Promise<Mission[]>;
}

/** The mission block from a config object, or null when missing or invalid. */
export function missionBlockOf(raw: unknown): MissionBlock | null {
  if (!raw || typeof raw !== "object") return null;
  const parsed = MissionBlock.safeParse((raw as { mission?: unknown }).mission);
  return parsed.success ? parsed.data : null;
}

/**
 * A mission's sector from its industry codes (each with its system and version): one sector, "mixed"
 * when several, "other" when its codes match none, "unclassified" when it has none.
 */
export function sectorOfCodes(codes: IndustryCode[], sectors: MissionSectors): string {
  if (!codes.length) return sectors.unclassified.key;
  const found = new Set(codes.map((c) => classifySector([c], sectors).sector));
  found.delete("other");
  if (found.size === 1) return [...found][0] as string;
  return found.size > 1 ? "mixed" : "other";
}

/** Industry codes from a segment's filters: sic_codes (SIC 2007) and naics_codes (NAICS 2022). */
const segmentCodes = (filters: Record<string, unknown> | undefined): IndustryCode[] => [
  ...strings(filters?.sic_codes)
    .filter((c) => /^\d{5}$/.test(c))
    .map(sic2007),
  ...strings(filters?.naics_codes)
    .filter((c) => /^\d{6}$/.test(c))
    .map(naics2022),
];
/** Place codes from a segment's filters: lad_codes (UK) and county_fips (US). */
const segmentPlaces = (filters: Record<string, unknown> | undefined): string[] => [
  ...strings(filters?.lad_codes),
  ...strings(filters?.county_fips).filter((c) => /^\d{5}$/.test(c)),
];

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** Day N of a mission (1 on the day it starts), or null before it starts. */
export function missionDay(startIso: string | null, now: Date): number | null {
  if (!startIso) return null;
  const start = Date.parse(startIso);
  if (Number.isNaN(start) || start > now.getTime()) return null;
  return Math.floor((now.getTime() - start) / DAY_MS) + 1;
}

/** Per-step counts, costs and agents from the mission's feed and spend. */
export function stepViews(
  actions: AgentActionRow[],
  spendByNode: Record<string, number>,
  graphNodes: Record<string, { step: MissionStep; agent: string }>,
  stepsCfg: MissionStepsConfig,
): MissionStepView[] {
  return MissionStep.options.map((step) => {
    const done = new Set(
      actions
        .filter((a) => a.step === step && a.phase === "end")
        .map((a) => a.entity_id ?? `${a.run_id}:${a.node_id}`),
    );
    let cost = 0;
    for (const [node, amount] of Object.entries(spendByNode))
      if (graphNodes[node]?.step === step) cost += amount;
    const agents = actions.filter((a) => a.step === step).map((a) => a.agent);
    return {
      step,
      count: done.size,
      cost_gbp: Math.round(cost * 100) / 100,
      agent: agents[0] ?? stepsCfg.steps[step].agent,
    };
  });
}

/** The status tag, by priority: earning > needs you > live > paused/running. */
export function statusTag(o: {
  revenue30: number;
  openDecisions: number;
  liveNow: boolean;
  status: string;
}): Mission["tag"] {
  if (o.revenue30 > 0) return "earning";
  if (o.openDecisions > 0) return "needs_you";
  if (o.liveNow) return "live";
  return o.status === "paused" ? "paused" : "running";
}

interface Common {
  id: string;
  kind: Mission["kind"];
  market: Mission["market"];
  title: string;
  challenge: string | null;
  bet: string | null;
  block: MissionBlock | null;
  sector: string;
  place: string | null;
  status: string;
  budget: number;
  start: string | null;
  synthetic: boolean;
  /** Real spend from the mission's own record (experiments), used when no cost events exist. */
  recordedSpend: number;
}

async function finish(d: MissionDeps, c: Common): Promise<Mission> {
  const cfg = d.cfg ?? loadMissionsConfig();
  const stepsCfg = d.steps ?? loadMissionStepsConfig();
  const s = d.storage;
  const [money, revenue, actions, open, decisions] = await Promise.all([
    s.missionReads.spend(c.id),
    s.missionReads.revenue(c.id, new Date(d.now.getTime() - 30 * DAY_MS).toISOString()),
    s.agentActions.latest(2000, { missionId: c.id, includeSynthetic: !!d.includeSynthetic }),
    s.agentActions.open(new Date(d.now.getTime() - cfg.live_window_seconds * 1000).toISOString(), {
      includeSynthetic: !!d.includeSynthetic,
    }),
    s.decisions.list({ status: "open", limit: 500 }),
  ]);
  const mine = decisions.filter((x) => {
    const ctx = (x.context ?? {}) as Record<string, unknown>;
    return (
      x.source_ref === `${c.kind}:${c.id}` ||
      ctx.opportunity_id === c.id ||
      ctx.experiment_id === c.id ||
      ctx.mission_id === c.id
    );
  });
  const liveRow = open.find((a) => a.mission_id === c.id) ?? null;
  const latest = actions[0] ?? null;
  const shown = liveRow ?? latest;
  // Node → step for this mission's graphs, so cost events can be put on the right step.
  const graphNodes: Record<string, { step: MissionStep; agent: string }> = {};
  for (const nodes of Object.values(stepsCfg.nodes))
    for (const [node, m] of Object.entries(nodes)) graphNodes[node] ??= m;
  const spent = money.real_gbp > 0 ? money.real_gbp : c.recordedSpend;
  const targets: MissionTargets = c.block?.targets ?? cfg.default_targets;
  return {
    id: c.id,
    kind: c.kind,
    market: c.market,
    title: c.title,
    challenge: c.challenge,
    bet: c.bet,
    targets,
    targets_assumed: !c.block,
    sector: c.sector,
    place: c.place,
    status: c.status,
    tag: statusTag({
      revenue30: revenue.since,
      openDecisions: mine.length,
      liveNow: !!liveRow,
      status: c.status,
    }),
    budget_gbp: Math.round(c.budget * 100) / 100,
    spent_gbp: Math.round(spent * 100) / 100,
    simulated_spend_gbp: Math.round(money.simulated_gbp * 100) / 100,
    day: missionDay(c.start, d.now),
    steps: stepViews(actions, money.by_node, graphNodes, stepsCfg),
    current_step: liveRow?.step ?? latest?.step ?? null,
    live: shown
      ? {
          agent: shown.agent,
          action: shown.action,
          step: shown.step,
          at: shown.at,
          reasons: shown.reasons,
          entity_id: shown.entity_id,
        }
      : null,
    result:
      revenue.total > 0
        ? { revenue_gbp: Math.round(revenue.total * 100) / 100, kind: "real" }
        : { revenue_gbp: 0, kind: "none" },
    open_decisions: mine.map((x) => x.id),
    synthetic: c.synthetic,
  };
}

/** v4 opportunities in the mission statuses (D1). */
export const opportunitySource: MissionSource = {
  kind: "opportunity",
  async list(d) {
    const cfg = d.cfg ?? loadMissionsConfig();
    const sectors = d.sectors ?? loadMissionSectors();
    const places = d.places ?? loadPlacesConfig();
    const rows = (await d.storage.missionReads.opportunities(cfg.mission_statuses)).filter(
      (o) => d.includeSynthetic || !o.synthetic,
    );
    const out: Mission[] = [];
    for (const o of rows) out.push(await finish(d, await opportunityCommon(d, o, sectors, places)));
    return out;
  },
};

async function opportunityCommon(
  d: MissionDeps,
  o: OpportunityRow,
  sectors: MissionSectors,
  places: PlacesConfig,
): Promise<Common> {
  const block = missionBlockOf(o.config);
  const [challenge, segment, stages] = await Promise.all([
    d.storage.missionReads.problemStatement(o.problem_id),
    d.storage.missionReads.segment(o.segment_id),
    d.storage.missionReads.stages(o.opportunity_id, o.version),
  ]);
  const codes = block?.industry_codes ?? segmentCodes(segment?.filters);
  const placeCodes = block?.place_codes ?? segmentPlaces(segment?.filters);
  const region = o.region ?? segment?.region ?? null;
  return {
    id: o.opportunity_id,
    kind: "opportunity",
    title: block?.title ?? "Untitled bet",
    challenge,
    bet: block?.bet ?? null,
    block,
    market: o.market,
    sector: sectorOfCodes(codes, sectors),
    place: placeOfCodes(placeCodes, places) ?? (region ? regionName(region, places) : null),
    status: o.status,
    budget: stages.reduce((t, st) => t + st.cap_gbp, 0),
    start: stages[0]?.entered_at ?? null,
    synthetic: o.synthetic,
    recordedSpend: o.spend_gbp,
  };
}

/** Running experiments: approved idea cards with a budget (D3), until v4 Phase 4. */
export const experimentSource: MissionSource = {
  kind: "experiment",
  async list(d) {
    const sectors = d.sectors ?? loadMissionSectors();
    const places = d.places ?? loadPlacesConfig();
    const rows = (await d.storage.experiments.running()).filter(
      (e) => d.includeSynthetic || !e.synthetic,
    );
    const out: Mission[] = [];
    for (const e of rows) out.push(await finish(d, await experimentCommon(d, e, sectors, places)));
    return out;
  },
};

async function experimentCommon(
  d: MissionDeps,
  e: ExperimentRow,
  sectors: MissionSectors,
  places: PlacesConfig,
): Promise<Common> {
  const card = (await d.storage.ideaCards.get(e.card_id, e.version))?.card as
    | Record<string, unknown>
    | undefined;
  const hyp = e.hypothesis_id ? await d.storage.hypotheses.get(e.hypothesis_id) : null;
  const block = missionBlockOf(card);
  return {
    id: e.id,
    kind: "experiment",
    title: block?.title ?? (typeof card?.offer === "string" ? card.offer : "Untitled bet"),
    challenge: hyp?.idea ?? null,
    bet: block?.bet ?? (typeof card?.thesis === "string" ? card.thesis : null),
    block,
    // Today's market_key is a board market (e.g. "smes"), not a sector or place (plan §2.4). An
    // experiment works in the US only when its mission block says so (US industry codes or counties).
    market:
      block?.industry_codes?.some((c) => c.system === "naics") ||
      block?.place_codes?.some((c) => /^\d{5}$/.test(c))
        ? "US"
        : "UK",
    sector: sectorOfCodes(block?.industry_codes ?? [], sectors),
    place: placeOfCodes(block?.place_codes ?? [], places),
    status: e.status,
    budget: e.budget_gbp,
    start: e.started_at,
    synthetic: e.synthetic,
    recordedSpend: e.spent_gbp,
  };
}

export const MISSION_SOURCES: MissionSource[] = [opportunitySource, experimentSource];

/** Every mission, newest work first. An experiment already compiled into an opportunity shows once. */
export async function listMissions(d: MissionDeps): Promise<Mission[]> {
  const [opps, exps] = (await Promise.all(MISSION_SOURCES.map((src) => src.list(d)))) as [
    Mission[],
    Mission[],
  ];
  const oppHyps = new Set(
    (await d.storage.missionReads.opportunities((d.cfg ?? loadMissionsConfig()).mission_statuses))
      .map((o) => o.hypothesis_id)
      .filter(Boolean),
  );
  const expHyp = new Map(
    (await d.storage.experiments.running()).map((e) => [e.id, e.hypothesis_id]),
  );
  const kept = exps.filter((m) => !oppHyps.has(expHyp.get(m.id) ?? "__none__"));
  return [...opps, ...kept].filter((m) => !d.market || m.market === d.market);
}
