import {
  type DecisionsConfig,
  type InfraConfig,
  nightSafeDeadline,
  loadTelegramConfig as tcfg,
} from "@ae/config";
import type { PlanCampaign } from "@ae/contracts";
import { assertAgentMay, rollingSince, telegramMayDecide } from "@ae/guardrails";
import type { DecisionOption, DecisionRow, Storage } from "@ae/storage";
import { defaultContext, resolveConflict, type VerificationContext } from "@ae/verification";
import { applyAllocationAnswer } from "./allocation.ts";
import { promotePlaybook } from "./autonomy.ts";
import { BACKFILL } from "./backfill.ts";
import { type SpendTier, setSpendTier } from "./budget.ts";
import { contactStatus } from "./contact.ts";
import { K } from "./controls.ts";
import { estimatePaid } from "./ev.ts";
import {
  applyBoardOption,
  applyIdeaBudgetOption,
  applyIdeaOption,
  parseCardRef,
} from "./idea-cards.ts";
import { applyLadderAnswer } from "./ladder-job.ts";
import { recordOutcome } from "./ledger.ts";
import { isOfferReplyTask, OFFER_REPLY_OPTIONS } from "./offer-reply.ts";
import { applyContractAnswer } from "./opportunity-contract.ts";
import {
  applyDraftCard,
  DRAFT_CARD_TYPE,
  DRAFT_OPTIONS,
  draftCardContext,
  isOpportunityDraftTask,
} from "./opportunity-draft.ts";
import { applyHeldAnswer, applyPlanAnswer } from "./outbound-plan.ts";
import { openCampaignTickets, openResearchTicket } from "./outbound-tickets.ts";
import { settleUnknownSend } from "./outreach.ts";
import { applyGraphPlanOption, parsePlanRef } from "./plans.ts";
import { decidePrintBatch } from "./playbooks/sme_letter.ts";
import { applyPostmasterAnswer } from "./postmaster.ts";
import { applyPromotionOption } from "./promotion.ts";
import { runwayFigures } from "./runway.ts";
import { applySampleAnswer } from "./spot-check.ts";
import { applyTicketBudget, onDecisionClosed, syncIdeaTickets } from "./tickets.ts";
import type { WorkflowPort } from "./workflow.ts";

/**
 * The Needs-you queue (v3 rules 18–19). Everything that needs Archie is a decision with options, a
 * recommended option, a SAFE DEFAULT (spends nothing, sends nothing) and a deadline. Archie's choice
 * goes through ONE path (`decide`), which writes exactly one owner approval and then applies the option.
 * A deadline that passes applies the safe default directly: no owner approval and no approval-history row
 * is written, and the decision is recorded as "defaulted". This file is the only creator of owner
 * approvals (a test enforces it).
 */
const ideaDeps = (d: DecisionDeps) => ({
  storage: d.storage,
  cfg: d.cfg,
  ...(d.workflows ? { workflows: d.workflows } : {}),
  ...(d.now ? { now: d.now } : {}),
});

export interface DecisionDeps {
  storage: Storage;
  cfg: InfraConfig;
  dcfg: DecisionsConfig;
  /** Applies a draft decision in the runner (local). Absent on Workers: the runner applies it next tick. */
  decideTask?: (
    taskId: string,
    d: "approve" | "edit" | "reject",
    text: string | null,
    o?: { defaulted?: boolean },
  ) => Promise<unknown>;
  workflows?: WorkflowPort;
  vctx?: VerificationContext;
  now?: () => Date;
}

const opt = (key: string, label: string, effect: string): DecisionOption => ({
  key,
  label,
  effect,
});
const deadline = (d: DecisionDeps, type: string) =>
  nightSafeDeadline(
    new Date(
      (d.now?.() ?? new Date()).getTime() + (d.dcfg.deadline_hours[type] ?? 168) * 3_600_000,
    ).toISOString(),
    d.dcfg.night_deadlines,
  );

/**
 * Core build Phase 3 (Archie's decision T3): the deadline that really applies. A deadline that falls
 * between 22:00 and 07:00 London moves to 09:00 London that morning. Decisions opened here already store
 * the moved deadline; this also covers the ones other modules open, and any opened before this rule.
 */
export const effectiveDeadline = (
  d: Pick<DecisionDeps, "dcfg">,
  x: Pick<DecisionRow, "deadline">,
) => nightSafeDeadline(x.deadline, d.dcfg.night_deadlines);

// ---- Sources → open decisions (idempotent: one open decision per type + source).

