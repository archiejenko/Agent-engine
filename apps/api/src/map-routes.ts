import { endPhase, phaseEnded } from "@ae/infra";
import { cellDetail, mapView, PHASE8, phase8Preflight } from "@ae/nodes";
import type { Storage } from "@ae/storage";
import type { Hono } from "hono";
import { z } from "zod";

/**
 * The Market Map (outbound Phase 2): GET /api/map/cells (every cell, the mapping budget) and
 * GET /api/map/cells/:id (registry vs Maps, coverage, densities, offer fit with ASSUMED expected margin,
 * lead burn, runs and cost). Read-only; every figure is computed in packages/nodes, never here.
 * Simulated rows only with ?synthetic=1 (rule 10).
 */
const Query = z.object({
  market: z.enum(["UK", "US"]).optional(),
  synthetic: z.enum(["0", "1"]).optional(),
});
const CellId = z.string().regex(/^(UK|US):[A-Z0-9]{2,12}:[a-z0-9_]{1,60}$/);

export function mountMap(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  deps: {
    storage: (env: unknown) => Storage;
    /** Who is asking (the Access user); only used to label a recorded phase end. */
    // biome-ignore lint/suspicious/noExplicitAny: Hono context type is generic across runtimes.
    by?: (c: any) => string;
  },
) {
  // Outbound Phase 8 preflight (Archie, 2026-12-07): the same checks the map_cells job runs before it
  // spends anything, and each standing cell's state ("waiting for CH data" for a held UK cell).
  app.get("/api/map/preflight", async (c) =>
    c.json(await phase8Preflight({ storage: deps.storage(c.env), now: new Date() })),
  );

  /**
   * Records that Phase 8 has ended (Archie's "End Phase 8" button). It approves no spend or send:
   * mapping's temporary S2 tier reverts to S0 on its next read, and the Phase 8 preflight stops applying
   * (mapping is then held by the kill switches, the source connection and the mapping budget, as before
   * Phase 8). Needs the exact confirmation phrase so a stray click can't send it.
   */
  app.post("/api/map/phase8/end", async (c) => {
    const body = z
      .strictObject({ confirm: z.literal("end phase 8") })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    const s = deps.storage(c.env);
    if (await phaseEnded(s, PHASE8)) return c.json({ ended: true, already: true });
    await endPhase(s, PHASE8, deps.by?.(c) ?? "archie (dashboard)", new Date().toISOString());
    return c.json({ ended: true, already: false });
  });

  app.get("/api/map/cells", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    return c.json(
      await mapView(deps.storage(c.env), {
        ...(q.data.market ? { market: q.data.market } : {}),
        includeSynthetic: q.data.synthetic === "1",
      }),
    );
  });

  app.get("/api/map/cells/:id", async (c) => {
    const id = CellId.safeParse(c.req.param("id"));
    const q = Query.safeParse(c.req.query());
    if (!id.success || !q.success) return c.json({ error: "bad_cell_id" }, 400);
    const d = await cellDetail(deps.storage(c.env), id.data, {
      includeSynthetic: q.data.synthetic === "1",
    });
    return d ? c.json(d) : c.json({ error: "not_found" }, 404);
  });
}
