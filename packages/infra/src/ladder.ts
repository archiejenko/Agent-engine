import { type AllocatorConfig, loadAllocatorConfig } from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import type { Rung, Storage, StoredTask } from "@ae/storage";
import { SAMPLE_CARD_TYPE, SAMPLE_OK, SAMPLE_PROBLEM } from "./spot-check.ts";

/**
 * v4 Phase 5 (PLAN.md §5.5): the autonomy ladder, one rung per node per opportunity (never per run).
 * R0 research only · D1 draft (every draft to Archie) · S2 send sample · V3 volume.
 * - Only nodes with external effects climb (`climbing_nodes`); every other node stays at R0.
 * - D1 → S2 is automatic, but locked until Archie's terms (2026-12-04): ≥ 50 real sends, ≤ 10% of his
 *   approvals edited, zero comply, verify and complaint breaches. Promotion evidence is REAL only: it never
 *   counts synthetic, dry-run, sandbox or holdout sends, whatever the opportunity.
 * - At S2 a send doesn't wait for the Email draft card; a seeded 20% go on a Sample review card after
 *   they're sent (spot-check.ts), and those answers feed demotion and V3.
 * - S2 → V3 is ONLY a gate card for Archie (rule 14), never a move by itself.
 * - Demotion is automatic and immediate, on the tick that sees the breach.
 * - Nothing climbs past the opportunity's `autonomy_ceiling`.
 * Evidence is the outcome ledgers and the checker's reports (rule 12 lets Archie's approve/edit/reject
 * judge copy, which is what D1 → S2 measures). Demotion evidence counts synthetic rows only inside a
 * synthetic opportunity, so a real node is never demoted on simulated data (rule 10); promotion evidence
 * never counts them at all. Pure step + a ledger reader.
 */
export const RUNGS: Rung[] = ["R0", "D1", "S2", "V3"];
const CEILING: Record<OpportunityConfig["autonomy_ceiling"], Rung> = {
  research_only: "R0",
  draft: "D1",
  send_sample: "S2",
  volume: "V3",
};
export const ceilingRung = (c: Pick<OpportunityConfig, "autonomy_ceiling">) =>
  CEILING[c.autonomy_ceiling];
const idx = (r: Rung) => RUNGS.indexOf(r);

export interface LadderEvidence {
  drafts: number;
  verifier_passed: number;
  /** Drafts the fact checker failed. */
  verify_failures: number;
  /** Checker results of the most recent drafts, newest last. */
  recent_verifier: boolean[];
  /** Archie's answers on the Email draft card (approve, edit or reject). */
  decided: number;
  approved_without_edit: number;
  /** Archie's approvals (approve or edit) and, of those, the ones he edited. */
  approvals: number;
  edits: number;
  /** Drafts the comply node blocked (a guardrail block caused by the draft). */
  draft_blocks: number;
  sends: number;
  bounces: number;
  complaints: number;
  positives: number;
  /** After-the-fact Sample review cards Archie answered (defaulted ones don't count), and passed. */
  sample_reviewed: number;
  sample_approved: number;
  /** Sample review cards that closed in the rolling window (answered or defaulted), and answered. */
  sample_window_closed: number;
  sample_window_answered: number;
  /** Compliance blocks traced to this node since it reached its current rung. */
  compliance_blocks: number;
}

export const NO_EVIDENCE: LadderEvidence = {
  drafts: 0,
  verifier_passed: 0,
  verify_failures: 0,
  recent_verifier: [],
  decided: 0,
  approved_without_edit: 0,
  approvals: 0,
  edits: 0,
  draft_blocks: 0,
  sends: 0,
  bounces: 0,
  complaints: 0,
  positives: 0,
  sample_reviewed: 0,
  sample_approved: 0,
  sample_window_closed: 0,
  sample_window_answered: 0,
  compliance_blocks: 0,
};

export type LadderMove =
  | { kind: "stay"; reason: string }
  | { kind: "demote"; to: Rung; reason: string }
  | { kind: "promote"; to: Rung; reason: string }
  | { kind: "ask_archie"; to: "V3"; reason: string };

