import type { Storage } from "@ae/storage";

/**
 * Archie's hard precondition (Phase 4 approval, item 3): **no opportunity may enter `distribute`, or
 * any stage after it, until its sales are linked to it**, so `paid`, `revenue_gbp` and `margin_per_gbp`
 * measure this opportunity's own money and not a default of 0.
 *
 * Today payments (Stripe, x402) land in the old ledger, which carries no v4 opportunity id, so nothing
 * is linked and this always answers "not linked". The linking itself is built in the phase after 4b;
 * it replaces the body of this function with a real check against storage. Until then there is no way
 * around it: the lifecycle's write path (`applyTransition`) calls this itself and never trusts a caller.
 */
export interface SalesLink {
  linked: boolean;
  why: string;
}

export const SALES_UNLINKED =
  "sales aren't linked to this opportunity yet (payments carry no v4 opportunity id)";

/** Stages that need linked sales: distribute and everything after it. */
export const NEEDS_SALES_LINK = ["distribute", "serve", "scale"] as const;

export async function salesLinkage(
  _storage: Storage,
  _opportunity_id: string,
  _version: number,
): Promise<SalesLink> {
  return { linked: false, why: SALES_UNLINKED };
}