export async function syncDecisions(d: DecisionDeps): Promise<number> {
  const { storage, cfg } = d;
  let opened = 0;
  const open = async (x: Parameters<Storage["decisions"]["open"]>[0]) => {
    const before = await storage.decisions.openFor(x.type, x.source_ref);
    if (!before) {
      await storage.decisions.open(x);
      opened++;
    }
  };
  const fyv = cfg.measurement.priors.first_year_value_gbp;
  const name = async (id: string) => (await storage.entities.get(id))?.name ?? id;

  // Leads (actionable modules, not blocked by the contact cooldown), best first, capped.
  const leads = (await storage.opportunities.list({ status: "proposed", limit: 5000 }))
    .filter((o) => cfg.playbook_for_module[o.module])
    .sort((a, b) => b.expected_value_gbp - a.expected_value_gbp);
  let n = 0;
  for (const o of leads) {
    if (n >= d.dcfg.max_open_leads) break;
    if (await contactStatus(storage, cfg, o.entity_id)) continue;
    n++;
    await open({
      type: "lead",
      source_ref: `opportunity:${o.opportunity_id}`,
      summary: `Lead: ${await name(o.entity_id)} (score ${o.score.toFixed(2)})`,
      money_at_stake_gbp: o.expected_value_gbp,
      money_kind: "estimated",
      options: [
        opt(
          "approve",
          "Approve",
          "drafts an email or letter for your review (nothing is sent yet)",
        ),
        opt("skip", "Skip", "no contact"),
      ],
      recommended: "approve",
      safe_default: "skip",
      deadline: deadline(d, "lead"),
      context: {
        entity_id: o.entity_id,
        module: o.module,
        rationale: o.rationale,
        explore: o.explore,
      },
      synthetic: false,
    });
  }

  // Drafts waiting for review (emails and replies; letters go by print batch, claims by workflow).
  for (const t of await storage.tasks.list({ status: "awaiting_approval", limit: 500 })) {
    if (t.playbook === "sme_letter" || t.playbook === "claim_site") continue;
    const entity = t.source_ref.match(/:entity:([A-Z0-9]{8})$/)?.[1] ?? "";
    const st = t.state as {
      awaiting?: { kind: string; item: unknown };
      outputs?: { company_brief?: unknown; triage?: unknown };
    };
    const est = await estimatePaid(storage, cfg, t.playbook);
    if (isOpportunityDraftTask(t)) {
      // v4 Phase 4b: a compiled opportunity graph waiting at its approval node.
      const ctx = draftCardContext(t, cfg);
      await open({
        type: DRAFT_CARD_TYPE,
        source_ref: `task:${t.task_id}`,
        summary: `${isOfferReplyTask(t) ? "Reply with checkout link" : "Email draft"} for ${ctx.entity_id ? await name(ctx.entity_id) : "a company"} (${ctx.opportunity?.opportunity_id ?? "opportunity"})`,
        money_at_stake_gbp: Number((est.p_paid * fyv).toFixed(2)),
        money_kind: "estimated",
        options: isOfferReplyTask(t) ? OFFER_REPLY_OPTIONS : DRAFT_OPTIONS,
        recommended: isOfferReplyTask(t) || ctx.comply?.allow ? "approve" : "reject",
        safe_default: "reject",
        deadline: deadline(d, DRAFT_CARD_TYPE),
        context: ctx,
        synthetic: t.synthetic,
      });
      continue;
    }
    await open({
      type: "draft",
      source_ref: `task:${t.task_id}`,
      // Blind (rule 22): nothing here says how the task was created.
      summary: `${t.playbook === "post_reply" ? "Reply" : "Email"} draft for ${await name(entity)}`,
      money_at_stake_gbp: Number(
        ((t.playbook === "post_reply" ? est.p_close : est.p_paid) * fyv).toFixed(2),
      ),
      money_kind: "estimated",
      options: [
        opt("approve", "Approve", "sends it (as a dry run while the kill switch is on)"),
        opt("reject", "Reject", "nothing is sent"),
      ],
      recommended: st.awaiting?.kind === "check_failed" ? "reject" : "approve",
      safe_default: "reject",
      deadline: deadline(d, "draft"),
      context: {
        task_id: t.task_id,
        entity_id: entity,
        playbook: t.playbook,
        awaiting: st.awaiting ?? null,
        brief: st.outputs?.company_brief ?? null,
        cost_gbp: t.cost_gbp,
        // Departments step 3: a reply draft's lesson topic (Archie's "No, here's why" on this card is
        // loaded by the next reply run on the same kind of reply).
        ...(t.playbook === "post_reply" ? { topics: replyDraftTopics(st.outputs?.triage) } : {}),
      },
      synthetic: t.synthetic,
    });
  }

  // Print batches.
  for (const b of (await storage.printBatches.list(20)).filter((x) => x.status === "pending")) {
    const letters = await storage.letters.list({ batchId: b.id, limit: 1000 });
    const est = await estimatePaid(storage, cfg, "sme_letter");
    const cost = cfg.letters.print_cost_gbp + cfg.letters.postage_gbp;
    await open({
      type: "print_batch",
      source_ref: `batch:${b.id}`,
      summary: `Print batch ${b.week}: ${letters.length} letters (£${(letters.length * cost).toFixed(2)} to print and post)`,
      money_at_stake_gbp: Number((letters.length * est.p_paid * fyv).toFixed(2)),
      money_kind: "estimated",
      options: [
        opt(
          "approve",
          "Approve batch",
          "you print and post it; demo pages go live when external actions are on",
        ),
        opt("reject", "Reject batch", "nothing is printed"),
      ],
      recommended: "approve",
      safe_default: "reject",
      deadline: deadline(d, "print_batch"),
      context: {
        batch_id: b.id,
        letters: letters.map((l) => ({
          task_id: l.task_id,
          company: l.company_name,
          flags: l.flags,
        })),
        flagged: letters.filter((l) => l.flags.length).length,
      },
      synthetic: letters.some((l) => (l as unknown as { synthetic?: boolean }).synthetic),
    });
  }

  // Claimed sites ready to publish.
  for (const c of (await storage.siteClaims.list({ includeSynthetic: true, limit: 500 })).filter(
    (x) => x.status === "awaiting_publish",
  ))
    await open({
      type: "claim_publish",
      source_ref: `claim:${c.id}`,
      summary: `Publish the site for ${await name(c.entity_id)}`,
      money_at_stake_gbp: Number((c.setup_fee_gbp + 12 * c.monthly_gbp).toFixed(2)),
      money_kind: "real",
      options: [
        opt("publish", "Approve and publish", "the site goes live on its sample address"),
        opt(
          "not_yet",
          "Not yet",
          "nothing is published; fulfilment stops and the claim needs a fresh look",
        ),
      ],
      recommended: "publish",
      safe_default: "not_yet",
      deadline: deadline(d, "claim_publish"),
      context: { claim_id: c.id, details: c.details },
      synthetic: c.synthetic,
    });

  // External actions with an unknown outcome (never repeated until settled), once they're past the
  // grace period (a call still in flight isn't stuck). Never re-sent automatically: the safe default
  // leaves it blocked.
  const graceMs = d.dcfg.uncertain_effect_grace_minutes * 60_000;
  const cutoff = new Date((d.now?.() ?? new Date()).getTime() - graceMs).toISOString();
  for (const e of await storage.effects.unresolved(100, { startedBefore: cutoff })) {
    const a = (e.args ?? {}) as { recipients?: string[]; entity_id?: string };
    const reported = (e.result ?? {}) as { provider_id?: string };
    const isSend = e.tool === "send_email";
    const recipient = a.recipients?.join(", ") ?? null;
    const company = a.entity_id ? `${await name(a.entity_id)} (${a.entity_id})` : null;
    const when = e.started_at.slice(0, 16).replace("T", " ");
    await open({
      type: "uncertain_effect",
      source_ref: `effect:${e.key}`,
      summary: isSend
        ? `Did the email to ${recipient ?? "?"}${company ? ` at ${company}` : ""} go out? ${when} UTC${reported.provider_id ? `, provider id ${reported.provider_id}` : ", no provider id"}${e.dry_run ? " (dry run)" : ""}`
        : `Did "${e.tool}" happen? (task ${e.task_id.slice(0, 8)}, ${when} UTC)`,
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: isSend
        ? [
            opt(
              "happened",
              "Mark as sent",
              "writes the missing outbox row and outcome; the email is never sent again",
            ),
            opt("did_not_happen", "Mark as not sent", "the task is queued again and may send once"),
            opt("leave", "Leave it", "stays blocked; never sent again"),
          ]
        : [
            opt("happened", "It happened", "recorded as done; never repeated"),
            opt("did_not_happen", "It didn't happen", "the task is queued again and may try once"),
            opt("leave", "Leave it", "stays blocked; never repeated"),
          ],
      // A provider message id means the provider accepted it; without one, nobody can tell.
      recommended: reported.provider_id ? "happened" : "leave",
      safe_default: "leave",
      deadline: deadline(d, "uncertain_effect"),
      context: {
        key: e.key,
        tool: e.tool,
        task_id: e.task_id,
        recipient,
        entity_id: a.entity_id ?? null,
        provider_id: reported.provider_id ?? null,
        dry_run: e.dry_run,
        error: e.error,
        started_at: e.started_at,
      },
      synthetic: false,
    });
  }

  // Failed jobs set aside.
  for (const x of await storage.deadLetters.list({ open: true, limit: 50 }))
    await open({
      type: "dead_letter",
      source_ref: `dead_letter:${x.id}`,
      summary: `A ${(x.body as { kind?: string })?.kind ?? "job"} failed ${x.attempts} times`,
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [opt("set_aside", "Dealt with", "removed from the list")],
      recommended: "set_aside",
      safe_default: "set_aside",
      deadline: deadline(d, "dead_letter"),
      context: { error: x.error, body: x.body },
      synthetic: false,
    });

  // Fact conflicts and quarantined matches.
  for (const f of (await storage.facts.listCurrent({ status: "conflict", limit: 50, offset: 0 }))
    .rows) {
    const values: unknown[] = [];
    for (const cid of [...f.supporting_claims, ...f.conflicting_claims]) {
      const cl = await storage.claims.get(cid);
      if (cl && !values.some((v) => JSON.stringify(v) === JSON.stringify(cl.value)))
        values.push(cl.value);
    }
    await open({
      type: "data_conflict",
      source_ref: `fact:${f.entity_id}:${f.field}`,
      summary: `Conflicting ${f.field.replace(/_/g, " ")} for ${await name(f.entity_id)}`,
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        ...values
          .slice(0, 5)
          .map((v, i) =>
            opt(
              `value_${i}`,
              `Use ${JSON.stringify(v).slice(0, 60)}`,
              "recorded as a human-verified claim",
            ),
          ),
        opt("leave", "Leave as conflict", "nothing changes"),
      ],
      recommended: "leave",
      safe_default: "leave",
      deadline: deadline(d, "data_conflict"),
      context: { entity_id: f.entity_id, field: f.field, values: values.slice(0, 5) },
      synthetic: false,
    });
  }
  for (const q of await storage.quarantine.listOpen(50))
    await open({
      type: "quarantine",
      source_ref: `quarantine:${q.id}`,
      summary: `Unmatched record from ${q.source}: ${q.raw_ref}`,
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        opt("not_a_match", "Not a match", "dropped"),
        opt("leave", "Leave it", "stays in quarantine"),
      ],
      recommended: "not_a_match",
      safe_default: "leave",
      deadline: deadline(d, "quarantine"),
      context: { reason: q.reason },
      synthetic: false,
    });

  // Keys a provider refused (v3 rule 20): only the dependants are paused until this is settled.
  for (const k of await storage.keyRegistry.failing())
    await open({
      type: "key_failing",
      source_ref: `key:${k.name}`,
      summary: `The ${k.name} key was refused; ${k.used_by.length} playbook(s) paused`,
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        opt(
          "keep_paused",
          "Keep them paused",
          "nothing runs that needs this key; save a new key to resume",
        ),
        opt(
          "retry",
          "Try the same key again",
          "the paused playbooks resume; a new refusal pauses them again",
        ),
      ],
      recommended: "keep_paused",
      safe_default: "keep_paused",
      deadline: deadline(d, "key_failing"),
      context: { key: k.name, error: k.last_error, paused: k.used_by, since: k.last_used_at },
      synthetic: false,
    });

  opened += await lowRunway(d);
  await supersedeStale(d);
  // Core build Phase 1: every live idea card has one open ticket that follows it.
  await syncIdeaTickets(d);
  return opened;
}