const rate = (k: number, n: number) => (n > 0 ? k / n : 0);

/** One step of the ladder for one node. Deterministic (no model, no randomness). */
export function ladderStep(
  o: {
    node_id: string;
    rung: Rung;
    ceiling: Rung;
    /** Demotion evidence (synthetic rows count only inside a synthetic opportunity). */
    evidence: LadderEvidence;
    /** Promotion evidence: real sends only (never synthetic, dry-run, sandbox or holdout). */
    promotion: LadderEvidence;
    /** Days the node has met the S2 → V3 rules continuously (from its rung history). */
    days_meeting_v3: number;
  },
  cfg: AllocatorConfig = loadAllocatorConfig(),
): LadderMove {
  const a = cfg.autonomy;
  const e = o.evidence;
  const p = o.promotion;
  if (!a.climbing_nodes.includes(o.node_id.replace(/@\d+$/, "")))
    return o.rung === "R0"
      ? { kind: "stay", reason: "research nodes stay at R0" }
      : { kind: "demote", to: "R0", reason: "only nodes with external effects climb the ladder" };
  // Above the ceiling (the config was tightened): straight down to it.
  if (idx(o.rung) > idx(o.ceiling))
    return {
      kind: "demote",
      to: o.ceiling,
      reason: `above the opportunity's ceiling (${o.ceiling})`,
    };

  // Demotion first: automatic and immediate, from S2 or V3 one rung down.
  if (o.rung === "S2" || o.rung === "V3") {
    const d = a.demote;
    const recent = e.recent_verifier.slice(-d.verifier_last_n);
    const breaches: string[] = [];
    if (
      recent.length > 0 &&
      rate(recent.filter(Boolean).length, recent.length) < d.verifier_pass_min
    )
      breaches.push(
        `verifier pass ${Math.round(rate(recent.filter(Boolean).length, recent.length) * 100)}% < ${d.verifier_pass_min * 100}% (last ${recent.length})`,
      );
    if (e.sample_reviewed > 0 && rate(e.sample_approved, e.sample_reviewed) < d.sample_approval_min)
      breaches.push(`sample approval < ${d.sample_approval_min * 100}%`);
    if (e.sends > 0 && rate(e.bounces, e.sends) >= d.bounce_max)
      breaches.push(
        `bounce rate ${(rate(e.bounces, e.sends) * 100).toFixed(1)}% ≥ ${d.bounce_max * 100}%`,
      );
    if (e.sends > 0 && rate(e.complaints, e.sends) >= d.complaint_max)
      breaches.push(
        `complaint rate ${(rate(e.complaints, e.sends) * 100).toFixed(2)}% ≥ ${d.complaint_max * 100}%`,
      );
    if (
      e.sample_window_closed > 0 &&
      rate(e.sample_window_answered, e.sample_window_closed) < d.sample_answered_min
    )
      breaches.push(
        `only ${e.sample_window_answered} of ${e.sample_window_closed} Sample review cards answered in the last ${d.sample_window_days} days (fewer than ${d.sample_answered_min * 100}%)`,
      );
    if (e.compliance_blocks > d.compliance_blocks_max)
      breaches.push(`${e.compliance_blocks} compliance block(s) traced to ${o.node_id}`);
    if (breaches.length)
      return {
        kind: "demote",
        to: o.rung === "V3" ? "S2" : "D1",
        reason: breaches.join("; "),
      };
  }

  if (o.rung === "R0" && idx(o.ceiling) >= idx("D1"))
    return { kind: "promote", to: "D1", reason: "drafts are allowed: every draft goes to Archie" };
  if (o.rung === "D1" && idx(o.ceiling) >= idx("S2")) {
    // Archie's lock on the middle rung, on real evidence only.
    const r = a.promote_s2;
    const missing: string[] = [];
    if (p.sends < r.min_real_sends) missing.push(`${p.sends}/${r.min_real_sends} real sends`);
    if (p.approvals === 0 || rate(p.edits, p.approvals) > r.edit_rate_max)
      missing.push(
        `edit rate ${Math.round(rate(p.edits, p.approvals) * 100)}% of ${p.approvals} approvals (max ${r.edit_rate_max * 100}%)`,
      );
    if (p.decided === 0 || rate(p.approved_without_edit, p.decided) < r.approve_without_edit_min)
      missing.push(`approve-without-edit below ${r.approve_without_edit_min * 100}%`);
    if (p.draft_blocks > r.max_comply_blocks) missing.push(`${p.draft_blocks} comply block(s)`);
    if (p.verify_failures > r.max_verify_failures)
      missing.push(`${p.verify_failures} fact-check failure(s)`);
    if (p.complaints > r.max_complaints) missing.push(`${p.complaints} complaint(s)`);
    return missing.length
      ? { kind: "stay", reason: `D1 → S2 locked: ${missing.join(", ")}` }
      : {
          kind: "promote",
          to: "S2",
          reason: `${p.sends} real sends, ${p.edits}/${p.approvals} approvals edited, no comply, fact-check or complaint breaches`,
        };
  }
  if (o.rung === "S2" && idx(o.ceiling) >= idx("V3")) {
    const r = a.promote_v3;
    const meets =
      p.sends >= r.min_sends &&
      rate(p.bounces, p.sends) < r.bounce_max &&
      rate(p.complaints, p.sends) < r.complaint_max &&
      p.sample_reviewed > 0 &&
      rate(p.sample_approved, p.sample_reviewed) >= r.sample_approval_min &&
      rate(p.positives, p.sends) >= r.positive_rate_min;
    if (meets && o.days_meeting_v3 >= r.days_at_s2)
      return {
        kind: "ask_archie",
        to: "V3",
        reason: `met the S2 rules for ${o.days_meeting_v3} days: volume needs your recorded approval (rule 14)`,
      };
    return {
      kind: "stay",
      reason: meets ? "meeting the V3 rules; days still counting" : "V3 rules not met",
    };
  }
  return { kind: "stay", reason: `at ${o.rung} (ceiling ${o.ceiling})` };
}

