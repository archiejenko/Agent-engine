import { type InfraConfig, loadDecisionsConfig } from "@ae/config";
import type { AllocationState, Market, PlanCampaign } from "@ae/contracts";
import { canonicalBusinessId } from "@ae/guardrails";
import type { Storage } from "@ae/storage";
import { decide } from "./decisions.ts";

/**
 * TESTS AND GATES ONLY (an architecture test refuses any other importer): puts businesses into an
 * approved campaign the way production does, through a real `outbound_plan` decision decided on the one
 * recorded-approval path, then moves them to `state` (default `queued`, which allows a send). Older tests
 * that send to a business use it, because since outbound Phase 3 nothing is sent to a business outside an
 * approved campaign (PLAN-outbound.md §7).
 */
export async function allocateForTest(
  storage: Storage,
  cfg: InfraConfig,
  businesses: string[],
  o: {
    state?: AllocationState;
    market?: Market;
    campaign?: string;
    synthetic?: boolean;
    /** Join an existing opportunity version (e.g. `opp_test`) instead of a new campaign. */
    target?: { opportunity_id: string; version: number };
    /** Outbound Phase 5: the origin (a signal campaign has no cells and needs a target). */
    origin?: "icp" | "signal" | "local";
  } = {},
): Promise<{ opportunity_id: string; version: number; approval_id: string }> {
  const ids = [...new Set(businesses.map(canonicalBusinessId))];
  const market = o.market ?? (ids.every((i) => i.startsWith("us-")) ? "US" : "UK");
  const slug = (o.campaign ?? `test_${crypto.randomUUID().slice(0, 8)}`).toLowerCase();
  const campaign: PlanCampaign = {
    campaign_id: `cmp_${slug}`,
    version: 1,
    market,
    offer_id: "web_build",
    origin: o.origin ?? "local",
    channel: "email",
    cells:
      o.origin === "signal"
        ? []
        : [
            {
              cell_id: `${market}:${market === "UK" ? "E08000003" : "12057"}:test_cell`,
              region_name: "Test",
              maps_category: "Test",
              data_hash: "testhash00",
              eligible: ids.length,
              allocated: ids.length,
              burn_share: 1,
              margin_gbp: 0,
            },
          ],
    business_ids: ids,
    allocation: ids.length,
    letter_only: 0,
    cost: { per_lead_gbp: 0, enrichment_gbp: 0, send_gbp: 0, total_gbp: 0 },
    expected: {
      p_paid: 0,
      replies: { low: 0, mid: 0, high: 0 },
      sales: { low: 0, mid: 0, high: 0 },
      margin_gbp: 0,
      payback: "test",
    },
    capacity: { sends_per_day: 0, inboxes_needed: 0 },
    // The campaign ticket's cap (core Phase 4); £100 = the routed default before campaign tickets.
    stage_gate: { sends: 1000, spend_cap_gbp: 100, pass: "test", kill: "test" },
    assumed: true,
    target: o.target ?? null,
    edited: null,
  };
  const planId = `plan_test_${slug}`;
  const synthetic = o.synthetic ?? true;
  const x = await storage.decisions.open({
    type: "outbound_plan",
    source_ref: `plan:${planId}`,
    summary: "Test plan",
    money_at_stake_gbp: 0,
    money_kind: "none",
    options: [
      { key: "approve", label: "Approve", effect: "test" },
      { key: "reject", label: "Reject", effect: "test" },
    ],
    recommended: "approve",
    safe_default: "reject",
    deadline: new Date(Date.now() + 86_400_000).toISOString(),
    context: { plan_id: planId },
    synthetic,
  });
  await storage.plans.put({
    plan_id: planId,
    inputs_hash: planId,
    campaigns: [campaign],
    decision_id: x.id,
    status: "proposed",
    synthetic,
    created_at: new Date().toISOString(),
  });
  const decided = await decide(
    { storage, cfg, dcfg: loadDecisionsConfig() },
    x.id,
    "approve",
    "archie",
  );
  const opportunityId = o.target?.opportunity_id ?? `opp_${campaign.campaign_id}`;
  const state = o.state ?? "queued";
  if (state !== "approved")
    for (const id of ids)
      await storage.campaignAllocations.setState(opportunityId, id, state, {
        reason: "test setup",
        actor: "test",
        at: new Date().toISOString(),
      });
  return {
    opportunity_id: opportunityId,
    version: o.target?.version ?? 1,
    approval_id: decided.approval_id as string,
  };
}
