import { cellDetail, mapView } from "@ae/nodes";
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
  deps: { storage: (env: unknown) => Storage },
) {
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
