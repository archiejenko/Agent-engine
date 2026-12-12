import { loadMappingConfig, loadOffersConfig } from "@ae/config";
import type { NextBestOfferConfig, NodeResult, OffersConfig } from "@ae/contracts";
import { canonicalBusinessId } from "@ae/guardrails";
import { memberSignals } from "./market-map.ts";
import { done, failed, type NodeEnv } from "./types.ts";

/**
 * next_best_offer@1 (outbound Phase 5, PLAN-outbound.md §8). Deterministic, £0, no model. Every offer is
 * scored from the business's signals (weights in offers.json, ASSUMED); only a fulfilment-ready offer can
 * be picked (D6: web_build only at start), so a non-ready offer is never sent. One offer per contact
 * window: a business sent an offer in the last `contact_window_days` keeps that offer.
 */

export interface OfferScore {
  offer_id: string;
  score: number;
  ready: boolean;
  triggers: string[];
}

export interface NextBestOfferOutput {
  business_id: string;
  signals: string[];
  scores: OfferScore[];
  pick: string | null;
  why: string;
}

/** Score every offer (pure). Ties go to the order offers are listed in config. */
export function scoreOffers(
  signals: Set<string>,
  offers: OffersConfig,
  nbo: NextBestOfferConfig,
): OfferScore[] {
  return offers.offers.map((o) => {
    const triggers = o.trigger_signals.filter((t) => signals.has(t));
    return {
      offer_id: o.offer_id,
      score: triggers.reduce((s, t) => s + (nbo.weights[t] ?? 1), 0),
      ready: o.fulfilment_ready,
      triggers,
    };
  });
}

/** The pick: the best-scoring ready offer with at least one trigger, or the window's offer (pure). */
export function pickOffer(
  scores: OfferScore[],
  windowOffer: string | null,
): { pick: string | null; why: string } {
  if (windowOffer) {
    const w = scores.find((s) => s.offer_id === windowOffer);
    if (w?.ready)
      return { pick: windowOffer, why: `already offered ${windowOffer} in this contact window` };
    return {
      pick: null,
      why: `offered ${windowOffer} in this contact window, and it isn't ready now`,
    };
  }
  let best: OfferScore | null = null;
  for (const s of scores) if (s.ready && s.score > 0 && (!best || s.score > best.score)) best = s;
  if (!best) {
    const unready = scores.filter((s) => !s.ready && s.score > 0).map((s) => s.offer_id);
    return {
      pick: null,
      why: unready.length
        ? `only offers we can't fulfil yet fit (${unready.join(", ")})`
        : "no offer's triggers fit",
    };
  }
  return { pick: best.offer_id, why: `${best.offer_id} fits: ${best.triggers.join(", ")}` };
}

export async function nextBestOfferNode(
  input: { business_id: string },
  env: NodeEnv,
  o: { offers?: OffersConfig } = {},
): Promise<NodeResult<NextBestOfferOutput>> {
  const offers = o.offers ?? loadOffersConfig();
  const nbo = offers.next_best_offer;
  if (!nbo) return failed("bad_input", "offers.json has no next_best_offer weights");
  const id = canonicalBusinessId(input.business_id);
  const signals = new Set<string>();
  const sig = loadMappingConfig().signals;
  for (const m of await env.storage.cellMembers.forBusiness(id))
    for (const x of memberSignals(m, sig)) signals.add(x);
  for (const v of await env.storage.originSignals.valuesFor(id))
    for (const e of nbo.engine_signals)
      if (
        v.definition_id.split("@")[0] === e.definition_id &&
        v.value !== null &&
        v.value >= e.min_value
      )
        signals.add(e.signal);
  const since = new Date(env.now().getTime() - nbo.contact_window_days * 86_400_000).toISOString();
  const scores = scoreOffers(signals, offers, nbo);
  const { pick, why } = pickOffer(scores, await env.storage.touchHistory.lastOffer(id, since));
  return done({ business_id: id, signals: [...signals].sort(), scores, pick, why });
}
