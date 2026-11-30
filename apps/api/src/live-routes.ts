import { loadMissionsConfig } from "@ae/config";
import type { AgentActionRow } from "@ae/contracts";
import type { Storage } from "@ae/storage";
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";

/**
 * The live feed (missions plan §4): what agents are doing right now, from telemetry `agent_actions`.
 *
 * - GET /api/live: server-sent events. Polls the feed every `sse_poll_seconds` and closes after
 *   `sse_window_seconds` with a `retry:` hint, so a stream never holds a connection (or a database
 *   reader) for long; the browser reconnects with Last-Event-ID and carries on from there. Cloudflare
 *   docs (checked 2026-11-30): an HTTP Worker has no wall-time limit while the client stays connected.
 * - GET /api/live/recent: the same rows as JSON, for the 30-second polling fallback and first paint.
 *
 * Never cached (no KV): the live count is part of what Archie judges by. Simulated rows only with
 * ?synthetic=1 (rule 10). Rows were checked when written (reasons capped, nothing key-shaped).
 */

const Query = z.object({
  after: z.coerce.number().int().min(0).optional(),
  synthetic: z.enum(["0", "1"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export interface LiveStatus {
  /** One per action in progress (a start with no end yet, inside the live window). */
  agents_working: number;
  /** The actions in progress, newest first. */
  open: AgentActionRow[];
  window_seconds: number;
}

export async function liveStatus(
  storage: Storage,
  now: Date,
  includeSynthetic: boolean,
): Promise<LiveStatus> {
  const cfg = loadMissionsConfig();
  const open = await storage.agentActions.open(
    new Date(now.getTime() - cfg.live_window_seconds * 1000).toISOString(),
    { includeSynthetic },
  );
  return { agents_working: open.length, open, window_seconds: cfg.live_window_seconds };
}

export function mountLive(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  deps: {
    storage: (env: unknown) => Storage;
    now?: () => Date;
    /** Tests only: a shorter stream window and poll interval (seconds). */
    timing?: { windowS: number; pollS: number };
  },
) {
  const now = () => deps.now?.() ?? new Date();

  app.get("/api/live/recent", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request", issues: q.error.issues }, 400);
    c.header("cache-control", "no-store");
    const storage = deps.storage(c.env);
    const includeSynthetic = q.data.synthetic === "1";
    const limit = q.data.limit ?? loadMissionsConfig().live.batch;
    // First call (no cursor): the newest rows, oldest first. Later calls: everything after the cursor.
    const actions =
      q.data.after === undefined
        ? (await storage.agentActions.latest(limit, { includeSynthetic })).reverse()
        : await storage.agentActions.since(q.data.after, limit, { includeSynthetic });
    const cursor = actions.length
      ? (actions[actions.length - 1] as AgentActionRow).seq
      : (q.data.after ?? (await storage.agentActions.lastSeq()));
    return c.json({
      cursor,
      actions,
      status: await liveStatus(storage, now(), includeSynthetic),
      poll_seconds: loadMissionsConfig().live.poll_fallback_seconds,
    });
  });

  app.get("/api/live", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request", issues: q.error.issues }, 400);
    const storage = deps.storage(c.env);
    const includeSynthetic = q.data.synthetic === "1";
    const cfg = loadMissionsConfig();
    const header = Number(c.req.header("last-event-id"));
    let cursor = Number.isFinite(header) && header > 0 ? header : (q.data.after ?? null);
    c.header("cache-control", "no-store");
    return streamSSE(c, async (stream) => {
      let closed = false;
      stream.onAbort(() => {
        closed = true;
      });
      const started = Date.now();
      // No cursor: start from now (the page fetched /recent for the history).
      if (cursor === null) cursor = await storage.agentActions.lastSeq();
      let lastCount = -1;
      const windowMs = (deps.timing?.windowS ?? cfg.live.sse_window_seconds) * 1000;
      const pollMs = (deps.timing?.pollS ?? cfg.live.sse_poll_seconds) * 1000;
      while (!closed && Date.now() - started < windowMs) {
        const rows = await storage.agentActions.since(cursor, cfg.live.batch, { includeSynthetic });
        for (const r of rows) {
          await stream.writeSSE({ id: String(r.seq), event: "action", data: JSON.stringify(r) });
          cursor = r.seq;
        }
        const status = await liveStatus(storage, now(), includeSynthetic);
        if (status.agents_working !== lastCount || rows.length) {
          lastCount = status.agents_working;
          await stream.writeSSE({
            event: "status",
            data: JSON.stringify({ agents_working: status.agents_working, cursor }),
          });
        }
        await stream.sleep(pollMs);
      }
      // Close politely: the browser reconnects after `retry` ms, carrying the last id it saw.
      if (!closed)
        await stream.writeSSE({
          event: "bye",
          data: String(cursor),
          id: String(cursor),
          retry: 1000,
        });
    });
  });
}
