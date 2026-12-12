import { ALLOWED_BY_STATE, type CampaignAllocation, type GatedAction } from "@ae/contracts";
import type { Storage } from "@ae/storage";

/**
 * The hard gate (PLAN-outbound.md §7): no lead is touched outside a campaign allocation Archie approved.
 * A business may be enriched, reported on, verified, searched for contacts, written to, lettered or sent
 * to only when:
 *   1. a `campaign_allocations` row exists for it (in the named campaign, when one is named);
 *   2. its `approval_id` resolves to Archie's recorded "approve" on an outbound plan, and the campaign's
 *      opportunity version is approved (or running) with a recorded owner approval of its own;
 *   3. the row's state allows the action (`ALLOWED_BY_STATE`).
 * Called at every entry point (tool registry, playbook runner, the opportunity touch's start, the graphs'
 * `allocation_gate` node, and send@1 again at send time), so one missing call doesn't open a hole. Read-only; agents can't change it (rule 14).
 */

export class AllocationRefused extends Error {
  constructor(
    readonly action: GatedAction,
    readonly business_id: string,
    readonly reason: string,
  ) {
    super(`not allowed to ${action} ${business_id}: ${reason}`);
  }
}

/** A Companies House number is the gb-ch alias; every other id is used as written. */
export function canonicalBusinessId(id: string): string {
  const t = id.trim();
  return /^[A-Z0-9]{8}$/i.test(t) ? `gb-ch:${t.toUpperCase()}` : t;
}

export interface GateQuery {
  business_id: string;
  /** The campaign (portfolio opportunity id). Absent: any approved campaign may cover the business. */
  opportunity_id?: string | null;
  action: GatedAction;
}

export interface GateResult {
  allowed: boolean;
  reason: string;
  allocation: CampaignAllocation | null;
}

const LIVE = new Set(["approved", "running", "scaled"]);

async function approvalHolds(storage: Storage, a: CampaignAllocation): Promise<string | null> {
  // The allocation itself: Archie's recorded answer to an outbound plan, nothing else.
  const approval = await storage.ownerApprovals.get(a.approval_id);
  if (!approval) return `approval ${a.approval_id} isn't a recorded owner approval`;
  const v = approval.value as { type?: string; option?: string } | null;
  if (approval.kind !== "decision" || v?.type !== "outbound_plan" || v?.option !== "approve")
    return `approval ${a.approval_id} isn't an approved outbound plan`;
  // The campaign it belongs to: that opportunity version must itself be approved and live.
  const opp = await storage.portfolio.opportunities.get(a.opportunity_id, a.version);
  if (!opp) return `campaign ${a.opportunity_id} v${a.version} doesn't exist`;
  if (!LIVE.has(opp.status) || !opp.approval_id)
    return `campaign ${a.opportunity_id} v${a.version} isn't approved (${opp.status})`;
  if (!(await storage.ownerApprovals.get(opp.approval_id)))
    return `campaign ${a.opportunity_id} v${a.version} has no recorded owner approval`;
  return null;
}

export async function checkAllocation(storage: Storage, q: GateQuery): Promise<GateResult> {
  const id = canonicalBusinessId(q.business_id);
  const rows = (await storage.campaignAllocations.forBusiness(id)).filter(
    (a) => !q.opportunity_id || a.opportunity_id === q.opportunity_id,
  );
  if (!rows.length)
    return {
      allowed: false,
      reason: q.opportunity_id
        ? `no allocation in campaign ${q.opportunity_id}`
        : "no approved campaign allocation",
      allocation: null,
    };
  let last = "";
  for (const a of rows) {
    const bad = await approvalHolds(storage, a);
    if (bad) {
      last = bad;
      continue;
    }
    if (!ALLOWED_BY_STATE[a.state].includes(q.action)) {
      last = `allocation is ${a.state}, which doesn't allow ${q.action}`;
      continue;
    }
    return { allowed: true, reason: "allocated", allocation: a };
  }
  return { allowed: false, reason: last, allocation: null };
}

/** Throws AllocationRefused unless the business is allocated for the action. */
export async function assertAllocated(storage: Storage, q: GateQuery): Promise<CampaignAllocation> {
  const r = await checkAllocation(storage, q);
  if (!r.allowed || !r.allocation)
    throw new AllocationRefused(q.action, canonicalBusinessId(q.business_id), r.reason);
  return r.allocation;
}
