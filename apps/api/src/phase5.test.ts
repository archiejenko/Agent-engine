import { rawOpportunity1 } from "@ae/config";
import { decide } from "@ae/infra";
import type { DecisionRow, StoredTask } from "@ae/storage";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { entity, opportunityHarness } from "./gates/opportunity-harness.ts";

/**
 * v4 Phase 5 end to end, on the hosted opportunity graph (fake model, fake email, dry-run): every cost
 * of a touch is tagged with its opportunity and a cost kind; real touches get their price arm from the
 * bandit and the holdout keeps hash assignment; the P&L panel reads the ledgers.
 */
function priced() {
  // biome-ignore lint/suspicious/noExplicitAny: a test sets the prices Archie will set.
  const raw = structuredClone(rawOpportunity1()) as Record<string, any>;
  raw.arms.price = [
    { arm: "P1", monthly_gbp: 49, assumed: false },
    { arm: "P2", monthly_gbp: 99, assumed: false },
  ];
  raw.route.offer.setup_gbp = 150;
  return raw;
}

describe("v4 Phase 5 on the hosted opportunity graph", () => {
  it("costs carry the opportunity and a kind; the arm comes from the bandit; the holdout keeps the hash", async () => {
    const h = await opportunityHarness({ raw: priced(), synthetic: false });
    await h.sign();
    await h.seed(1);
    const t = (await h.service.startOpportunityTouch(entity(1), { holdout: false }))
      .task as StoredTask;
    await h.drain();
    await decide(h.dd, ((await h.card(t.task_id)) as DecisionRow).id, "approve", "archie");
    await h.drain();
    const [touch] = await h.storage.touchesForBusiness(`gb-ch:${entity(1)}`);
    expect(touch?.arm_policy).toBe("bandit");
    expect(["P1", "P2"]).toContain(touch?.price_arm);
    const oppId = touch?.opportunity_id as string;
    const costs = await h.storage.costEvents.forOpportunity(oppId);
    expect(costs.length).toBeGreaterThan(0);
    expect(costs.every((e) => e.opportunity_id === oppId)).toBe(true);
    expect(costs.every((e) => e.cost_kind === "acquisition")).toBe(true);
    expect(new Set(costs.map((e) => e.node_id))).toContain("write_message@1");

    // The holdout: hash assignment, outside the bandit.
    await h.seed(2);
    const ts2 = await h.service.startOpportunityTouch(entity(2), { holdout: true });
    const st = (ts2.task as StoredTask).state as {
      opportunity_inputs: { touch: { arm_policy: string } };
    };
    expect(st.opportunity_inputs.touch.arm_policy).toBe("holdout");

    // The P&L panel lists the opportunity; its costs are simulated here (fake model), so they only
    // show with synthetic=1.
    const app = createApp({ runtime: "node", storage: () => h.storage });
    const real = (await (await app.request("/api/panels/portfolio_pnl")).json()) as {
      rows: { key: string; spend_gbp: number; kind: string }[];
    };
    expect(real.rows.find((r) => r.key === oppId)).toMatchObject({ spend_gbp: 0, kind: "real" });
    const sim = (await (await app.request("/api/panels/portfolio_pnl?synthetic=1")).json()) as {
      rows: { key: string; spend_gbp: number; kind: string }[];
    };
    expect(sim.rows.find((r) => r.key === oppId)?.kind).toBe("synthetic");
  });
});
