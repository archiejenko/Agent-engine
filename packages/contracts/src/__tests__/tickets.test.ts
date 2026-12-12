import { describe, expect, it } from "vitest";
import {
  CLOSED_STATUSES,
  canTransition,
  NewTicket,
  TICKET_TRANSITIONS,
  TicketStatus,
} from "../tickets.ts";

describe("ticket contract", () => {
  it("fills safe defaults and refuses unknown fields", () => {
    const t = NewTicket.parse({ type: "task", title: "x", summary: "", created_by: "archie" });
    expect(t).toMatchObject({ priority: "normal", budget_cap_gbp: 0, synthetic: false });
    expect(() => NewTicket.parse({ ...t, status: "approved" })).toThrow();
  });

  it("a cost needs both its number and its basis", () => {
    const base = { type: "idea", title: "x", summary: "", created_by: "planner" };
    expect(NewTicket.safeParse({ ...base, cost_to_serve_gbp: 5 }).success).toBe(false);
    expect(NewTicket.safeParse({ ...base, cost_to_acquire_basis: "assumed" }).success).toBe(false);
    expect(
      NewTicket.safeParse({
        ...base,
        cost_to_serve_gbp: 5,
        cost_to_serve_basis: "assumed",
        cost_to_acquire_gbp: 9,
        cost_to_acquire_basis: "estimated",
      }).success,
    ).toBe(true);
    expect(NewTicket.safeParse({ ...base, budget_cap_gbp: -1 }).success).toBe(false);
  });

  it("the transition table covers every status; closed ones lead nowhere; nothing moves to itself", () => {
    expect(Object.keys(TICKET_TRANSITIONS).sort()).toEqual([...TicketStatus.options].sort());
    for (const s of CLOSED_STATUSES) expect(TICKET_TRANSITIONS[s]).toEqual([]);
    for (const s of TicketStatus.options) expect(canTransition(s, s)).toBe(false);
    expect(canTransition("proposed", "done")).toBe(false);
    expect(canTransition("blocked", "awaiting_approval")).toBe(true);
  });
});
