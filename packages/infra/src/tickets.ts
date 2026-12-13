import {
  loadDecisionsConfig,
  loadTicketRoutingConfig,
  routeTicket,
  type TicketRoutingConfig,
} from "@ae/config";
import {
  CLOSED_STATUSES,
  canTransition,
  type IdeaCard,
  NewTicket,
  type TicketStatus,
  type TicketType,
} from "@ae/contracts";
import { assertAgentMay } from "@ae/guardrails";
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
      | "changed_meanwhile"
      | "no_ticket"
      | "ticket_closed"
      | "graph_changed",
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
 * Core build Phase 5: an incident (the watcher found something) or a fix (the fixer's child ticket). They
 * are open work from the moment they exist, so they start "in_progress": there is nothing to approve,
 * and the watcher and fixer may never approve anything (agent deny-list). Deduped on `finding_key`
 * while open (the database's unique index, and `subject_ref` = "finding:<key>" / "fix:<key>:<n>").
 */
export async function openFindingTicket(
  d: TicketDeps,
  input: {
    type: "incident" | "fix";
    title: string;
    summary: string;
    created_by: string;
    finding_key: string | null;
    subject_ref: string;
    parent_ticket_id?: string | null;
    priority?: TicketRow["priority"];
    market?: "UK" | "US" | null;
    synthetic: boolean;
  },
): Promise<{ ticket: TicketRow; created: boolean }> {
  const t = NewTicket.parse({
    type: input.type,
    title: input.title.slice(0, 200),
    summary: input.summary,
    priority: input.priority ?? "high",
    parent_ticket_id: input.parent_ticket_id ?? null,
    created_by: input.created_by,
    assigned_agent: input.type === "incident" ? "watcher" : "fixer",
    subject_ref: input.subject_ref,
    market: input.market ?? null,
    finding_key: input.finding_key,
    synthetic: input.synthetic,
  });
  return d.storage.tickets.insert({
    ...t,
    ticket_id: `tk_${crypto.randomUUID()}`,
    requires_approval: false,
    at: nowIso(d),
    initial_status: "in_progress",
  });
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
    // Phase 5 deny-list: the watcher and fixer never approve anything.
    assertAgentMay(o.actor, "ticket_approve");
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
        // The test budget on the card Archie approves is the ticket's spending cap.
        budget_cap_gbp: Math.max(0, c.test.budget_gbp.value),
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
    // Before approval the ticket follows the card, test budget included; after it, the cap only moves
    // through a recorded top-up (ticket_budget decision).
    const open = t.status === "proposed" || t.status === "awaiting_approval";
    await d.storage.tickets.updateFields(
      t.ticket_id,
      {
        title,
        summary: c.thesis,
        ...costs,
        ...(open ? { budget_cap_gbp: Math.max(0, c.test.budget_gbp.value) } : {}),
      },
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

// ---- Work under tickets (core build Phase 2): every new task names the ticket it belongs to.

/**
 * The ticket a new task belongs to. A caller may name one (`ticket_id`); otherwise the task's source_ref
 * is routed by config (ticket-routing.json) to the open ticket for its subject (a campaign, an idea, the
 * mapping plan, an order), which is created when there isn't one. Refuses:
 * - work that names no ticket and matches no routing rule (`no_ticket`);
 * - work for a ticket that is closed, or whose subject's newest ticket Archie cancelled (`ticket_closed`);
 * - work for a ticket that needs approval and hasn't had it (`needs_approval`).
 * An approved ticket moves to in_progress when its first task arrives.
 */
export async function ticketForTask(
  d: TicketDeps & { routing?: TicketRoutingConfig },
  o: { source_ref: string; ticket_id?: string | null; synthetic?: boolean; actor?: string },
): Promise<TicketRow> {
  const at = d.now?.() ?? new Date();
  let t: TicketRow | null;
  if (o.ticket_id) {
    t = await d.storage.tickets.get(o.ticket_id);
    if (!t) throw new TicketError("not_found", `no ticket ${o.ticket_id}`);
  } else {
    const route = routeTicket(d.routing ?? loadTicketRoutingConfig(), o.source_ref, at);
    if (!route)
      throw new TicketError(
        "no_ticket",
        `work for "${o.source_ref}" names no ticket and no routing rule covers it`,
      );
    t = await d.storage.tickets.bySubject(route.subject, route.type);
    // Core build Phase 4: a campaign Archie approved on the plan card has its own "campaign" ticket;
    // its work lands there (an older campaign with no such ticket keeps its routed one).
    if (route.subject.startsWith("campaign:")) {
      const c = await d.storage.tickets.bySubject(route.subject, "campaign");
      if (c && (!t || c.created_at >= t.created_at)) t = c;
    }
    if (t?.status === "cancelled")
      throw new TicketError("ticket_closed", `ticket ${t.ticket_id} (${t.title}) was cancelled`);
    if (!t || CLOSED_STATUSES.includes(t.status))
      t = await createTicket(d, {
        type: route.type,
        title: route.title,
        summary: `Work routed from ${o.source_ref.split(":")[0]} tasks`,
        created_by: "system",
        subject_ref: route.subject,
        budget_cap_gbp: route.budget_cap_gbp,
        synthetic: o.synthetic === true,
      } as NewTicket);
  }
  // Parallel tasks for one subject race to move its ticket along; the loser re-reads and carries on
  // from wherever the winner left it.
  for (let attempt = 0; ; attempt++) {
    try {
      // A container for work that already passed its own approval (a campaign allocation, a mapping
      // plan, an order) starts at once; one that needs approval waits for it.
      if (!o.ticket_id && t.status === "proposed" && !t.requires_approval)
        t = await transitionTicket(d, t.ticket_id, "approved", {
          actor: o.actor ?? "system",
          reason: "work arrived under its own approval",
        });
      if (CLOSED_STATUSES.includes(t.status))
        throw new TicketError("ticket_closed", `ticket ${t.ticket_id} is ${t.status}`);
      if (t.requires_approval && (t.status === "proposed" || t.status === "awaiting_approval"))
        throw new TicketError("needs_approval", `ticket ${t.ticket_id} hasn't been approved`);
      if (t.status === "approved")
        t = await transitionTicket(d, t.ticket_id, "in_progress", {
          actor: o.actor ?? "system",
          reason: "first task started",
        });
      return t;
    } catch (e) {
      if (!(e instanceof TicketError && e.code === "changed_meanwhile") || attempt >= 4) throw e;
      t = (await d.storage.tickets.get(t.ticket_id)) as TicketRow;
    }
  }
}

/**
 * Inserts a task under its ticket: a replay (same idempotency key) returns the stored task untouched;
 * otherwise the ticket is resolved (or the work refused) and the task is written with it. Every code
 * path that creates tasks goes through here or createTask.
 */
export async function insertTaskWithTicket(
  storage: Storage,
  row: Omit<Parameters<Storage["tasks"]["insertIdempotent"]>[0], "ticket_id"> & {
    ticket_id?: string | null;
  },
) {
  const existing = await storage.tasks.byIdempotencyKey(row.idempotency_key);
  if (existing) return existing;
  const ticket = await ticketForTask(
    { storage },
    { source_ref: row.source_ref, ticket_id: row.ticket_id ?? null, synthetic: row.synthetic },
  );
  return storage.tasks.insertIdempotent({ ...row, ticket_id: ticket.ticket_id });
}

// ---- Ticket budgets (core build Phase 2)

/**
 * A paid call was refused because its ticket's cap is used up. Logged once per cap on the ticket; the
 * ticket moves to blocked (when it was running) and ONE "ticket_budget" decision asks Archie to top it
 * up or stop it. Safe default: it stays blocked, spending nothing (rule 19).
 */
export async function blockTicketForBudget(
  d: TicketDeps,
  ticketId: string,
  o: { cap: number; used: number; asked: number; task_id: string },
): Promise<void> {
  const t = await d.storage.tickets.get(ticketId);
  if (!t) return;
  const at = nowIso(d);
  await d.storage.tickets.addEvent({
    event_id: `${t.ticket_id}:cost_block:${o.cap}`,
    ticket_id: t.ticket_id,
    at,
    actor: "system",
    kind: "cost_block",
    body: { cap_gbp: o.cap, used_gbp: o.used, asked_gbp: o.asked, task_id: o.task_id },
    synthetic: t.synthetic,
  });
  if (t.status === "in_progress")
    await transitionTicket(d, t.ticket_id, "blocked", {
      actor: "system",
      reason: `budget: £${o.used.toFixed(2)} of £${o.cap.toFixed(2)} used`,
      event_id: `${t.ticket_id}:blocked:${o.cap}`,
    });
  const topUp = Math.max(1, Math.round(o.cap * 100) / 100);
  await d.storage.decisions.open({
    type: "ticket_budget",
    source_ref: `ticket_budget:${t.ticket_id}@${o.cap}`,
    summary: `${t.title}: its £${o.cap.toFixed(2)} budget is used up. Top up by £${topUp.toFixed(2)} or stop it?`,
    money_at_stake_gbp: topUp,
    money_kind: "estimated",
    options: [
      {
        key: "top_up",
        label: `Top up £${topUp.toFixed(2)}`,
        effect: "the ticket's cap rises; its work resumes",
      },
      { key: "keep_blocked", label: "Leave it blocked", effect: "nothing more is spent on it" },
      {
        key: "cancel",
        label: "Cancel the ticket",
        effect: "the ticket closes; no new work starts on it",
      },
    ],
    recommended: "keep_blocked",
    safe_default: "keep_blocked",
    deadline: new Date(
      (d.now?.() ?? new Date()).getTime() +
        (loadDecisionsConfig().deadline_hours.ticket_budget ?? 72) * 3_600_000,
    ).toISOString(),
    context: { ticket_id: t.ticket_id, cap_gbp: o.cap, used_gbp: o.used, top_up_gbp: topUp },
    synthetic: t.synthetic,
    ticket_id: t.ticket_id,
  });
}

/**
 * Applies Archie's answer to a ticket_budget decision. Raising a cap needs the decision's own owner
 * approval (rule 14: agents never raise budgets); "cancel" closes the ticket; anything else (including
 * the safe default) leaves it blocked.
 */
export async function applyTicketBudget(
  d: TicketDeps,
  dec: DecisionRow,
  option: string,
  o: { approval_id: string | null; defaulted: boolean; by: string },
): Promise<void> {
  const ctx = dec.context as { ticket_id?: string; top_up_gbp?: number } | null;
  const t = ctx?.ticket_id ? await d.storage.tickets.get(ctx.ticket_id) : null;
  if (!t) return;
  if (option === "top_up" && !o.defaulted) {
    // Phase 5 deny-list: the watcher and fixer never raise a budget.
    assertAgentMay(o.by, "budget_raise");
    if (!o.approval_id || !(await d.storage.ownerApprovals.get(o.approval_id)))
      throw new TicketError("not_approved", "a top-up needs Archie's recorded approval");
    const cap = t.budget_cap_gbp + Math.max(0, ctx?.top_up_gbp ?? 0);
    await d.storage.tickets.updateFields(t.ticket_id, { budget_cap_gbp: cap }, nowIso(d));
    await d.storage.tickets.addEvent({
      event_id: `${t.ticket_id}:top_up:${dec.id}`,
      ticket_id: t.ticket_id,
      at: nowIso(d),
      actor: o.by,
      kind: "decision",
      body: { decision_id: dec.id, option, budget_cap_gbp: cap, approval_id: o.approval_id },
      synthetic: t.synthetic,
    });
    if (t.status === "blocked")
      await transitionTicket(d, t.ticket_id, "in_progress", {
        actor: o.by,
        reason: `budget topped up to £${cap.toFixed(2)}`,
      });
  } else if (option === "cancel" && !o.defaulted && !CLOSED_STATUSES.includes(t.status))
    await transitionTicket(d, t.ticket_id, "cancelled", {
      actor: o.by,
      reason: "Archie cancelled it at its budget",
    });
}

// ---- Graphs on tickets (core build Phase 2)

export interface PinnedGraph {
  hash: string;
  pinned_at: string;
  nodes: { id: string; kind: string; agent: string | null }[];
}

/**
 * Before a graph runs for a ticket's task, its compiled graph is written to the ticket: id@version →
 * content hash and node → agent map. A graph id@version already pinned with a DIFFERENT hash is refused:
 * what runs is exactly what was compiled (and approved) for this ticket, never something edited since.
 */
export async function pinGraphOnTicket(
  d: TicketDeps,
  ticketId: string,
  g: { graph_id: string; version: number; hash: string; nodes: PinnedGraph["nodes"] },
): Promise<void> {
  const key = `${g.graph_id}@${g.version}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const t = await d.storage.tickets.get(ticketId);
    if (!t) throw new TicketError("not_found", `no ticket ${ticketId}`);
    if (CLOSED_STATUSES.includes(t.status))
      throw new TicketError("ticket_closed", `ticket ${ticketId} is ${t.status}`);
    const previous = await d.storage.tickets.rawGraph(ticketId);
    const graphs = ((t.graph as { graphs?: Record<string, PinnedGraph> } | null)?.graphs ??
      {}) as Record<string, PinnedGraph>;
    const had = graphs[key];
    if (had && had.hash !== g.hash)
      throw new TicketError(
        "graph_changed",
        `graph ${key} on ticket ${ticketId} was pinned with hash ${had.hash.slice(0, 12)}; this run has ${g.hash.slice(0, 12)}`,
      );
    if (had) return;
    const at = nowIso(d);
    const ok = await d.storage.tickets.pinGraph({
      ticket_id: ticketId,
      previous,
      graph: { graphs: { ...graphs, [key]: { hash: g.hash, pinned_at: at, nodes: g.nodes } } },
      hash: g.hash,
      at,
      event: {
        event_id: `${ticketId}:graph:${key}`,
        ticket_id: ticketId,
        at,
        actor: "system",
        kind: "graph",
        body: { graph: key, hash: g.hash, nodes: g.nodes.length },
        synthetic: t.synthetic,
      },
    });
    if (ok) return;
  }
  throw new TicketError(
    "changed_meanwhile",
    `ticket ${ticketId} kept changing while pinning a graph`,
  );
}

/** Error text kept on a run: key-like strings removed, at most 500 characters. */
export function scrubError(text: string): string {
  return text
    .replace(/\b(?:sk|pk|rk|key|tok|xox[a-z])[-_][A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, "[redacted]")
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "[redacted]")
    .slice(0, 500);
}
