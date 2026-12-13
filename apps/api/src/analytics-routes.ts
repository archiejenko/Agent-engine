import { outboundAnalytics } from "@ae/nodes";
import type { ManualRevenueRow, Storage } from "@ae/storage";
import type { Hono } from "hono";
import { z } from "zod";

/**
 * Core build Phase 4 (core-build-plan.md §4.4): the Analytics page's routes. Behind Access like every
 * /api route (public-host.ts).
 *
 * - GET  /api/analytics/outbound               spend, budgets, per-ICP rates, unit costs, revenue vs spend
 * - GET  /api/outbound/missions/:id/events     one campaign's email events (sent, bounced, replied, ...)
 * - GET  /api/revenue/manual                   the manual revenue entries
 * - POST /api/revenue/manual                   Archie types in money that arrived outside Stripe/x402
 *
 * The POST records a fact Archie states; it approves, spends and sends nothing, so it isn't a decision
 * (tests/cockpit-static.test.ts lists it). Entries are never edited: a mistake is fixed with a reversing
 * entry (the negative of the original, naming it), and an entry can be reversed only once.
 */
const Query = z.object({ synthetic: z.enum(["0", "1"]).optional() });
const OppId = z.string().regex(/^[A-Za-z0-9_:-]{3,80}$/);

export const ManualRevenueInput = z.strictObject({
  received_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date like 2026-12-13"),
  amount_gbp: z
    .number()
    .finite()
    .refine((x) => x !== 0, "an amount can't be zero")
    .refine((x) => Math.abs(x) <= 100_000, "at most £100,000 per entry")
    .refine((x) => Math.round(x * 100) === x * 100, "pounds and pence only"),
  market: z.enum(["UK", "US"]),
  note: z.string().trim().min(3).max(500),
  opportunity_id: z.string().min(1).max(80).nullable().optional(),
  ticket_id: z.string().min(1).max(80).nullable().optional(),
  business_id: z.string().min(1).max(80).nullable().optional(),
  reverses: z.string().min(1).max(80).nullable().optional(),
});

export class ManualRevenueError extends Error {}

/** Checks and records one entry. Returns the stored row. */
export async function addManualRevenue(
  storage: Storage,
  raw: unknown,
  o: { by: string; now: Date },
): Promise<ManualRevenueRow> {
  const x = ManualRevenueInput.parse(raw);
  const today = o.now.toISOString().slice(0, 10);
  if (x.received_on > today) throw new ManualRevenueError("received_on is in the future");
  if (x.reverses) {
    const orig = await storage.manualRevenue.get(x.reverses);
    if (!orig) throw new ManualRevenueError(`no entry ${x.reverses} to reverse`);
    if (orig.reverses) throw new ManualRevenueError("a reversing entry can't itself be reversed");
    if (await storage.manualRevenue.reversalOf(orig.entry_id))
      throw new ManualRevenueError(`${orig.entry_id} has already been reversed`);
    if (x.amount_gbp !== -orig.amount_gbp)
      throw new ManualRevenueError(
        `a reversal must be exactly -£${orig.amount_gbp.toFixed(2)} (the original's opposite)`,
      );
  } else if (x.amount_gbp < 0)
    throw new ManualRevenueError("a negative amount must name the entry it reverses");
  if (x.ticket_id && !(await storage.tickets.get(x.ticket_id)))
    throw new ManualRevenueError(`no ticket ${x.ticket_id}`);
  const row: ManualRevenueRow = {
    entry_id: `man_${crypto.randomUUID()}`,
    received_on: x.received_on,
    amount_gbp: x.amount_gbp,
    market: x.market,
    opportunity_id: x.opportunity_id ?? null,
    ticket_id: x.ticket_id ?? null,
    business_id: x.business_id ?? null,
    note: x.note,
    reverses: x.reverses ?? null,
    entered_by: o.by,
    entered_at: o.now.toISOString(),
  };
  await storage.manualRevenue.add(row);
  return row;
}

export function mountAnalytics(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  deps: {
    storage: (env: unknown) => Storage;
    // biome-ignore lint/suspicious/noExplicitAny: Hono context type is generic across runtimes.
    by: (c: any) => string;
    now?: () => Date;
  },
) {
  const now = () => deps.now?.() ?? new Date();
  app.get("/api/analytics/outbound", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    return c.json(
      await outboundAnalytics(deps.storage(c.env), {
        now: now(),
        includeSynthetic: q.data.synthetic === "1",
      }),
    );
  });
  app.get("/api/outbound/missions/:id/events", async (c) => {
    const id = OppId.safeParse(decodeURIComponent(c.req.param("id")));
    if (!id.success) return c.json({ error: "bad_id" }, 400);
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    return c.json({
      opens: "not tracked (decision I3)",
      events: await deps
        .storage(c.env)
        .outboundAnalytics.emailEvents(id.data, { includeSynthetic: q.data.synthetic === "1" }),
    });
  });
  app.get("/api/revenue/manual", async (c) => {
    const storage = deps.storage(c.env);
    const entries = await storage.manualRevenue.list({ limit: 200 });
    return c.json({
      label: "manual",
      total_gbp: Math.round(entries.reduce((s, e) => s + e.amount_gbp, 0) * 100) / 100,
      entries,
    });
  });
  app.post("/api/revenue/manual", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "bad_json" }, 400);
    }
    try {
      const row = await addManualRevenue(deps.storage(c.env), body, { by: deps.by(c), now: now() });
      return c.json({ entry: row }, 201);
    } catch (e) {
      if (e instanceof z.ZodError)
        return c.json({ error: "invalid", issues: e.issues.map((i) => i.message) }, 400);
      if (e instanceof ManualRevenueError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });
}
