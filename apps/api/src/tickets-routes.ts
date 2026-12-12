import { TicketStatus, TicketType } from "@ae/contracts";
import type { Storage } from "@ae/storage";
import type { Hono } from "hono";

/**
 * Core build Phase 1: read-only ticket routes behind Access. Tickets move only through the ticket state
 * machine (packages/infra/src/tickets.ts) and Archie's answers go through the one decisions path
 * (`POST /api/decisions/:id/decide`), so there is nothing to write here.
 */
export function mountTickets(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  storageFor: (env: unknown) => Storage,
) {
  app.get("/api/tickets", async (c) => {
    const type = TicketType.safeParse(c.req.query("type"));
    const status = (c.req.query("status") ?? "")
      .split(",")
      .map((x) => TicketStatus.safeParse(x.trim()))
      .filter((x) => x.success)
      .map((x) => x.data);
    const tickets = await storageFor(c.env).tickets.list({
      ...(type.success ? { type: type.data } : {}),
      ...(status.length ? { status } : {}),
      limit: 500,
    });
    return c.json({ tickets });
  });

  app.get("/api/tickets/:id", async (c) => {
    const s = storageFor(c.env);
    const ticket = await s.tickets.get(c.req.param("id"));
    if (!ticket) return c.json({ error: "no such ticket" }, 404);
    const [events, children, decision] = await Promise.all([
      s.tickets.events(ticket.ticket_id),
      s.tickets.list({ parent: ticket.ticket_id, includeSynthetic: true, limit: 500 }),
      ticket.decision_id ? s.decisions.get(ticket.decision_id) : null,
    ]);
    return c.json({ ticket, events, children, decision });
  });
}
