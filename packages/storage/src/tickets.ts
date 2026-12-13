import type { NewTicket, TicketEventKind, TicketStatus, TicketType } from "@ae/contracts";
import type { SqlDriver, SqlStatement, SqlValue } from "./driver.ts";

/**
 * Core build Phase 1 (core database, migration 0048): tickets and their append-only event log.
 *
 * This file only stores and reads. The RULES (which moves are allowed, when approval is needed, what a
 * decision does to a ticket) live in packages/infra/src/tickets.ts, which is the only caller allowed to
 * change a ticket's status (tests/architecture.test.ts).
 */

export interface TicketRow {
  ticket_id: string;
  type: TicketType;
  title: string;
  summary: string;
  status: TicketStatus;
  priority: "low" | "normal" | "high" | "urgent";
  parent_ticket_id: string | null;
  created_by: string;
  assigned_agent: string | null;
  subject_ref: string | null;
  budget_cap_gbp: number;
  requires_approval: boolean;
  decision_id: string | null;
  decision_approve: string[];
  decision_cancel: string[];
  approved_at: string | null;
  approval_id: string | null;
  cost_to_serve_gbp: number | null;
  cost_to_serve_basis: "real" | "estimated" | "assumed" | null;
  cost_to_acquire_gbp: number | null;
  cost_to_acquire_basis: "real" | "estimated" | "assumed" | null;
  graph: unknown;
  graph_hash: string | null;
  market: "UK" | "US" | null;
  finding_key: string | null;
  fix_attempts: number;
  synthetic: boolean;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface TicketEventRow {
  seq: number;
  event_id: string;
  ticket_id: string;
  at: string;
  actor: string;
  kind: TicketEventKind;
  from_status: TicketStatus | null;
  to_status: TicketStatus | null;
  body: Record<string, unknown>;
  synthetic: boolean;
}

/** An event to append. `event_id` should be deterministic where the caller can replay. */
export interface NewTicketEvent {
  event_id: string;
  ticket_id: string;
  at: string;
  actor: string;
  kind: TicketEventKind;
  from_status?: TicketStatus | null;
  to_status?: TicketStatus | null;
  body?: Record<string, unknown>;
  synthetic?: boolean;
}

/** Fields that change together with a status move (all optional). */
export interface TicketStatusPatch {
  approved_at?: string | null;
  approval_id?: string | null;
  closed_at?: string | null;
}

/** Ticket fields that may change outside a status move (never the status itself). */
export interface TicketFieldsPatch {
  title?: string;
  summary?: string;
  priority?: TicketRow["priority"];
  assigned_agent?: string | null;
  requires_approval?: boolean;
  budget_cap_gbp?: number;
  cost_to_serve_gbp?: number | null;
  cost_to_serve_basis?: TicketRow["cost_to_serve_basis"];
  cost_to_acquire_gbp?: number | null;
  cost_to_acquire_basis?: TicketRow["cost_to_acquire_basis"];
  market?: TicketRow["market"];
  fix_attempts?: number;
}

const parse = <T>(s: unknown, fallback: T): T => {
  try {
    return s == null ? fallback : (JSON.parse(String(s)) as T);
  } catch {
    return fallback;
  }
};
const b = (x: unknown) => Number(x) === 1;
const n = (x: unknown) => (x == null ? null : Number(x));
const str = (x: unknown) => (x == null ? null : String(x));

const toTicket = (r: Record<string, unknown>): TicketRow => ({
  ticket_id: r.ticket_id as string,
  type: r.type as TicketType,
  title: r.title as string,
  summary: r.summary as string,
  status: r.status as TicketStatus,
  priority: r.priority as TicketRow["priority"],
  parent_ticket_id: str(r.parent_ticket_id),
  created_by: r.created_by as string,
  assigned_agent: str(r.assigned_agent),
  subject_ref: str(r.subject_ref),
  budget_cap_gbp: Number(r.budget_cap_gbp),
  requires_approval: b(r.requires_approval),
  decision_id: str(r.decision_id),
  decision_approve: parse<string[]>(r.decision_approve, []),
  decision_cancel: parse<string[]>(r.decision_cancel, []),
  approved_at: str(r.approved_at),
  approval_id: str(r.approval_id),
  cost_to_serve_gbp: n(r.cost_to_serve_gbp),
  cost_to_serve_basis: str(r.cost_to_serve_basis) as TicketRow["cost_to_serve_basis"],
  cost_to_acquire_gbp: n(r.cost_to_acquire_gbp),
  cost_to_acquire_basis: str(r.cost_to_acquire_basis) as TicketRow["cost_to_acquire_basis"],
  graph: parse<unknown>(r.graph, null),
  graph_hash: str(r.graph_hash),
  market: str(r.market) as TicketRow["market"],
  finding_key: str(r.finding_key),
  fix_attempts: Number(r.fix_attempts),
  synthetic: b(r.synthetic),
  created_at: r.created_at as string,
  updated_at: r.updated_at as string,
  closed_at: str(r.closed_at),
});

const toEvent = (r: Record<string, unknown>): TicketEventRow => ({
  seq: Number(r.seq),
  event_id: r.event_id as string,
  ticket_id: r.ticket_id as string,
  at: r.at as string,
  actor: r.actor as string,
  kind: r.kind as TicketEventKind,
  from_status: str(r.from_status) as TicketStatus | null,
  to_status: str(r.to_status) as TicketStatus | null,
  body: parse<Record<string, unknown>>(r.body, {}),
  synthetic: b(r.synthetic),
});

const eventStmt = (e: NewTicketEvent): SqlStatement => ({
  sql: `INSERT OR IGNORE INTO ticket_events (event_id, ticket_id, at, actor, kind, from_status, to_status, body,
          synthetic) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  params: [
    e.event_id,
    e.ticket_id,
    e.at,
    e.actor,
    e.kind,
    e.from_status ?? null,
    e.to_status ?? null,
    JSON.stringify(e.body ?? {}),
    e.synthetic ? 1 : 0,
  ],
});

/** The plain columns a fields patch may set (never status, decision link or ids). */
const FIELD_COLUMNS: (keyof TicketFieldsPatch)[] = [
  "title",
  "summary",
  "priority",
  "assigned_agent",
  "requires_approval",
  "budget_cap_gbp",
  "cost_to_serve_gbp",
  "cost_to_serve_basis",
  "cost_to_acquire_gbp",
  "cost_to_acquire_basis",
  "market",
  "fix_attempts",
];

export function ticketStorage(db: SqlDriver) {
  const get = async (id: string) => {
    const [r] = await db.all("SELECT * FROM tickets WHERE ticket_id = ?", [id]);
    return r ? toTicket(r) : null;
  };
  return {
    tickets: {
      /**
       * Inserts a ticket (status "proposed") and its "created" event in one batch. With a subject_ref, a
       * second insert while an OPEN ticket exists for the same (subject, type) changes nothing; the open
       * ticket is returned.
       */
      insert: async (
        t: Required<Omit<NewTicket, "priority">> & {
          priority: TicketRow["priority"];
          ticket_id: string;
          requires_approval: boolean;
          at: string;
          /** Backfill only: start somewhere other than "proposed" (recorded on the created event). */
          initial_status?: TicketStatus;
          approval_id?: string | null;
        },
      ): Promise<{ ticket: TicketRow; created: boolean }> => {
        const openForSubject = async () => {
          if (!t.subject_ref) return null;
          const [found] = await db.all(
            `SELECT * FROM tickets WHERE subject_ref = ? AND type = ?
               AND status NOT IN ('done', 'failed', 'cancelled')`,
            [t.subject_ref, t.type],
          );
          return found ? toTicket(found) : null;
        };
        const open = await openForSubject();
        if (open) return { ticket: open, created: false };
        const status = t.initial_status ?? "proposed";
        try {
          await db.batch([
            {
              sql: `INSERT INTO tickets (ticket_id, type, title, summary, status, priority, parent_ticket_id,
                    created_by, assigned_agent, subject_ref, budget_cap_gbp, requires_approval, approval_id,
                    approved_at, cost_to_serve_gbp, cost_to_serve_basis, cost_to_acquire_gbp,
                    cost_to_acquire_basis, market, finding_key, synthetic, created_at, updated_at, closed_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              params: [
                t.ticket_id,
                t.type,
                t.title,
                t.summary,
                status,
                t.priority,
                t.parent_ticket_id,
                t.created_by,
                t.assigned_agent,
                t.subject_ref,
                t.budget_cap_gbp,
                t.requires_approval ? 1 : 0,
                t.approval_id ?? null,
                t.approval_id ? t.at : null,
                t.cost_to_serve_gbp,
                t.cost_to_serve_basis,
                t.cost_to_acquire_gbp,
                t.cost_to_acquire_basis,
                t.market,
                t.finding_key,
                t.synthetic ? 1 : 0,
                t.at,
                t.at,
                ["done", "failed", "cancelled"].includes(status) ? t.at : null,
              ],
            },
            eventStmt({
              event_id: `${t.ticket_id}:created`,
              ticket_id: t.ticket_id,
              at: t.at,
              actor: t.created_by,
              kind: "created",
              to_status: status,
              body: t.initial_status ? { backfilled: true } : {},
              synthetic: t.synthetic,
            }),
          ]);
        } catch (e) {
          // Two callers raced to open the same subject's ticket (e.g. parallel tasks for one campaign):
          // the unique index let one in and this batch wrote nothing. Hand back the winner's ticket.
          const winner = /UNIQUE/i.test(String(e)) ? await openForSubject() : null;
          if (winner) return { ticket: winner, created: false };
          throw e;
        }
        return { ticket: (await get(t.ticket_id)) as TicketRow, created: true };
      },
      get,
      /** The newest ticket for a subject (open or closed). */
      bySubject: async (subjectRef: string, type: TicketType) => {
        const [r] = await db.all(
          `SELECT * FROM tickets WHERE subject_ref = ? AND type = ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          [subjectRef, type],
        );
        return r ? toTicket(r) : null;
      },
      byDecision: async (decisionId: string) =>
        (await db.all("SELECT * FROM tickets WHERE decision_id = ?", [decisionId])).map(toTicket),
      list: async (
        o: {
          type?: TicketType;
          status?: TicketStatus[];
          parent?: string;
          /** Only tickets whose subject_ref starts with this (e.g. "icp:"). */
          subjectPrefix?: string;
          includeSynthetic?: boolean;
          limit?: number;
        } = {},
      ) => {
        const where: string[] = [];
        const args: SqlValue[] = [];
        if (o.type) {
          where.push("type = ?");
          args.push(o.type);
        }
        if (o.status?.length) {
          where.push(`status IN (${o.status.map(() => "?").join(", ")})`);
          args.push(...o.status);
        }
        if (o.parent) {
          where.push("parent_ticket_id = ?");
          args.push(o.parent);
        }
        if (o.subjectPrefix) {
          // substr, not LIKE: a prefix holding "_" or "%" still matches only itself.
          where.push("substr(subject_ref, 1, ?) = ?");
          args.push(o.subjectPrefix.length, o.subjectPrefix);
        }
        if (!o.includeSynthetic) where.push("synthetic = 0");
        return (
          await db.all(
            `SELECT * FROM tickets ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
             ORDER BY updated_at DESC, ticket_id LIMIT ?`,
            [...args, o.limit ?? 200],
          )
        ).map(toTicket);
      },
      /**
       * Moves a ticket from `from` to `to` and appends the event, in one batch. The update only applies
       * if the ticket is still in `from` (another writer may have moved it); returns false if it wasn't.
       * Callers must go through infra's transitionTicket(), which checks the move is allowed.
       */
      applyTransition: async (x: {
        ticket_id: string;
        from: TicketStatus;
        to: TicketStatus;
        at: string;
        patch?: TicketStatusPatch;
        event: NewTicketEvent;
      }): Promise<boolean> => {
        const sets = ["status = ?", "updated_at = ?", "last_move = ?"];
        const params: SqlValue[] = [x.to, x.at, x.event.event_id];
        for (const k of ["approved_at", "approval_id", "closed_at"] as const)
          if (x.patch && k in x.patch) {
            sets.push(`${k} = ?`);
            params.push(x.patch[k] ?? null);
          }
        // The event only lands if THIS update did: the INSERT selects the row this move stamped.
        const e = eventStmt(x.event);
        await db.batch([
          {
            sql: `UPDATE tickets SET ${sets.join(", ")} WHERE ticket_id = ? AND status = ?`,
            params: [...params, x.ticket_id, x.from],
          },
          {
            sql: `INSERT OR IGNORE INTO ticket_events (event_id, ticket_id, at, actor, kind, from_status, to_status,
                    body, synthetic)
                  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? FROM tickets
                  WHERE ticket_id = ? AND status = ? AND last_move = ?`,
            params: [...(e.params as SqlValue[]), x.ticket_id, x.to, x.event.event_id],
          },
        ]);
        const [r] = await db.all(
          "SELECT 1 AS ok FROM ticket_events WHERE event_id = ? AND ticket_id = ?",
          [x.event.event_id, x.ticket_id],
        );
        return !!r;
      },
      /** Links the decision that answers this ticket, and which options approve or cancel it. */
      linkDecision: async (x: {
        ticket_id: string;
        decision_id: string;
        approve: string[];
        cancel: string[];
        at: string;
        event: NewTicketEvent;
      }) => {
        await db.batch([
          {
            sql: `UPDATE tickets SET decision_id = ?, decision_approve = ?, decision_cancel = ?, updated_at = ?
                  WHERE ticket_id = ?`,
            params: [
              x.decision_id,
              JSON.stringify(x.approve),
              JSON.stringify(x.cancel),
              x.at,
              x.ticket_id,
            ],
          },
          {
            sql: "UPDATE decisions SET ticket_id = ? WHERE id = ?",
            params: [x.ticket_id, x.decision_id],
          },
          eventStmt(x.event),
        ]);
      },
      /** Changes plain fields (never status) and optionally appends an event, in one batch. */
      updateFields: async (
        id: string,
        patch: TicketFieldsPatch,
        at: string,
        event?: NewTicketEvent,
      ) => {
        const sets: string[] = [];
        const params: SqlValue[] = [];
        for (const k of FIELD_COLUMNS)
          if (k in patch) {
            const v = patch[k];
            sets.push(`${k} = ?`);
            params.push(typeof v === "boolean" ? (v ? 1 : 0) : ((v ?? null) as SqlValue));
          }
        if (!sets.length && !event) return;
        const stmts: SqlStatement[] = [];
        if (sets.length)
          stmts.push({
            sql: `UPDATE tickets SET ${sets.join(", ")}, updated_at = ? WHERE ticket_id = ?`,
            params: [...params, at, id],
          });
        if (event) stmts.push(eventStmt(event));
        await db.batch(stmts);
      },
      /**
       * Core build Phase 2: pins a compiled graph (by id@version) on the ticket, with its hash and node →
       * agent map, in one batch with a "graph" event. Compare-and-set on the previous value, so two runs
       * pinning at once can't overwrite each other. Returns false when the ticket changed meanwhile.
       */
      pinGraph: async (x: {
        ticket_id: string;
        previous: string | null;
        graph: unknown;
        hash: string;
        at: string;
        event: NewTicketEvent;
      }): Promise<boolean> => {
        const next = JSON.stringify(x.graph);
        const e = eventStmt(x.event);
        await db.batch([
          {
            sql: `UPDATE tickets SET graph = ?, graph_hash = ?, updated_at = ?
                  WHERE ticket_id = ? AND graph IS ?`,
            params: [next, x.hash, x.at, x.ticket_id, x.previous],
          },
          {
            sql: `INSERT OR IGNORE INTO ticket_events (event_id, ticket_id, at, actor, kind, from_status, to_status,
                    body, synthetic)
                  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? FROM tickets WHERE ticket_id = ? AND graph = ?`,
            params: [...(e.params as SqlValue[]), x.ticket_id, next],
          },
        ]);
        const [r] = await db.all("SELECT graph FROM tickets WHERE ticket_id = ?", [x.ticket_id]);
        return r?.graph === next;
      },
      /** The ticket's graph column exactly as stored (for compare-and-set). */
      rawGraph: async (ticketId: string): Promise<string | null> => {
        const [r] = await db.all("SELECT graph FROM tickets WHERE ticket_id = ?", [ticketId]);
        return (r?.graph as string | null | undefined) ?? null;
      },
      /** Appends one event (comments, agent messages, questions…). A repeated event_id adds nothing. */
      addEvent: async (e: NewTicketEvent) => {
        const r = await db.run(eventStmt(e).sql, eventStmt(e).params);
        return r.changes > 0;
      },
      events: async (ticketId: string) =>
        (
          await db.all("SELECT * FROM ticket_events WHERE ticket_id = ? ORDER BY seq", [ticketId])
        ).map(toEvent),
    },
  };
}
export type TicketStorage = ReturnType<typeof ticketStorage>;
