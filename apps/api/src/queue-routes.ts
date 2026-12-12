import { loadPlanConfig, loadSendRulesConfig } from "@ae/config";
import { BusinessId } from "@ae/contracts";
import { canonicalBusinessId } from "@ae/guardrails";
import { customerAccount, inboxCapacity, pullQueue } from "@ae/nodes";
import type { Storage } from "@ae/storage";
import type { Hono } from "hono";
import { z } from "zod";

/**
 * The send queue (outbound Phase 5, PLAN-outbound.md §8): GET /api/outbound/queue shows the next 7 days'
 * capacity and how it splits across origins, where approved businesses sit (waiting, queued, enriched,
 * held and why), live arms against the cap, and money spent on businesses never contacted. Read-only:
 * the split is computed without moving anything (the scheduled job does that).
 */
const Query = z.object({ synthetic: z.enum(["0", "1"]).optional() });

export async function queueView(
  storage: Storage,
  o: { includeSynthetic?: boolean; now?: Date } = {},
) {
  const cfg = loadSendRulesConfig();
  const preview = await pullQueue(storage, {
    now: o.now ?? new Date(),
    includeSynthetic: o.includeSynthetic ?? false,
    dryRun: true,
  });
  const arms = await storage.campaignAllocations.liveArms();
  const counts = await storage.campaignAllocations.counts();
  const byOrigin: Record<string, Record<string, number>> = {};
  for (const c of counts) {
    byOrigin[c.origin] ??= {};
    (byOrigin[c.origin] as Record<string, number>)[c.state] = c.n;
  }
  return {
    horizon_days: preview.horizon_days,
    capacity_per_day: preview.capacity_per_day,
    in_pipeline: preview.in_pipeline,
    slots: preview.slots,
    split: preview.split.shares,
    split_mode: preview.split.mode,
    split_why: preview.split.why,
    waiting: preview.waiting,
    next_pull: preview.per_origin,
    states: byOrigin,
    held: await storage.campaignAllocations.heldReasons(),
    arms: {
      live: new Set(arms.map((a) => `${a.origin}|${a.cell_id}|${a.opportunity_id}`)).size,
      cap: loadPlanConfig().arms_cap,
    },
    named_person_sends: cfg.lia_ref !== null,
    // Outbound Phase 6: capacity is read from the inboxes (limit minus today's sends; paused = 0).
    inboxes: [
      ...(await inboxCapacity(storage, "UK", o.now ?? new Date())),
      ...(await inboxCapacity(storage, "US", o.now ?? new Date())),
    ],
    never_contacted: await storage.businessSpend.neverContacted({ limit: 10 }),
  };
}

export function mountQueue(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  deps: { storage: (env: unknown) => Storage },
) {
  app.get("/api/outbound/queue", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    return c.json(
      await queueView(deps.storage(c.env), { includeSynthetic: q.data.synthetic === "1" }),
    );
  });
  // Outbound Phase 6: a customer's account (lifetime value, offers bought, cross-sell window). Read-only.
  app.get("/api/outbound/customers/:business_id", async (c) => {
    const raw = decodeURIComponent(c.req.param("business_id"));
    const id = BusinessId.safeParse(canonicalBusinessId(raw));
    if (!id.success) return c.json({ error: "bad_business_id" }, 400);
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    return c.json(
      await customerAccount(deps.storage(c.env), id.data, {
        now: new Date(),
        includeSynthetic: q.data.synthetic === "1",
      }),
    );
  });
}
