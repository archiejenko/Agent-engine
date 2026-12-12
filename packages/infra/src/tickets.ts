import {
  CLOSED_STATUSES,
  canTransition,
  type IdeaCard,
  NewTicket,
  type TicketStatus,
  type TicketType,
} from "@ae/contracts";
import type { DecisionRow, Storage, TicketRow } from "@ae/storage";

/**
 * The ticket layer (core-build-plan.md §4.1). Every unit of agent work Archie would recognise is a ticket.
 *
 * THE RULES, all in this file:
 * 1. Only `transitionTicket` changes a ticket's status (tests/architecture.test.ts checks no other file
 *    calls the storage method that does). Moves not in the contract's table throw.
 * 2. Approval never lives on the ticket. A ticket that needs Archie links to ONE decision in the decisions
 *    queue (rule 18); when that decision closes, `onDecisionClosed` moves the ticket.
 * 3. A ticket reaches "approved" from "awaiting_approval" only if its linked decision was DECIDED (not
 *    defaulted) with an approving option and an owner approval on record. A defaulted decision never
 *    approves (rule 19).
 * 4. Ideas, campaigns, and anything that spends on a new campaign or sends to new leads need approval.
 *    That is computed here, never set by an agent.
 * 5. An idea can't go to Archie without its cost to serve and cost to acquire, each with its basis
 *    (real / estimated / assumed, rule 23). The database refuses it too (CHECK in migration 0048).
 */

export class TicketError extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "invalid_transition"
      | "needs_approval"
      | "no_decision"
      | "not_approved"
      | "missing_costs"
      | "changed_meanwhile",
    message: string,
  ) {
    super(message);
    this.name = "TicketError";
  }
}

export interface TicketDeps {
  storage: Storage;
  now?: () => Date;
}

const nowIso = (d: TicketDeps) => (d.now?.() ?? new Date()).toISOString();

/** What a new piece of work does, as far as approval is concerned. */
export interface ApprovalTriggers {
  /** It would spend money on a campaign that hasn't been approved before. */
  spends_on_new_campaign?: boolean;
  /** It would email leads that have never been contacted. */
  sends_to_new_leads?: boolean;
}

/** Rule 4: computed from the type and what the work does. Exceeding a budget cap is handled in Phase 2. */
export function requiresApproval(type: TicketType, triggers: ApprovalTriggers = {}): boolean {
  if (type === "idea" || type === "campaign") return true;
  return triggers.spends_on_new_campaign === true || triggers.sends_to_new_leads === true;
}

/** Rule 5: true when an idea has both costs and both bases. */
export const hasIdeaCosts = (t: TicketRow) =>
  t.cost_to_serve_gbp !== null &&
  t.cost_to_acquire_gbp !== null &&
  t.cost_to_serve_basis !== null &&
  t.cost_to_acquire_basis !== null;

/** Opens a ticket in "proposed". With a subject_ref, a second call returns the existing ticket. */
export async function createTicket(
  d: TicketDeps,
  input: NewTicket,
  triggers: ApprovalTriggers = {},
): Promise<TicketRow> {
  const t = NewTicket.parse(input);
  const r = await d.storage.tickets.insert({
    ...t,
    ticket_id: `tk_${crypto.randomUUID()}`,
    requires_approval: requiresApproval(t.type, triggers),
    at: nowIso(d),
  });
  return r.ticket;
}

/**
 * The ONLY way a ticket's status changes. Checks the move against the contract's table and the rules
 * above, then writes the status and its event in one batch.
 *
 * `approval` is set only by `onDecisionClosed`: approving from "awaiting_approval" is re-checked against
 * the database (the linked decision must be decided, with an approving option and an owner approval).
 */
