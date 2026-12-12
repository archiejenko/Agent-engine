import { z } from "zod";

/**
 * The ticket layer (core-build-plan.md §4.1). A ticket is a unit of work Archie would recognise: an idea,
 * a campaign, a task (e.g. an ICP research job), an incident or a fix. Per-company work hangs underneath.
 *
 * Status moves ONLY through `transitionTicket()` in packages/infra/src/tickets.ts, which checks
 * `canTransition` below. Approval never lives on the ticket itself: it goes through the one decisions
 * queue (rule 18) and the ticket links to the decision that answers it.
 */

export const TicketType = z.enum(["idea", "campaign", "task", "incident", "fix"]);
export type TicketType = z.infer<typeof TicketType>;

export const TicketStatus = z.enum([
  "proposed",
  "awaiting_approval",
  "approved",
  "in_progress",
  "blocked",
  "done",
  "failed",
  "cancelled",
]);
export type TicketStatus = z.infer<typeof TicketStatus>;

/** Finished tickets: no move out of these. */
export const CLOSED_STATUSES: readonly TicketStatus[] = ["done", "failed", "cancelled"];

/**
 * Every allowed move, in one table. Anything not listed is refused.
 * - proposed → approved is allowed only for a ticket that doesn't need approval (checked in infra).
 * - awaiting_approval → proposed: Archie sent it back (e.g. "park"), or the decision was defaulted.
 * - awaiting_approval → approved happens only when its decision is decided by Archie (checked in infra).
 */
export const TICKET_TRANSITIONS: Readonly<Record<TicketStatus, readonly TicketStatus[]>> = {
  proposed: ["awaiting_approval", "approved", "cancelled"],
  awaiting_approval: ["approved", "proposed", "cancelled"],
  approved: ["in_progress", "cancelled"],
  in_progress: ["blocked", "done", "failed", "cancelled"],
  blocked: ["awaiting_approval", "in_progress", "failed", "cancelled"],
  done: [],
  failed: [],
  cancelled: [],
};

export const canTransition = (from: TicketStatus, to: TicketStatus): boolean =>
  TICKET_TRANSITIONS[from].includes(to);

export const TicketPriority = z.enum(["low", "normal", "high", "urgent"]);
export type TicketPriority = z.infer<typeof TicketPriority>;

/** Where a cost figure came from (rule 23: assumed numbers stay labelled assumed). */
export const CostBasis = z.enum(["real", "estimated", "assumed"]);
export type CostBasis = z.infer<typeof CostBasis>;

export const TicketEventKind = z.enum([
  "created",
  "status",
  "comment",
  "decision",
  "agent_message",
  "question",
  "answer",
  "cost_block",
  "fix_action",
  "link",
  "graph",
]);
export type TicketEventKind = z.infer<typeof TicketEventKind>;

/** What it takes to open a ticket. Status always starts at "proposed". */
export const NewTicket = z
  .object({
    type: TicketType,
    title: z.string().min(1).max(200),
    summary: z.string(),
    priority: TicketPriority.default("normal"),
    parent_ticket_id: z.string().nullable().default(null),
    created_by: z.string().min(1),
    assigned_agent: z.string().nullable().default(null),
    subject_ref: z.string().min(1).nullable().default(null),
    budget_cap_gbp: z.number().finite().min(0).default(0),
    cost_to_serve_gbp: z.number().finite().min(0).nullable().default(null),
    cost_to_serve_basis: CostBasis.nullable().default(null),
    cost_to_acquire_gbp: z.number().finite().min(0).nullable().default(null),
    cost_to_acquire_basis: CostBasis.nullable().default(null),
    market: z.enum(["UK", "US"]).nullable().default(null),
    finding_key: z.string().min(1).nullable().default(null),
    synthetic: z.boolean().default(false),
  })
  .strict()
  .refine((t) => (t.cost_to_serve_gbp === null) === (t.cost_to_serve_basis === null), {
    message: "cost to serve needs both a number and its basis",
    path: ["cost_to_serve_basis"],
  })
  .refine((t) => (t.cost_to_acquire_gbp === null) === (t.cost_to_acquire_basis === null), {
    message: "cost to acquire needs both a number and its basis",
    path: ["cost_to_acquire_basis"],
  });
export type NewTicket = z.input<typeof NewTicket>;
