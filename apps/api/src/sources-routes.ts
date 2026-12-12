import type { Storage } from "@ae/storage";
import type { Hono } from "hono";
import { z } from "zod";

/**
 * Controls → Sources (go-live, Archie 2026-12-12). Lists the source registry's rows and lets Archie
 * connect or disconnect one. Connecting is a reviewed non-approval write (rule 18): it approves no spend
 * or send. Spending still needs the key, pinned tools, the switches and the preflight. Each change needs
 * the source's id typed back exactly, so a stray click can't send it, and it raises an alert so the
 * change is on record.
 */
const SourceId = z.string().regex(/^[a-z0-9_]{2,60}$/);

export function mountSources(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  deps: {
    storage: (env: unknown) => Storage;
    // biome-ignore lint/suspicious/noExplicitAny: Hono context type is generic across runtimes.
    by?: (c: any) => string;
  },
) {
  app.get("/api/sources", async (c) => {
    const rows = await deps.storage(c.env).vault.sources.list();
    return c.json({
      sources: rows.map((s) => ({
        source_id: s.source_id,
        name: s.name,
        market: s.market,
        kind: s.kind,
        lane: s.lane,
        health: s.health,
        connected: s.connected,
        connected_at: s.connected_at,
      })),
    });
  });

  for (const action of ["connect", "disconnect"] as const)
    app.post(`/api/sources/:id/${action}`, async (c) => {
      const id = SourceId.safeParse(c.req.param("id"));
      const body = z
        .strictObject({ confirm: z.string() })
        .safeParse(await c.req.json().catch(() => null));
      if (!id.success || !body.success) return c.json({ error: "bad_request" }, 400);
      if (body.data.confirm.trim() !== id.data)
        return c.json({ error: "confirm_mismatch", detail: `type ${id.data} to confirm` }, 400);
      const storage = deps.storage(c.env);
      if (!(await storage.vault.sources.get(id.data))) return c.json({ error: "not_found" }, 404);
      const by = deps.by?.(c) ?? "archie (dashboard)";
      if (action === "connect") await storage.vault.sources.connect(id.data, `dashboard: ${by}`);
      else await storage.vault.sources.disconnect(id.data);
      await storage.alerts.raise(
        "source_connection",
        `${id.data} ${action === "connect" ? "connected" : "disconnected"} by ${by}`,
        { by, source_id: id.data },
      );
      const row = await storage.vault.sources.get(id.data);
      return c.json({ source_id: id.data, connected: row?.connected ?? false });
    });
}