export async function transitionTicket(
  d: TicketDeps,
  ticketId: string,
  to: TicketStatus,
  o: {
    actor: string;
    reason?: string;
    /** A deterministic id makes a replayed step a no-op; otherwise one is made up. */
    event_id?: string;
    approval?: { decision_id: string; approval_id: string };
  },
): Promise<TicketRow> {
  const t = await d.storage.tickets.get(ticketId);
  if (!t) throw new TicketError("not_found", `no ticket ${ticketId}`);
  const from = t.status;
  if (!canTransition(from, to))
    throw new TicketError("invalid_transition", `a ticket can't move from ${from} to ${to}`);

  if (to === "awaiting_approval") {
    if (!t.decision_id)
      throw new TicketError("no_decision", "link a decision before asking for approval");
    if (t.type === "idea" && !hasIdeaCosts(t))
      throw new TicketError(
        "missing_costs",
        "an idea needs its cost to serve and cost to acquire (each with its basis) before approval",
      );
  }

  let approvedPatch: { approved_at: string; approval_id: string } | null = null;
  if (to === "approved") {
    if (from === "proposed" && t.requires_approval)
      throw new TicketError("needs_approval", `${t.type} tickets go through awaiting_approval`);
    if (from === "awaiting_approval") {
      const a = o.approval;
      if (!a || a.decision_id !== t.decision_id)
        throw new TicketError("not_approved", "only Archie's decision can approve this ticket");
      const dec = await d.storage.decisions.get(a.decision_id);
      if (
        dec?.status !== "decided" ||
        !dec.chosen_option ||
        !t.decision_approve.includes(dec.chosen_option) ||
        dec.approval_id !== a.approval_id ||
        !(await d.storage.ownerApprovals.get(a.approval_id))
      )
        throw new TicketError("not_approved", "the linked decision didn't approve this ticket");
      approvedPatch = { approved_at: nowIso(d), approval_id: a.approval_id };
    }
  }

  const at = nowIso(d);
  const ok = await d.storage.tickets.applyTransition({
    ticket_id: t.ticket_id,
    from,
    to,
    at,
    patch: {
      ...(approvedPatch ?? {}),
      ...(CLOSED_STATUSES.includes(to) ? { closed_at: at } : {}),
    },
    event: {
      event_id: o.event_id ?? `${t.ticket_id}:status:${crypto.randomUUID()}`,
      ticket_id: t.ticket_id,
      at,
      actor: o.actor,
      kind: "status",
      from_status: from,
      to_status: to,
      body: o.reason ? { reason: o.reason } : {},
      synthetic: t.synthetic,
    },
  });
  if (!ok) throw new TicketError("changed_meanwhile", `ticket ${ticketId} changed while moving it`);
  return (await d.storage.tickets.get(ticketId)) as TicketRow;
}

/** The generic options for a ticket that has no decision of its own (safe default: send it back). */
const TICKET_OPTIONS = [
  { key: "approve", label: "Approve", effect: "The owning agent may start this work" },
  { key: "send_back", label: "Send back", effect: "Back to proposed; nothing is spent" },
  { key: "cancel", label: "Cancel", effect: "Close the ticket; nothing is spent" },
];

/**
 * Asks Archie. Either links a decision a domain flow already opened (e.g. an idea card's), naming which of
 * its options approve and which cancel, or opens a generic "ticket" decision. Then moves the ticket to
 * awaiting_approval. Safe to call again: an already-waiting ticket is just relinked.
 */
export async function requestApproval(
  d: TicketDeps,
  ticketId: string,
  o: {
    actor: string;
    decision?: { id: string; approve: string[]; cancel: string[] };
    /** Only for a generic decision: what's at stake and when the safe default applies. */
    money_at_stake_gbp?: number;
    deadline_hours?: number;
  },
): Promise<TicketRow> {
  const t = await d.storage.tickets.get(ticketId);
  if (!t) throw new TicketError("not_found", `no ticket ${ticketId}`);
  if (t.type === "idea" && !hasIdeaCosts(t))
    throw new TicketError(
      "missing_costs",
      "an idea needs its cost to serve and cost to acquire (each with its basis) before approval",
    );
  let link = o.decision;
  if (!link) {
    const dec = await d.storage.decisions.open({
      type: "ticket",
      source_ref: `ticket:${t.ticket_id}`,
      summary: `${t.type[0]?.toUpperCase()}${t.type.slice(1)}: ${t.title}`,
      money_at_stake_gbp: o.money_at_stake_gbp ?? t.budget_cap_gbp,
      money_kind: (o.money_at_stake_gbp ?? t.budget_cap_gbp) > 0 ? "estimated" : "none",
      options: TICKET_OPTIONS,
      recommended: "approve",
      safe_default: "send_back",
      deadline: new Date(
        (d.now?.() ?? new Date()).getTime() + (o.deadline_hours ?? 72) * 3_600_000,
      ).toISOString(),
      context: { ticket_id: t.ticket_id, type: t.type, summary: t.summary },
      synthetic: t.synthetic,
    });
    link = { id: dec.id, approve: ["approve"], cancel: ["cancel"] };
  }
  const at = nowIso(d);
  if (t.decision_id !== link.id)
    await d.storage.tickets.linkDecision({
      ticket_id: t.ticket_id,
      decision_id: link.id,
      approve: link.approve,
      cancel: link.cancel,
      at,
      event: {
        event_id: `${t.ticket_id}:link:${link.id}`,
        ticket_id: t.ticket_id,
        at,
        actor: o.actor,
        kind: "link",
        body: { decision_id: link.id },
        synthetic: t.synthetic,
      },
    });
  if (t.status === "awaiting_approval")
    return (await d.storage.tickets.get(t.ticket_id)) as TicketRow;
  return transitionTicket(d, t.ticket_id, "awaiting_approval", {
    actor: o.actor,
    event_id: `${t.ticket_id}:await:${link.id}`,
  });
}