/**
 * Low runway (cockpit U3): when runway (packages/infra/src/runway.ts) falls below
 * `low_runway_days`, ONE "Top up or pause" decision opens. Its safe default pauses the task queue, which
 * spends nothing (rule 19). It belongs to the latest pool event: once raised (whatever Archie chose, or
 * if it defaulted) it is never raised again until another top-up or adjustment is recorded.
 */
export async function lowRunway(d: DecisionDeps): Promise<number> {
  const { storage } = d;
  const r = await runwayFigures(storage, d.now?.() ?? new Date());
  if (!r.recorded || r.days === null || r.days >= d.dcfg.low_runway_days || !r.last_event_id)
    return 0;
  const source_ref = `runway:${r.last_event_id}`;
  const earlier = (await storage.decisions.list({ type: "top_up_or_pause", limit: 1000 })).some(
    (x) => x.source_ref === source_ref,
  );
  if (earlier) return 0;
  await storage.decisions.open({
    type: "top_up_or_pause",
    source_ref,
    summary: `Runway is ${r.days} days (below ${d.dcfg.low_runway_days}): top up the agent pool or pause`,
    money_at_stake_gbp: r.balance ?? 0,
    money_kind: "real",
    options: [
      opt(
        "keep_running",
        "Keep running, I'll top up",
        "agents keep working; record the top-up in Controls → Agent pool",
      ),
      opt("pause", "Pause the task queue", "no new work starts, so nothing more is spent"),
    ],
    recommended: "keep_running",
    safe_default: "pause",
    deadline: deadline(d, "top_up_or_pause"),
    context: {
      runway_days: r.days,
      balance_gbp: r.balance,
      avg_live_spend_7d_gbp: r.avg7,
      top_up_by: r.top_up_by,
      threshold_days: d.dcfg.low_runway_days,
      drill: "/controls?section=pool",
    },
    synthetic: false,
  });
  return 1;
}

