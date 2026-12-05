import type { DecisionsConfig } from "@ae/config";
import { type AllocatorConfig, type InfraConfig, loadAllocatorConfig } from "@ae/config";
import { rngFrom } from "@ae/opportunity";
import type { DecisionRow, Storage, StoredTask } from "@ae/storage";
import { composeEmail } from "./outreach.ts";

/**
 * Archie's 20% post-send spot-check (2026-12-04). At S2 (and V3) the send node doesn't wait for the
 * Email draft card: a draft that comply allowed and the fact checker passed is sent, and a seeded share
 * of those sends (`autonomy.spot_check.share`, at least 20%) goes on a "Sample review" card AFTER it's
 * sent, showing exactly what went out. Archie's answers feed the ladder: demotion (sample approval below
 * the line) and V3. A card that defaults is not a review and counts for nothing (rule 19).
 *
 * Anything the rung can't vouch for still goes to the card: holdout touches, interested replies, drafts
 * comply blocked or the checker failed, sandbox and probe runs, and any node below S2.
 */
export const SAMPLE_CARD_TYPE = "sample_review";
export const SAMPLE_OK = "looks_right";
export const SAMPLE_PROBLEM = "problem";
export const SAMPLE_SKIP = "skip";

/** Whether a send is spot-checked: seeded by its touch, so the same send always gets the same answer. */
export function spotCheckSelected(
  touchId: string,
  cfg: AllocatorConfig = loadAllocatorConfig(),
): boolean {
  return rngFrom(`spot:${touchId}`)() < cfg.autonomy.spot_check.share;
}

export interface AutonomousSend {
  rung: "S2" | "V3";
  node_id: string;
  spot_check: boolean;
}

/**
 * Whether this draft may be sent without the Email draft card: only when the opportunity's send node is
 * at S2 or V3 (the ladder's record, which Archie's lock guards), on a live run, for a non-holdout first
 * email that comply allowed and the fact checker passed. Anything else: null, and the card is shown.
 */
export async function autonomousSend(
  storage: Storage,
  o: {
    mode: "live" | "sandbox" | "probe";
    offerReply: boolean;
    touch: { touch_id: string; opportunity_id: string; version: number; holdout: boolean } | null;
    comply_report: { allow?: boolean } | null | undefined;
    verify_report: { passed?: boolean } | null | undefined;
    cfg?: AllocatorConfig;
  },
): Promise<AutonomousSend | null> {
  const cfg = o.cfg ?? loadAllocatorConfig();
  const t = o.touch;
  if (o.mode !== "live" || o.offerReply || !t || t.holdout) return null;
  if (o.comply_report?.allow !== true || o.verify_report?.passed !== true) return null;
  const rungs = await storage.nodeRungs.forOpportunity(t.opportunity_id, t.version);
  const send = rungs.find(
    (r) =>
      cfg.autonomy.climbing_nodes.includes(r.node_id.replace(/@\d+$/, "")) &&
      (r.rung === "S2" || r.rung === "V3"),
  );
  if (!send) return null;
  return {
    rung: send.rung as "S2" | "V3",
    node_id: send.node_id,
    spot_check: spotCheckSelected(t.touch_id, cfg),
  };
}

type St = {
  opportunity_touch?: { opportunity_id?: string; touch_id?: string; entity_id?: string };
  opportunity_review?: {
    draft?: { subject: string; body: string } | null;
    recipient?: { email?: string } | null;
    comply_report?: { pack?: string } | null;
    company_brief?: { facts?: { statement: string }[] } | null;
    touch?: { touch_id: string; opportunity_id: string; version: number } | null;
    autonomy?: AutonomousSend & { at: string };
  };
};

/**
 * Opens one Sample review card per selected autonomous send once it has gone out (on the scheduled
 * decisions tick). Once per task: a card that was answered or defaulted is never reopened.
 */
export async function openSpotChecks(
  storage: Storage,
  o: { cfg: InfraConfig; dcfg: DecisionsConfig; now: Date },
): Promise<DecisionRow[]> {
  const seen = new Set(
    (await storage.decisions.list({ type: SAMPLE_CARD_TYPE, limit: 100_000 })).map(
      (x) => x.source_ref,
    ),
  );
  const out: DecisionRow[] = [];
  const hours = o.dcfg.deadline_hours[SAMPLE_CARD_TYPE] ?? 168;
  for (const t of (await storage.tasks.list({
    playbook: "sme_outreach",
    limit: 100_000,
  })) as StoredTask[]) {
    const r = (t.state as St).opportunity_review;
    if (!r?.autonomy?.spot_check || !r.touch || !r.draft) continue;
    const ref = `spot:${t.task_id}`;
    if (seen.has(ref)) continue;
    const touch = await storage.touches.get(r.touch.touch_id);
    if (!touch || (touch.status !== "sent" && touch.status !== "bounced")) continue;
    const card = await storage.decisions.open({
      type: SAMPLE_CARD_TYPE,
      source_ref: ref,
      summary: `Sample review: an email ${r.touch.opportunity_id} sent without your card (${r.autonomy.rung}). Was it right?`,
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        { key: SAMPLE_OK, label: "Looks right", effect: "Counts as a passed sample." },
        {
          key: SAMPLE_PROBLEM,
          label: "Something's wrong",
          effect:
            "Counts as a failed sample; below 85% passed, the send node drops back to drafts on the next tick.",
        },
        { key: SAMPLE_SKIP, label: "Skip", effect: "Not counted either way." },
      ],
      recommended: SAMPLE_SKIP,
      safe_default: SAMPLE_SKIP,
      deadline: new Date(o.now.getTime() + hours * 3_600_000).toISOString(),
      context: {
        kind: SAMPLE_CARD_TYPE,
        opportunity_id: r.touch.opportunity_id,
        version: r.touch.version,
        touch_id: r.touch.touch_id,
        task_id: t.task_id,
        rung: r.autonomy.rung,
        sent_at: touch.sent_at,
        email: {
          from: `${o.cfg.sender.name} <${o.cfg.sender.from_email}>`,
          to: r.recipient?.email ?? null,
          subject: r.draft.subject,
          // Exactly what send_email sent: the draft plus the sender's footer.
          body: composeEmail(r.draft.body, o.cfg),
        },
        comply_pack: r.comply_report?.pack ?? null,
        facts: (r.company_brief?.facts ?? []).map((f) => f.statement),
      },
      synthetic: t.synthetic === true,
    });
    seen.add(ref);
    out.push(card);
  }
  return out;
}

/** A failed sample raises an alert at once; the ladder reads every answer on its next tick. */
export async function applySampleAnswer(
  storage: Storage,
  x: DecisionRow,
  option: string,
  o: { defaulted: boolean },
): Promise<void> {
  if (o.defaulted || option !== SAMPLE_PROBLEM) return;
  const ctx = x.context as { opportunity_id: string; touch_id: string; task_id: string };
  await storage.alerts.raise(
    "sample_review_failed",
    `${ctx.opportunity_id}: Archie flagged an email sent without his card (task ${ctx.task_id}).`,
    { opportunity_id: ctx.opportunity_id, touch_id: ctx.touch_id, synthetic: x.synthetic },
  );
}