/**
 * The evidence for one node of one opportunity, from the task states and ledgers.
 * - `promotion: true` (Archie, 2026-12-04): REAL sends only. A draft or send counts only if its task is
 *   not synthetic, its graph run is live (never sandbox or probe), and its touch is not synthetic, dry-run
 *   or holdout. Fails closed: a draft with no touch or no run, or a send with no live task, doesn't count.
 * - otherwise (demotion): synthetic rows count only inside a synthetic opportunity; holdout and dry-run
 *   sends don't count towards rates.
 * Interested-reply drafts (offer replies) are replies, not the send node's work, so they never count.
 */
export async function ladderEvidence(
  storage: Storage,
  c: Pick<OpportunityConfig, "opportunity_id">,
  o: {
    since?: string;
    synthetic: boolean;
    promotion?: boolean;
    /** For the rolling sample-answer window (defaults to the current time). */
    now?: Date;
    cfg?: AllocatorConfig;
  },
): Promise<LadderEvidence> {
  const strict = o.promotion === true;
  const counts = (x: { synthetic: boolean }) =>
    strict ? !x.synthetic : o.synthetic || !x.synthetic;
  type St = {
    opportunity_touch?: { opportunity_id?: string; touch_id?: string };
    graph_run?: { run_id?: string };
    offer_reply?: unknown;
    opportunity_review?: {
      draft?: unknown;
      verify_report?: { passed?: boolean } | null;
      comply_report?: { allow?: boolean } | null;
      touch?: { touch_id?: string } | null;
    };
  };
  const tasks = (await storage.tasks.list({ playbook: "sme_outreach", limit: 100_000 }))
    .filter((t) => {
      const st = t.state as St;
      return (
        st.opportunity_touch?.opportunity_id === c.opportunity_id &&
        !st.offer_reply &&
        counts({ synthetic: t.synthetic === true })
      );
    })
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  const allTouches = await storage.touches.forOpportunity(c.opportunity_id);
  const touchById = new Map(allTouches.map((t) => [t.touch_id, t]));
  const realTouch = (id: string | undefined) => {
    const t = id ? touchById.get(id) : undefined;
    return !!t && !t.synthetic && !t.dry_run && !t.holdout;
  };
  const runModes = new Map<string, string>();
  const liveRun = async (runId: string | undefined) => {
    if (!runId) return false;
    if (!runModes.has(runId))
      runModes.set(runId, (await storage.graphRuns.get(runId))?.mode ?? "missing");
    return runModes.get(runId) === "live";
  };
  const e: LadderEvidence = { ...NO_EVIDENCE, recent_verifier: [] };
  /** Touches whose task is real and ran live: the only sends promotion may count. */
  const liveTouches = new Set<string>();
  for (const t of tasks as (StoredTask & { created_at: string })[]) {
    const st = t.state as St;
    const touchId = st.opportunity_touch?.touch_id ?? st.opportunity_review?.touch?.touch_id;
    if (strict) {
      if (!realTouch(touchId) || !(await liveRun(st.graph_run?.run_id))) continue;
      liveTouches.add(touchId as string);
    }
    const r = st.opportunity_review;
    if (!r?.draft) continue;
    e.drafts++;
    const passed = r.verify_report?.passed === true;
    if (passed) e.verifier_passed++;
    else e.verify_failures++;
    e.recent_verifier.push(passed);
    if (r.comply_report && r.comply_report.allow === false) {
      e.draft_blocks++;
      if (!o.since || t.created_at >= o.since) e.compliance_blocks++;
    }
    const last = (await storage.approvals.forTask(t.task_id)).at(-1);
    if (last) {
      e.decided++;
      if (last.decision === "approve" && !last.edited_text) e.approved_without_edit++;
      if (last.decision === "approve" || last.decision === "edit") e.approvals++;
      if (last.decision === "edit" || (last.decision === "approve" && !!last.edited_text))
        e.edits++;
    }
  }
  const touches = allTouches.filter(
    (t) =>
      (t.status === "sent" || t.status === "bounced") &&
      !t.holdout &&
      !t.dry_run &&
      counts(t) &&
      (!strict || liveTouches.has(t.touch_id)),
  );
  e.sends = touches.length;
  e.bounces = touches.filter((t) => t.status === "bounced").length;
  const replies = (await storage.replies.forTouches(touches.map((t) => t.touch_id))).filter(counts);
  e.complaints = new Set(
    replies.filter((x) => x.class === "complaint").map((x) => x.touch_id),
  ).size;
  e.positives = new Set(replies.filter((x) => x.class === "positive").map((x) => x.touch_id)).size;
  // After-the-fact sample reviews Archie answered (a defaulted card is not a review: rule 19). For
  // promotion only real live sends' reviews count; for demotion every answered review does (a flagged
  // dry-run send still says the node isn't ready), except simulated ones on a real opportunity.
  const counted = new Set(touches.map((t) => t.touch_id));
  // The rolling window (Archie, 2026-12-05): cards that closed in the last N days, answered or not.
  const cfgA = o.cfg ?? loadAllocatorConfig();
  const nowMs = (o.now ?? new Date()).getTime();
  const windowStart = nowMs - cfgA.autonomy.demote.sample_window_days * 86_400_000;
  for (const x of await storage.decisions.list({ type: SAMPLE_CARD_TYPE, limit: 100_000 })) {
    const ctx = x.context as { opportunity_id?: string; touch_id?: string };
    if (ctx.opportunity_id !== c.opportunity_id || !counts(x)) continue;
    const closedAt = x.decided_at ? Date.parse(x.decided_at) : Number.NaN;
    if (
      (x.status === "decided" || x.status === "defaulted") &&
      closedAt >= windowStart &&
      closedAt <= nowMs
    ) {
      e.sample_window_closed++;
      if (x.status === "decided") e.sample_window_answered++;
    }
    if (x.status !== "decided") continue;
    if (strict && !counted.has(ctx.touch_id ?? "")) continue;
    if (x.chosen_option === SAMPLE_OK) {
      e.sample_reviewed++;
      e.sample_approved++;
    } else if (x.chosen_option === SAMPLE_PROBLEM) e.sample_reviewed++;
  }
  return e;
}