/** Open decisions whose source no longer needs Archie (e.g. a task that moved on) are closed. */
async function supersedeStale(d: DecisionDeps) {
  const { storage } = d;
  for (const x of await storage.decisions.list({ status: "open", limit: 1000 })) {
    const [kind, id] = [
      x.source_ref.split(":")[0],
      x.source_ref.slice(x.source_ref.indexOf(":") + 1),
    ];
    let live = true;
    if (kind === "task") live = (await storage.tasks.get(id))?.status === "awaiting_approval";
    else if (kind === "opportunity")
      live = (await storage.opportunities.get(id))?.status === "proposed";
    else if (kind === "batch") live = (await storage.printBatches.get(id))?.status === "pending";
    else if (kind === "claim")
      live = (await storage.siteClaims.get(id))?.status === "awaiting_publish";
    else if (kind === "effect")
      live = ["started", "unknown"].includes((await storage.effects.get(id))?.status ?? "");
    else if (kind === "key") live = (await storage.keyRegistry.get(id))?.status === "failing";
    else if (kind === "graph") {
      const { graph_id, version } = parsePlanRef(x.source_ref);
      live = (await storage.graphSpecs.get(graph_id, version))?.status === "ready";
    } else if (kind === "reply_review") {
      // Review M2: classified automatically on a later retry: the card has nothing left to ask (the
      // contact stays suppressed either way).
      live = !(await storage.replies.known([id])).has(id);
    } else if (kind === "card") {
      const { card_id, version } = parseCardRef(x.source_ref);
      const st = (await storage.ideaCards.get(card_id, version))?.status;
      live = x.type === "idea" ? st === "proposed" : st === "budget_pending" || st === "succeeded";
    }
    if (!live)
      await storage.decisions.close(x.id, {
        status: "superseded",
        chosen_option: null,
        decided_by: "system",
      });
  }
}

// ---- Deciding: the one path for Archie, and the safe default on expiry.

export class DecisionError extends Error {}

/**
 * Archie decides. Writes ONE owner approval (the record of Archie's choice), closes the decision, then applies
 * the option. `payload` carries an edited draft text or letters to leave out of a batch.
 */
export async function decide(
  d: DecisionDeps,
  id: string,
  option: string,
  by: string,
  payload: { edited_text?: string | null; exclude?: string[]; reason?: string | null } = {},
  /** Where Archie answered (core build Phase 1). The dashboard is the default; Telegram comes in Phase 3. */
  via: { channel?: "dashboard" | "telegram"; comment?: string | null } = {},
): Promise<DecisionRow> {
  // Phase 5 deny-list: the watcher and the fixer never decide anything (checked before any read).
  assertAgentMay(by, "decide");
  const x = await d.storage.decisions.get(id);
  if (!x) throw new DecisionError("not_found");
  if (x.status !== "open") throw new DecisionError(`already_${x.status}`);
  if (!x.options.some((o) => o.key === option)) throw new DecisionError("unknown_option");
  let telegramHeld = false;
  if (via.channel === "telegram") {
    // Core build Phase 3 (Archie's decision T1): Telegram may only say no, approve small spends and
    // approve later batches of a campaign that is already sending. Enforced here, on the one decisions
    // path, so no route or job can get round it. Telegram carries no edits (no typed payloads).
    if (payload.edited_text != null || (payload.exclude?.length ?? 0) > 0)
      throw new DecisionError("telegram_refused: edits can only be made on the dashboard");
    const now = new Date();
    const v = await telegramMayDecide(d.storage, x, option, tcfg(), now);
    if (!v.ok) throw new DecisionError(`telegram_refused: ${v.reason}`);
    // Follow-up 3: record the approval against the rolling total in one compare-and-set, so two taps
    // at once can't both fit under the cap. Saying no records nothing.
    if (v.class !== "no") {
      const roll = tcfg().rolling_24h;
      const held = await d.storage.telegram.approvals.reserve({
        decision_id: x.id,
        option,
        class: v.class === "send" ? "send" : "spend",
        amount_gbp: v.amount_gbp,
        at: now.toISOString(),
        since: rollingSince(now, tcfg()),
        max_gbp: roll.max_gbp,
      });
      if (!held)
        throw new DecisionError(
          `telegram_refused: this would pass the £${roll.max_gbp.toFixed(2)} Telegram total for ${roll.window_hours} hours: approve it on the dashboard`,
        );
      telegramHeld = true;
    }
  }
  const approvalId = await d.storage.ownerApprovals.add({
    kind: "decision",
    subject: x.source_ref,
    value: { decision_id: x.id, type: x.type, option, payload },
    approved_by: by,
    note: null,
    decision_id: x.id,
  });
  if (
    !(await d.storage.decisions.close(x.id, {
      status: "decided",
      chosen_option: option,
      decided_by: by,
      approval_id: approvalId,
      channel: via.channel ?? "dashboard",
      comment: via.comment ?? payload.reason ?? null,
    }))
  ) {
    // Someone decided it first: this Telegram approval didn't happen, so it doesn't count.
    if (telegramHeld) await d.storage.telegram.approvals.release(x.id);
    throw new DecisionError("already_decided");
  }
  try {
    await apply(d, x, option, { approvalId, payload, defaulted: false, by });
  } catch (e) {
    await d.storage.decisions.setError(x.id, (e as Error).message);
    throw e;
  }
  const closed = (await d.storage.decisions.get(x.id)) as DecisionRow;
  // Tickets waiting on this decision move only after its effect applied (core build Phase 1).
  await onDecisionClosed(d, closed, option, { defaulted: false, approval_id: approvalId, by });
  return closed;
}