/**
 * Called when a decision closes (decided by Archie, or defaulted at its deadline). Moves every ticket
 * waiting on it: approve options → approved; cancel options → cancelled; anything else → back to
 * proposed. A defaulted decision never approves (rule 19). Superseded decisions move nothing: the
 * flow that superseded it links the new one.
 */
export async function onDecisionClosed(
  d: TicketDeps,
  dec: DecisionRow,
  option: string,
  o: { defaulted: boolean; approval_id: string | null; by: string },
): Promise<void> {
  for (const t of await d.storage.tickets.byDecision(dec.id)) {
    const at = nowIso(d);
    await d.storage.tickets.addEvent({
      event_id: `${t.ticket_id}:decision:${dec.id}`,
      ticket_id: t.ticket_id,
      at,
      actor: o.defaulted ? "system" : o.by,
      kind: "decision",
      body: {
        decision_id: dec.id,
        option,
        defaulted: o.defaulted,
        channel: dec.channel,
        comment: dec.comment,
      },
      synthetic: t.synthetic,
    });
    if (t.status !== "awaiting_approval") continue;
    const approve = !o.defaulted && t.decision_approve.includes(option) && o.approval_id;
    const to: TicketStatus = approve
      ? "approved"
      : t.decision_cancel.includes(option)
        ? "cancelled"
        : "proposed";
    await transitionTicket(d, t.ticket_id, to, {
      actor: o.defaulted ? "system" : o.by,
      reason: o.defaulted
        ? `no decision before the deadline; safe default "${option}"`
        : `Archie chose "${option}"`,
      event_id: `${t.ticket_id}:decided:${dec.id}`,
      ...(approve
        ? { approval: { decision_id: dec.id, approval_id: o.approval_id as string } }
        : {}),
    });
  }
}

// ---- Ideas: one ticket per idea card (across its versions), kept in step with the card.

export const ideaSubject = (cardId: string) => `idea_card:${cardId}`;

/** Where a card's status puts its ticket. Null: the card never reaches Archie, so no ticket. */
export function ideaTicketTarget(cardStatus: string): TicketStatus | null {
  switch (cardStatus) {
    case "proposed":
      return "awaiting_approval";
    case "parked":
      return "proposed";
    case "passed":
    case "budget_pending":
      return "approved";
    case "testing":
      return "in_progress";
    case "succeeded":
      return "done";
    case "killed":
      return "failed";
    case "failed":
      return "cancelled";
    default:
      // rejected_underpowered, blocked_reraise, superseded: never shown to Archie as a card.
      return null;
  }
}

/** The shortest chain of allowed moves from one status to another (empty if none, or already there). */
export function pathBetween(from: TicketStatus, to: TicketStatus): TicketStatus[] {
  if (from === to) return [];
  const prev = new Map<TicketStatus, TicketStatus>();
  const queue: TicketStatus[] = [from];
  while (queue.length) {
    const s = queue.shift() as TicketStatus;
    for (const n of (
      [
        "proposed",
        "awaiting_approval",
        "approved",
        "in_progress",
        "blocked",
        "done",
        "failed",
        "cancelled",
      ] as TicketStatus[]
    ).filter((x) => canTransition(s, x))) {
      if (n === from || prev.has(n)) continue;
      prev.set(n, s);
      if (n === to) {
        const path: TicketStatus[] = [n];
        let c = n;
        while (prev.get(c) && prev.get(c) !== from) {
          c = prev.get(c) as TicketStatus;
          path.unshift(c);
        }
        return path;
      }
      queue.push(n);
    }
  }
  return [];
}