export interface LadderResult {
  node_id: string;
  from: Rung;
  move: LadderMove;
}

/**
 * One ladder tick for an opportunity: every node of its graph gets a rung (climbing nodes start at
 * `start_rung`, others at R0), then each takes at most one step. Demotions and automatic promotions are
 * written with their evidence; a V3 promotion is returned as `ask_archie` for the caller to put on a card.
 */
export async function ladderTick(
  storage: Storage,
  c: Pick<OpportunityConfig, "opportunity_id" | "version" | "autonomy_ceiling">,
  o: { nodes: string[]; now: Date; synthetic: boolean; cfg?: AllocatorConfig },
): Promise<LadderResult[]> {
  const cfg = o.cfg ?? loadAllocatorConfig();
  const at = o.now.toISOString();
  const ceiling = ceilingRung(c);
  const out: LadderResult[] = [];
  for (const node of o.nodes) {
    let row = await storage.nodeRungs.get(c.opportunity_id, c.version, node);
    if (!row) {
      const climbs = cfg.autonomy.climbing_nodes.includes(node.replace(/@\d+$/, ""));
      const start: Rung = climbs
        ? (RUNGS[Math.min(idx(cfg.autonomy.start_rung), idx(ceiling))] as Rung)
        : "R0";
      await storage.nodeRungs.move({
        event_id: crypto.randomUUID(),
        opportunity_id: c.opportunity_id,
        version: c.version,
        node_id: node,
        from_rung: start,
        to_rung: start,
        direction: "init",
        reason: climbs ? "starts at its first rung" : "research node",
        evidence: {},
        approval_id: null,
        synthetic: o.synthetic,
        at,
      });
      row = await storage.nodeRungs.get(c.opportunity_id, c.version, node);
    }
    const rung = (row?.rung ?? "R0") as Rung;
    const since = row ? { since: row.since } : {};
    const evidence = await ladderEvidence(storage, c, {
      synthetic: o.synthetic,
      now: o.now,
      cfg,
      ...since,
    });
    const promotion = await ladderEvidence(storage, c, {
      synthetic: o.synthetic,
      promotion: true,
      now: o.now,
      cfg,
      ...since,
    });
    const days = row ? Math.floor((o.now.getTime() - Date.parse(row.since)) / 86_400_000) : 0;
    const move = ladderStep(
      { node_id: node, rung, ceiling, evidence, promotion, days_meeting_v3: days },
      cfg,
    );
    if (move.kind === "demote" || move.kind === "promote")
      await storage.nodeRungs.move({
        event_id: crypto.randomUUID(),
        opportunity_id: c.opportunity_id,
        version: c.version,
        node_id: node,
        from_rung: rung,
        to_rung: move.to,
        direction: move.kind,
        reason: move.reason,
        evidence: (move.kind === "promote" ? promotion : evidence) as unknown as Record<
          string,
          unknown
        >,
        approval_id: null,
        synthetic: o.synthetic,
        at,
      });
    out.push({ node_id: node, from: rung, move });
  }
  return out;
}

/** V3 only with Archie's recorded approval (rule 14): the card's apply calls this. */
export async function approveVolume(
  storage: Storage,
  c: Pick<OpportunityConfig, "opportunity_id" | "version" | "autonomy_ceiling">,
  o: { node_id: string; approval_id: string; now: Date; synthetic: boolean },
): Promise<boolean> {
  if (!o.approval_id) return false;
  const row = await storage.nodeRungs.get(c.opportunity_id, c.version, o.node_id);
  if (!row || row.rung !== "S2" || ceilingRung(c) !== "V3") return false;
  await storage.nodeRungs.move({
    event_id: crypto.randomUUID(),
    opportunity_id: c.opportunity_id,
    version: c.version,
    node_id: o.node_id,
    from_rung: "S2",
    to_rung: "V3",
    direction: "promote",
    reason: "Archie's recorded approval (rule 14)",
    evidence: {},
    approval_id: o.approval_id,
    synthetic: o.synthetic,
    at: o.now.toISOString(),
  });
  return true;
}