/** Deadlines that have passed take their safe default. Never an owner approval; recorded as "defaulted". */
export async function expireDecisions(d: DecisionDeps): Promise<number> {
  const now = (d.now?.() ?? new Date()).toISOString();
  let n = 0;
  for (const x of await d.storage.decisions.expired(now)) {
    // T3: never default in the night; the moved deadline (09:00 London) is the one that counts.
    if (effectiveDeadline(d, x) > now) continue;
    if (
      !(await d.storage.decisions.close(x.id, {
        status: "defaulted",
        chosen_option: x.safe_default,
        decided_by: "default",
      }))
    )
      continue;
    try {
      await apply(d, x, x.safe_default, { approvalId: null, payload: {}, defaulted: true });
      // A defaulted decision never approves a ticket (rule 19): it goes back to proposed or is cancelled.
      await onDecisionClosed(d, x, x.safe_default, {
        defaulted: true,
        approval_id: null,
        by: "default",
      });
    } catch (e) {
      await d.storage.decisions.setError(x.id, (e as Error).message);
    }
    n++;
  }
  return n;
}

/** What Archie can ask for on the dashboard; each opens a decision they then decide like any other. */
export type DashboardRequest = {
  type: "spend_tier" | "autonomy" | "board" | "pool_topup" | "icp_research";
  source_ref: string;
  summary: string;
  /** The option the dashboard will choose (shown as the recommendation). */
  option: string;
  options: DecisionOption[];
  money_at_stake_gbp?: number;
  context?: unknown;
};

/** The lesson topic of a reply draft: `reply:<triage>` (interested, question, price, not_now, complaint). */
export function replyDraftTopics(triage: unknown): string[] {
  const t = (triage as { triage?: unknown } | null | undefined)?.triage;
  return typeof t === "string" && /^[a-z_]{1,30}$/.test(t) ? [`reply:${t}`] : [];
}

/**
 * Opens a decision for something Archie asked for on the dashboard (raise a spend tier, promote, pin or
 * kill on the Board, record a pool top-up). It does NOT decide: the dashboard then calls
 * /api/decisions/:id/decide, the one recorded-approval path (rule 18). The safe default is the "keep" or
 * "cancel" option, so an unanswered request changes nothing.
 */
export async function openRequest(d: DecisionDeps, r: DashboardRequest): Promise<DecisionRow> {
  const already = await d.storage.decisions.openFor(r.type, r.source_ref);
  if (already) return already;
  return d.storage.decisions.open({
    type: r.type,
    source_ref: r.source_ref,
    summary: r.summary,
    money_at_stake_gbp: r.money_at_stake_gbp ?? 0,
    money_kind: r.money_at_stake_gbp ? "real" : "none",
    options: r.options,
    recommended: r.option,
    safe_default:
      r.options.find((o) => o.key.startsWith("keep") || o.key === "cancel")?.key ??
      (r.options.at(-1) as DecisionOption).key,
    deadline: deadline(d, r.type),
    context: r.context ?? null,
    synthetic: false,
  });
}

/** Opens and decides at once: kept for the older server routes and the gates. */
export async function requestAndDecide(
  d: DecisionDeps,
  r: Omit<DashboardRequest, "type"> & { type: "spend_tier" | "autonomy" | "board" },
  by: string,
) {
  const x = await openRequest(d, r);
  return decide(d, x.id, r.option, by);
}

/**
 * Review fix 8 (2026-12-14): decision options that resume sending, raise a cap or top up the pool. The
 * watcher and the fixer can never choose them: apply() checks this before any effect, as well as
 * decide()'s own "decide" check, so a new route into apply() can't skip it.
 */
export const AGENT_DENIED_OPTIONS: Readonly<
  Record<
    string,
    Readonly<Record<string, "send_resume" | "cap_raise" | "pool_topup" | "campaign_launch">>
  >
> = {
  breaker: { resume: "send_resume" },
  postmaster_spam_rate: { resume: "send_resume", under: "send_resume", no_data: "send_resume" },
  key_failing: { retry: "send_resume" },
  budget_split: { apply: "cap_raise" },
  ticket_budget: { top_up: "cap_raise" },
  spend_tier: { raise: "cap_raise" },
  top_up_or_pause: { keep_running: "cap_raise" },
  pool_topup: { record: "pool_topup" },
  provider_campaign_launch: { launch: "campaign_launch" },
};

