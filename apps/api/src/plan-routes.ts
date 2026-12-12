import type { PlanCampaign } from "@ae/contracts";
import { CAPACITY_TYPE, PLAN_TYPE } from "@ae/nodes";
import type { DecisionRow, PlanRow, Storage } from "@ae/storage";
import type { Hono } from "hono";
import { z } from "zod";

/**
 * The outbound plan (outbound Phase 3, PLAN-outbound.md §9): GET /api/outbound/plan returns the plan
 * waiting for Archie (its campaigns, the card to decide, and the capacity card if inboxes are short) and
 * the last few plans. Read-only: Archie answers only through POST /api/decisions/:id/decide (rule 18),
 * with `exclude` for campaigns left out and `edited_text` (PlanEdits JSON) for narrowed ones. Every
 * figure was computed by plan_generate@1, never here. Simulated plans only with ?synthetic=1 (rule 10).
 */
const Query = z.object({ synthetic: z.enum(["0", "1"]).optional() });

const card = (d: DecisionRow | null) =>
  d
    ? {
        id: d.id,
        type: d.type,
        summary: d.summary,
        status: d.status,
        options: d.options,
        recommended: d.recommended,
        safe_default: d.safe_default,
        deadline: d.deadline,
        money_at_stake_gbp: d.money_at_stake_gbp,
        money_kind: d.money_kind,
        context: d.context,
        chosen_option: d.chosen_option,
        decided_at: d.decided_at,
      }
    : null;

export async function planView(storage: Storage, o: { includeSynthetic?: boolean } = {}) {
  const keep = (p: PlanRow) => o.includeSynthetic || !p.synthetic;
  const open = await storage.plans.open();
  const decision = open?.decision_id ? await storage.decisions.get(open.decision_id) : null;
  const live = open && keep(open) && decision?.status === "open" && decision.type === PLAN_TYPE;
  const history = (await storage.plans.recent(10)).filter(keep);
  return {
    open: live
      ? {
          plan_id: open.plan_id,
          created_at: open.created_at,
          campaigns: open.campaigns as PlanCampaign[],
          decision: card(decision),
          capacity: card(
            await storage.decisions.openFor(CAPACITY_TYPE, `capacity:${open.plan_id}`),
          ),
        }
      : null,
    history: await Promise.all(
      history.map(async (p) => {
        const d = p.decision_id ? await storage.decisions.get(p.decision_id) : null;
        const cs = p.campaigns as PlanCampaign[];
        return {
          plan_id: p.plan_id,
          status: p.status,
          created_at: p.created_at,
          decided_at: p.decided_at ?? null,
          chosen_option: d?.chosen_option ?? null,
          decided_by: d?.status === "defaulted" ? "safe default" : (d?.decided_by ?? null),
          campaigns: cs.length,
          businesses: cs.reduce((s, c) => s + c.allocation, 0),
          total_gbp: Math.round(cs.reduce((s, c) => s + c.cost.total_gbp, 0) * 100) / 100,
          synthetic: p.synthetic,
        };
      }),
    ),
  };
}

export function mountPlan(
  // biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic across runtimes.
  app: Hono<any>,
  deps: { storage: (env: unknown) => Storage },
) {
  app.get("/api/outbound/plan", async (c) => {
    const q = Query.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "bad_request" }, 400);
    return c.json(
      await planView(deps.storage(c.env), { includeSynthetic: q.data.synthetic === "1" }),
    );
  });
}
