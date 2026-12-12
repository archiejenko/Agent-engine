import { BusinessId } from "@ae/contracts";
import { canonicalBusinessId } from "@ae/guardrails";
import { crmDetail, missionFor, missions, tracks } from "@ae/nodes";
import type { Storage } from "@ae/storage";
import type { Hono } from "hono";
import { z } from "zod";

/**
 * Outbound Phase 7 (PLAN-outbound.md §11 Phase 7): the cockpit's read routes. Every one is read-only:
 * nothing here decides, sends, spends or moves an allocation. Cards are resolved only through
 * /api/decisions/:id/decide. Holdout fields never appear (rule 22).
 *
 * - GET /api/outbound/missions            every campaign with its funnel and cost per step
 * - GET /api/outbound/missions/:id        one campaign (opportunity id)
 * - GET /api/outbound/tracks              icp / signal / local side by side
 * - GET /api/outbound/crm/:business_id    the CRM row's outbound fields
 * - GET /api/outbound/command             Command's headline and KPIs
 */
const Query = z.object({ synthetic: z.enum(["0", "1"]).optional() });
const OppId = z.string().regex(/^[A-Za-z0-9_:-]{3,80}$/);

/** Command's headline and KPIs: one sentence and a few numbers, all counted in code. */
export async function commandView(storage: Storage) {
  const all = await missions(storage);
  const t = await tracks(storage);
  const sum = (f: (m: (typeof all)[number]) => number) => all.reduce((s, m) => s + f(m), 0);
  const step = (m: (typeof all)[number], k: string) =>
    m.funnel.find((x) => x.step === k)?.count ?? 0;
  const kpis = {
    missions: all.length,
    approved: sum((m) => step(m, "approved")),
    sent: sum((m) => step(m, "sent")),
    replied: sum((m) => step(m, "replied")),
    positive: sum((m) => step(m, "positive")),
    paid: sum((m) => step(m, "paid")),
    held: sum((m) => m.held),
    spend_gbp: Math.round(sum((m) => m.spend.real_gbp) * 100) / 100,
    paid_gbp: Math.round(t.tracks.reduce((s, x) => s + x.paid_gbp, 0) * 100) / 100,
  };
  const open = await storage.decisions.list({ status: "open", limit: 500 });
  const headline =
    all.length === 0
      ? "No campaign is running yet. Approve a plan on the Map to start one."
      : `${kpis.missions} campaign${kpis.missions === 1 ? "" : "s"}: ${kpis.sent} sent, ${kpis.replied} replied, ${kpis.paid} paid. ${open.length} thing${open.length === 1 ? "" : "s"} need${open.length === 1 ? "s" : ""} you.`;
  return { headline, kpis, needs_you: open.length };
}

export function mountCockpit(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  deps: { storage: (env: unknown) => Storage },
) {
  app.get("/api/outbound/missions", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    return c.json({
      missions: await missions(deps.storage(c.env), {
        includeSynthetic: q.data.synthetic === "1",
      }),
    });
  });
  app.get("/api/outbound/missions/:id", async (c) => {
    const id = OppId.safeParse(decodeURIComponent(c.req.param("id")));
    if (!id.success) return c.json({ error: "bad_id" }, 400);
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    const m = await missionFor(deps.storage(c.env), id.data, {
      includeSynthetic: q.data.synthetic === "1",
    });
    return m ? c.json(m) : c.json({ error: "not_found" }, 404);
  });
  app.get("/api/outbound/tracks", async (c) => c.json(await tracks(deps.storage(c.env))));
  app.get("/api/outbound/crm/:business_id", async (c) => {
    const raw = decodeURIComponent(c.req.param("business_id"));
    const id = BusinessId.safeParse(canonicalBusinessId(raw));
    if (!id.success) return c.json({ error: "bad_business_id" }, 400);
    return c.json(await crmDetail(deps.storage(c.env), id.data, { now: new Date() }));
  });
  app.get("/api/outbound/command", async (c) => c.json(await commandView(deps.storage(c.env))));
}