async function apply(
  d: DecisionDeps,
  x: DecisionRow,
  option: string,
  o: {
    approvalId: string | null;
    payload: { edited_text?: string | null; exclude?: string[]; reason?: string | null };
    defaulted: boolean;
    by?: string;
  },
) {
  const denied = AGENT_DENIED_OPTIONS[x.type]?.[option];
  if (denied) assertAgentMay(o.by, denied);
  const { storage, cfg } = d;
  const id = x.source_ref.slice(x.source_ref.indexOf(":") + 1);
  switch (x.type) {
    case "lead":
      await storage.opportunities.setStatus(id, option === "approve" ? "approved" : "rejected");
      return;
    case "draft": {
      if (o.defaulted) {
        // Not Archie's rejection: cancel without writing to the approval history (rule 19).
        await storage.tasks.update(id, {
          status: "cancelled",
          error: "defaulted: no decision before the deadline",
        });
        return;
      }
      const edited = o.payload.edited_text ?? null;
      const choice = option === "reject" ? "reject" : edited ? "edit" : "approve";
      if (d.decideTask) await d.decideTask(id, choice, edited);
      else {
        const t = await storage.tasks.get(id);
        if (t?.status === "awaiting_approval")
          await storage.tasks.update(id, {
            state: {
              ...t.state,
              pending_decision: {
                decision: choice,
                edited_text: edited,
                at: new Date().toISOString(),
              },
            },
          });
      }
      return;
    }
    case "print_batch": {
      if (o.defaulted) {
        const letters = await storage.letters.list({ batchId: id, limit: 1000 });
        await storage.letters.setStatus(
          letters.map((l) => l.task_id),
          "rejected",
        );
        for (const l of letters)
          await storage.tasks.update(l.task_id, {
            status: "cancelled",
            error: "defaulted: batch not approved in time",
          });
        await storage.printBatches.decide(id, "rejected");
        return;
      }
      const decision = option === "approve" ? "approve" : "reject";
      const r = await decidePrintBatch(
        storage,
        cfg,
        id,
        decision,
        o.payload.exclude ?? [],
        async (taskId, dd) => {
          if (d.decideTask) return d.decideTask(taskId, dd, null);
          const t = await storage.tasks.get(taskId);
          if (t?.status === "awaiting_approval")
            await storage.tasks.update(taskId, {
              state: {
                ...t.state,
                pending_decision: { decision: dd, edited_text: null, at: new Date().toISOString() },
              },
            });
        },
      );
      if (decision === "approve")
        for (const l of await storage.letters.list({
          batchId: id,
          status: "approved",
          limit: 1000,
        }))
          await recordOutcome(storage, cfg, {
            event: "sent",
            entity_id: l.entity_id,
            task: await storage.tasks.get(l.task_id),
            source: "letters",
            dedupe_key: `sent:letter:${l.task_id}`,
            dry_run: !r.demo_links_live,
          });
      return;
    }
    case "claim_publish": {
      const claim = await storage.siteClaims.get(id);
      if (!claim?.workflow_id || !d.workflows) throw new Error("no workflow to tell");
      await d.workflows.sendEvent(claim.workflow_id, "publish_decision", {
        approve: option === "publish",
        ...(o.defaulted ? { defaulted: true } : {}),
      });
      return;
    }
    case "uncertain_effect": {
      const e = await storage.effects.get(id);
      if (!e || option === "leave" || o.defaulted) return;
      if (option === "happened") {
        // A send: write what the failed batch didn't (outbox row, outcome, follow-up) with the effect
        // settled, in one batch. The provider is not called.
        if (e.tool === "send_email") await settleUnknownSend(storage, d.cfg, e);
        else
          await storage.effects.finish(e.key, "done", e.result, "settled by Archie: it happened");
        return;
      }
      // Didn't happen: the step may try once more, so a task that failed on it is queued again.
      await storage.unit(async (s) => {
        await s.effects.finish(
          e.key,
          "not_happened",
          e.result,
          "settled by Archie: it did not happen",
        );
        const t = await storage.tasks.get(e.task_id);
        if (t && (t.status === "failed" || t.status === "running"))
          await s.tasks.update(t.task_id, { status: "queued", error: null });
      });
      return;
    }
    case "dead_letter":
      await storage.deadLetters.resolve(id);
      return;
    case "data_conflict": {
      if (option === "leave") return;
      const values = (x.context as { values: unknown[] }).values;
      const v = values[Number(option.replace("value_", ""))];
      const [entity, field] = id.split(":") as [string, string];
      await resolveConflict(storage, d.vctx ?? defaultContext(), entity, field, v as never);
      return;
    }
    case "quarantine":
      if (option === "not_a_match") await storage.quarantine.resolve(id, null);
      return;
    case "spend_tier": {
      // source_ref "spend_tier:<playbook>:<tier>"; only "raise" changes anything.
      if (o.defaulted || option !== "raise") return;
      const [playbook, tier] = id.split(":") as [string, SpendTier];
      // A card can ask for a temporary raise (Phase 8 mapping): it reverts when the phase ends.
      const temp = (
        x.context as { temporary?: { until_phase: string; backstop_days: number } } | null
      )?.temporary;
      await setSpendTier(storage, playbook, tier, {
        approvalId: o.approvalId as string,
        by: x.decided_by ?? "archie",
        ...(temp
          ? {
              temporary: {
                until_phase: temp.until_phase,
                backstop_days: temp.backstop_days,
                at: d.now?.() ?? new Date(),
              },
            }
          : {}),
      });
      return;
    }
    case "autonomy": {
      // source_ref "autonomy:<playbook>"; context.base = the playbook's own level.
      if (o.defaulted || option !== "promote") return;
      const base = ((x.context as { base?: string } | null)?.base ?? "L0") as "L0";
      await promotePlaybook(storage, id, base, cfg, "archie (dashboard)", o.approvalId as string);
      return;
    }
    case "key_failing":
      // Only "retry" changes anything; it never touches the key's value.
      if (option === "retry" && !o.defaulted)
        await storage.keyRegistry.put(id, {
          status: "set",
          last_error: null,
          updated_by: "archie (retry)",
        });
      return;
    case "idea":
      // source_ref "card:<card_id>@<version>". Fail's reason goes to the decision log, never the ledger.
      await applyIdeaOption(ideaDeps(d), x.source_ref, option, {
        approvalId: o.approvalId,
        reason: o.payload.reason ?? null,
        by: o.by ?? "default",
        defaulted: o.defaulted,
        decisionId: x.id,
      });
      return;
    case "idea_budget":
      await applyIdeaBudgetOption(ideaDeps(d), x.source_ref, option, {
        approvalId: o.approvalId,
        defaulted: o.defaulted,
      });
      return;
    case "graph_plan":
      // source_ref "graph:<graph_id>@<version>". Edit/reject text → decision log (never the ledger).
      await applyGraphPlanOption(storage, x.source_ref, option, {
        by: o.by ?? "default",
        text: o.payload.reason ?? o.payload.edited_text ?? null,
        defaulted: o.defaulted,
        decisionId: x.id,
        ...(d.now ? { now: d.now() } : {}),
      });
      return;
    case "promotion":
      // source_ref "shape:<fingerprint>". Only Archie's recorded approval promotes (never a default).
      await applyPromotionOption(
        storage,
        x.source_ref,
        o.defaulted ? "not_now" : option,
        o.approvalId,
      );
      return;
    case "board":
      if (!o.defaulted) await applyBoardOption(ideaDeps(d), x.source_ref, option, o.by ?? "archie");
      return;
    case "pool_topup": {
      // source_ref "pool:<request id>"; context.amount_gbp. Only Archie's "record" writes the top-up,
      // carrying his approval id; a default or "cancel" records nothing.
      if (o.defaulted || option !== "record") return;
      const c = x.context as { amount_gbp: number; note?: string | null };
      await storage.poolEvents.add({
        event_id: `pool-${x.id}`,
        at: (d.now?.() ?? new Date()).toISOString(),
        kind: "topup",
        amount_gbp: c.amount_gbp,
        approval_id: o.approvalId,
        by: o.by ?? x.decided_by ?? "archie",
        note: c.note ?? null,
      });
      return;
    }
    case "breaker": {
      // source_ref "breaker:<trip_id>". Only Archie's recorded "resume" resumes; a default stays paused.
      if (option !== "resume" || o.defaulted || !o.approvalId) return;
      const trip = await storage.guardrails.breakers.get(id);
      if (trip?.status !== "open") return;
      if (trip.opportunity_id || trip.source_id)
        // Fail closed: an opportunity or source is resumed from its own screen, not from here.
        throw new Error(
          `resume ${trip.opportunity_id ? `opportunity ${trip.opportunity_id}` : `source ${trip.source_id}`} from its own screen; it stays paused`,
        );
      for (const i of await storage.guardrails.inboxes.list())
        if (i.inbox_id === trip.inbox_id || (trip.domain && i.domain === trip.domain))
          // The send path recomputes the day's limit from warm-up; a resumed inbox restarts under it.
          await storage.guardrails.inboxes.setHealth(i.inbox_id, "ok", 0);
      await storage.guardrails.breakers.resolve(id, (d.now?.() ?? new Date()).toISOString());
      return;
    }
    case "provider_campaign_launch": {
      // Archie's decision 2 (2026-12-13): source_ref "provider_launch:<campaign_id>". Only Archie's own
      // dashboard "launch" records the approval; the provider sweep then re-checks and starts it. A
      // default (or "stay_paused") leaves it paused. Telegram can't reach here (telegram.json: dashboard).
      if (option !== "launch" || o.defaulted || !o.approvalId) return;
      const campaignId = (x.context as { campaign_id?: string } | null)?.campaign_id;
      if (!campaignId) throw new Error("launch card has no campaign");
      const row = await storage.providerCampaigns.get(campaignId);
      if (!row) throw new Error(`no engine record for campaign ${campaignId}`);
      if (row.engine_status !== "awaiting_launch" && row.engine_status !== "paused")
        throw new Error(`campaign ${campaignId} is ${row.engine_status}; it can't be launched now`);
      await storage.providerCampaigns.setStatus({
        campaign_id: campaignId,
        from: row.engine_status,
        to: "launch_approved",
        actor: o.by ?? "archie",
        reason: "Archie approved the launch on the dashboard",
        at: (d.now?.() ?? new Date()).toISOString(),
        launch: { decision_id: x.id, approval_id: o.approvalId },
      });
      return;
    }
    // Acknowledge-only cards: the thing stays paused until it's fixed where it lives (rule 19).
    case "provider_pull_failed":
    case "provider_campaign_unsafe":
    case "schema_drift":
      return;
    case "postmaster_spam_rate":
      // source_ref "postmaster:<domain>:<week>". 0.1% or more, or no answer, pauses the domain's inboxes.
      await applyPostmasterAnswer(storage, x, option, o.defaulted, d.now?.() ?? new Date());
      return;
    case "tool_call":
    case "tool_send":
      // Departments step 2: a deferred tool call. Nothing to apply here: the owner approval IS the
      // answer, and the next run's call finds it (bound to the task, the tool and the exact arguments).
      return;
    case "opportunity_draft":
      // source_ref "task:<id>". The answer reaches the waiting graph run; defaulted sends nothing and
      // is recorded as defaulted, not as Archie's rejection (rule 19).
      await applyDraftCard(storage, id, option, {
        defaulted: o.defaulted,
        edited: o.payload.edited_text ?? null,
        ...(d.decideTask ? { decideTask: d.decideTask } : {}),
      });
      return;
    case "opportunity_contract":
      // source_ref "opportunity:<id>@<v>:<hash>". Only Archie's recorded "sign" signs it (rule 19).
      await applyContractAnswer(storage, x, option, {
        approvalId: o.approvalId,
        defaulted: o.defaulted,
        now: d.now?.() ?? new Date(),
      });
      return;
    case "v4_backfill":
      // Only Archie's recorded "run" approves it; a defaulted card is "don't run" (rule 19).
      if (option === "run" && !o.defaulted && o.approvalId)
        await storage.controls.set(BACKFILL.approved, o.approvalId, o.by ?? "archie");
      return;
    case "budget_split":
      // source_ref "allocation:<run id>". Only Archie's recorded "apply" changes the split (rule 19).
      await applyAllocationAnswer(storage, x, option, {
        defaulted: o.defaulted,
        approvalId: o.approvalId,
      });
      return;
    case "autonomy_promotion":
      // source_ref "ladder:<opp>@<v>:<node>". V3 only with Archie's recorded approval (rule 14).
      await applyLadderAnswer(storage, x, option, {
        defaulted: o.defaulted,
        approvalId: o.approvalId,
        now: d.now?.() ?? new Date(),
      });
      return;
    case "sample_review":
      // source_ref "spot:<task id>". Record-only: the ladder reads the answer on its next tick; a failed
      // sample raises an alert at once. A defaulted card is not a review (rule 19).
      await applySampleAnswer(storage, x, option, { defaulted: o.defaulted });
      return;
    case "outbound_plan": {
      // source_ref "plan:<id>". The only path that creates campaign allocations (PLAN-outbound.md §7);
      // a default allocates nothing and isn't recorded as Archie's rejection (rule 19).
      const r = await applyPlanAnswer(storage, x, option, {
        approvalId: o.approvalId,
        defaulted: o.defaulted,
        payload: o.payload,
        now: d.now?.() ?? new Date(),
      });
      // Core build Phase 4: each campaign Archie kept becomes a campaign ticket, approved by this answer
      // (onDecisionClosed runs next). Left-out campaigns and a default/reject open none.
      if (r.approved.length) {
        const plan = await storage.plans.get(x.source_ref.slice("plan:".length));
        const kept = ((plan?.campaigns ?? []) as PlanCampaign[]).filter((c) =>
          r.approved.includes(c.campaign_id),
        );
        await openCampaignTickets(d, x, kept);
      }
      return;
    }
    case "icp_research": {
      // source_ref "research:<url hash>"; context.url. Only Archie's "research" queues the paid Gemini
      // run (outbound Phase 4, decision D3); a default or "cancel" queues nothing (rule 19).
      if (o.defaulted || option !== "research" || !o.approvalId) return;
      const c = x.context as { url: string };
      const offer_research_id = `res_${x.id}`.slice(0, 64);
      await storage.offerResearch.create({
        offer_research_id,
        url: c.url,
        run_id: null,
        synthetic: x.synthetic,
      });
      // Core build Phase 4: the run is a task ticket, approved by this same answer.
      await openResearchTicket(d, x, { offer_research_id, url: c.url });
      return;
    }
    case "reply_review":
      // Review M2: record-only. The contact is already suppressed (the list only grows); Archie's answer
      // is the decision itself, which the replies job reads so it stops retrying that reply.
      return;
    case "outbound_held":
      // source_ref "held:<opportunity id>:<day>". One batched card per campaign per day (outbound
      // Phase 7); only Archie's "release" moves anything (held → released), a default keeps them held.
      await applyHeldAnswer(storage, x, option, {
        approvalId: o.approvalId,
        defaulted: o.defaulted,
        now: d.now?.() ?? new Date(),
      });
      return;
    case "outbound_capacity":
    case "outbound_overallocation":
      // Record-only: Archie buys the inboxes, the engine buys nothing; an over-allocated send was already refused.
      return;
    case "top_up_or_pause":
      // Pausing is the safe default: no new work starts, so nothing more is spent (rule 19).
      if (option === "pause")
        await storage.controls.set(
          K.queuePaused,
          true,
          o.defaulted ? "low_runway (default)" : "low_runway",
        );
      return;
    case "ticket":
      // A generic ticket decision has no effect of its own: onDecisionClosed moves the ticket afterwards.
      return;
    case "ticket_budget":
      await applyTicketBudget(d, x, option, {
        approval_id: o.approvalId,
        defaulted: o.defaulted,
        by: o.by ?? "default",
      });
      return;
    default:
      throw new Error(`no handler for decision type ${x.type}`);
  }
}

/** Ranked open queue (money at stake, then deadline) after syncing and expiring. */
export async function needsYou(d: DecisionDeps, o: { type?: string; limit?: number } = {}) {
  await syncDecisions(d);
  await expireDecisions(d);
  // Shown with the deadline that really applies (T3: never in the night).
  return (
    await d.storage.decisions.list({
      status: "open",
      ...(o.type ? { type: o.type } : {}),
      limit: o.limit ?? 200,
    })
  ).map((x) => ({ ...x, deadline: effectiveDeadline(d, x) }));
}

/** Decides the open decision for a source (used by the old approve buttons, which now go through here). */
export async function decideSource(
  d: DecisionDeps,
  type: string,
  sourceRef: string,
  option: string,
  by: string,
  payload: { edited_text?: string | null; exclude?: string[] } = {},
) {
  let x = await d.storage.decisions.openFor(type, sourceRef);
  if (!x) {
    await syncDecisions(d);
    x = await d.storage.decisions.openFor(type, sourceRef);
  }
  if (!x) throw new DecisionError("no_open_decision");
  return decide(d, x.id, option, by, payload);
}
