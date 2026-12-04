import { type AllocatorConfig, loadAllocatorConfig } from "@ae/config";
import type { OpportunityConfig } from "@ae/contracts";
import type { Rung, Storage, StoredTask } from "@ae/storage";

/**
 * v4 Phase 5 (PLAN.md §5.5): the autonomy ladder, one rung per node per opportunity (never per run).
 * R0 research only · D1 draft (every draft to Archie) · S2 send sample · V3 volume.
 * - Only nodes with external effects climb (`climbing_nodes`); every other node stays at R0.
 * - D1 → S2 is automatic; S2 → V3 is ONLY a gate card for Archie (rule 14), never a move by itself.
 * - Demotion is automatic and immediate, on the tick that sees the breach.
 * - Nothing climbs past the opportunity's `autonomy_ceiling`.
 * Evidence is the outcome ledgers and the checker's reports (rule 12 lets Archie's approve/edit/reject
 * judge copy, which is what D1 → S2 measures). Synthetic rows count only inside a synthetic opportunity:
 * a real node is never promoted or demoted on simulated data (rule 10). Pure step + a ledger reader.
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
  /** Checker results of the most recent drafts, newest last. */
  recent_verifier: boolean[];
  decided: number;
  approved_without_edit: number;
  /** Drafts the comply node blocked (a guardrail block caused by the draft). */
  draft_blocks: number;
  sends: number;
  bounces: number;
  complaints: number;
  positives: number;
  /** After-the-fact sample review at S2/V3 (not built yet: 0 reviewed means no evidence). */
  sample_reviewed: number;
  sample_approved: number;
  /** Compliance blocks traced to this node since it reached its current rung. */
  compliance_blocks: number;
}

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
    evidence: LadderEvidence;
    /** Days the node has met the S2 → V3 rules continuously (from its rung history). */
    days_meeting_v3: number;
  },
  cfg: AllocatorConfig = loadAllocatorConfig(),
): LadderMove {
  const a = cfg.autonomy;
  const e = o.evidence;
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
    const p = a.promote_s2;
    const missing: string[] = [];
    if (e.drafts < p.min_drafts) missing.push(`${e.drafts}/${p.min_drafts} drafts`);
    if (rate(e.verifier_passed, e.drafts) < p.verifier_pass_min)
      missing.push(`verifier pass below ${p.verifier_pass_min * 100}%`);
    if (rate(e.approved_without_edit, e.decided) < p.approve_without_edit_min)
      missing.push(`approve-without-edit below ${p.approve_without_edit_min * 100}%`);
    if (e.draft_blocks > p.max_draft_blocks) missing.push(`${e.draft_blocks} guardrail block(s)`);
    return missing.length
      ? { kind: "stay", reason: `D1 → S2 not yet: ${missing.join(", ")}` }
      : {
          kind: "promote",
          to: "S2",
          reason: `${e.drafts} drafts, verifier ${Math.round(rate(e.verifier_passed, e.drafts) * 100)}%, approved without edit ${Math.round(rate(e.approved_without_edit, e.decided) * 100)}%, no guardrail blocks`,
        };
  }
  if (o.rung === "S2" && idx(o.ceiling) >= idx("V3")) {
    const p = a.promote_v3;
    const meets =
      e.sends >= p.min_sends &&
      rate(e.bounces, e.sends) < p.bounce_max &&
      rate(e.complaints, e.sends) < p.complaint_max &&
      e.sample_reviewed > 0 &&
      rate(e.sample_approved, e.sample_reviewed) >= p.sample_approval_min &&
      rate(e.positives, e.sends) >= p.positive_rate_min;
    if (meets && o.days_meeting_v3 >= p.days_at_s2)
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

/** The evidence for one node of one opportunity, from the task states and ledgers. */
export async function ladderEvidence(
  storage: Storage,
  c: Pick<OpportunityConfig, "opportunity_id">,
  o: { since?: string; synthetic: boolean },
): Promise<LadderEvidence> {
  const counts = (x: { synthetic: boolean }) => o.synthetic || !x.synthetic;
  const tasks = (await storage.tasks.list({ playbook: "sme_outreach", limit: 100_000 }))
    .filter((t) => {
      const ot = (t.state as { opportunity_touch?: { opportunity_id?: string } }).opportunity_touch;
      return ot?.opportunity_id === c.opportunity_id && counts({ synthetic: t.synthetic === true });
    })
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  const e: LadderEvidence = {
    drafts: 0,
    verifier_passed: 0,
    recent_verifier: [],
    decided: 0,
    approved_without_edit: 0,
    draft_blocks: 0,
    sends: 0,
    bounces: 0,
    complaints: 0,
    positives: 0,
    sample_reviewed: 0,
    sample_approved: 0,
    compliance_blocks: 0,
  };
  for (const t of tasks as (StoredTask & { created_at: string })[]) {
    const r = (
      t.state as {
        opportunity_review?: {
          draft?: unknown;
          verify_report?: { passed?: boolean } | null;
          comply_report?: { allow?: boolean } | null;
        };
      }
    ).opportunity_review;
    if (!r?.draft) continue;
    e.drafts++;
    const passed = r.verify_report?.passed === true;
    if (passed) e.verifier_passed++;
    e.recent_verifier.push(passed);
    if (r.comply_report && r.comply_report.allow === false) {
      e.draft_blocks++;
      if (!o.since || t.created_at >= o.since) e.compliance_blocks++;
    }
    const last = (await storage.approvals.forTask(t.task_id)).at(-1);
    if (last) {
      e.decided++;
      if (last.decision === "approve" && !last.edited_text) e.approved_without_edit++;
    }
  }
  const touches = (await storage.touches.forOpportunity(c.opportunity_id)).filter(
    (t) => (t.status === "sent" || t.status === "bounced") && !t.holdout && !t.dry_run && counts(t),
  );
  e.sends = touches.length;
  e.bounces = touches.filter((t) => t.status === "bounced").length;
  const replies = (await storage.replies.forTouches(touches.map((t) => t.touch_id))).filter(counts);
  e.complaints = new Set(
    replies.filter((x) => x.class === "complaint").map((x) => x.touch_id),
  ).size;
  e.positives = new Set(replies.filter((x) => x.class === "positive").map((x) => x.touch_id)).size;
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
    const evidence = await ladderEvidence(storage, c, {
      synthetic: o.synthetic,
      ...(row ? { since: row.since } : {}),
    });
    const days = row ? Math.floor((o.now.getTime() - Date.parse(row.since)) / 86_400_000) : 0;
    const move = ladderStep({ node_id: node, rung, ceiling, evidence, days_meeting_v3: days }, cfg);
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
        evidence: evidence as unknown as Record<string, unknown>,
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