/**
 * Creates or updates the idea ticket for a card's latest version, and keeps its status in step:
 * - a proposed card links its open "idea" decision (pass approves, fail cancels, park sends back);
 * - later card states (testing, succeeded, killed) move the ticket along allowed moves only;
 * - "approved" is never reached here except through Archie's decision (onDecisionClosed), or when the
 *   ticket is first created for a card Archie already passed before tickets existed (backfill, recorded).
 */
export async function syncIdeaTicket(
  d: TicketDeps,
  row: { card: unknown; status: string; synthetic: boolean },
): Promise<TicketRow | null> {
  const c = row.card as IdeaCard;
  const target = ideaTicketTarget(row.status);
  const existing = await d.storage.tickets.bySubject(ideaSubject(c.card_id), "idea");
  if (!target && !existing) return null;
  const costs = {
    cost_to_serve_gbp: Math.max(0, c.economics.cost_to_serve.total.value),
    cost_to_serve_basis: c.economics.cost_to_serve.total.label,
    cost_to_acquire_gbp: Math.max(0, c.economics.cost_to_acquire.total.value),
    cost_to_acquire_basis: c.economics.cost_to_acquire.total.label,
  } as const;
  const title = `${c.offer} (${c.market.buyer})`.slice(0, 200);
  const decision = await d.storage.decisions.openFor("idea", `card:${c.card_id}@${c.version}`);
  // A closed ticket stays closed. A card that's live again (re-raised with what changed) gets a new one.
  const live = target === "awaiting_approval" || target === "proposed";
  let t = existing && !(CLOSED_STATUSES.includes(existing.status) && live) ? existing : null;
  if (!t) {
    if (!target) return null;
    // Backfill: a card Archie already acted on before tickets existed starts where the card is.
    const backfill = target && !["awaiting_approval", "proposed"].includes(target);
    const prior = backfill
      ? (await d.storage.decisions.list({ type: "idea", limit: 1000 })).find(
          (x) =>
            x.status === "decided" &&
            x.source_ref.startsWith(`card:${c.card_id}@`) &&
            x.chosen_option === "pass",
        )
      : undefined;
    t = (
      await d.storage.tickets.insert({
        ticket_id: `tk_${crypto.randomUUID()}`,
        type: "idea",
        title,
        summary: c.thesis,
        priority: "normal",
        parent_ticket_id: null,
        created_by: "planner",
        assigned_agent: "researcher",
        subject_ref: ideaSubject(c.card_id),
        budget_cap_gbp: 0,
        requires_approval: true,
        ...costs,
        market: null,
        finding_key: null,
        synthetic: row.synthetic,
        at: nowIso(d),
        ...(backfill && target
          ? { initial_status: target, approval_id: prior?.approval_id ?? null }
          : {}),
      })
    ).ticket;
  } else {
    await d.storage.tickets.updateFields(
      t.ticket_id,
      { title, summary: c.thesis, ...costs },
      nowIso(d),
    );
    t = (await d.storage.tickets.get(t.ticket_id)) as TicketRow;
  }
  // A revised card (new version) has a new decision: send the ticket back and link the new one, so
  // Archie's answer on the current version is the one that moves it.
  if (
    target === "awaiting_approval" &&
    t.status === "awaiting_approval" &&
    decision &&
    t.decision_id !== decision.id
  )
    t = await transitionTicket(d, t.ticket_id, "proposed", {
      actor: "planner",
      reason: `card revised to v${c.version}; its decision is reopened`,
    });
  if (!target || t.status === target || CLOSED_STATUSES.includes(t.status)) return t;

  if (target === "awaiting_approval") {
    if (!decision || !["proposed", "awaiting_approval", "blocked"].includes(t.status)) return t;
    return requestApproval(d, t.ticket_id, {
      actor: "planner",
      decision: { id: decision.id, approve: ["pass"], cancel: ["fail"] },
    });
  }
  // Approval comes only from Archie's decision (onDecisionClosed), never from a card status here.
  if (t.status === "awaiting_approval" || target === "approved") return t;
  for (const step of pathBetween(t.status, target)) {
    if (step === "approved" || step === "awaiting_approval") return t;
    t = await transitionTicket(d, t.ticket_id, step, {
      actor: "planner",
      reason: `idea card is ${row.status}`,
    });
  }
  return t;
}

/** Brings every live idea card's ticket into step (run each tick, from syncDecisions). */
export async function syncIdeaTickets(d: TicketDeps): Promise<number> {
  let n = 0;
  for (const row of await d.storage.ideaCards.list({ limit: 5000 }))
    if (await syncIdeaTicket(d, row)) n++;
  return n;
}
