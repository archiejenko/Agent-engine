import {
  loadAllocatorConfig,
  loadOffersConfig,
  loadOriginsConfig,
  loadPlanConfig,
} from "@ae/config";
import { createTicket, requestApproval } from "@ae/infra";
import type { Storage, TicketRow } from "@ae/storage";
import { ideaCosts } from "./outbound-tickets.ts";
import { costPerLead } from "./plan-generate.ts";

/**
 * Archie's decision 1 (2026-12-13): the website build stays the offer for research ideas, and its cost
 * to serve and the 1-in-300 conversion rate stay marked ASSUMED. Once there are 30 days of REAL reply
 * and conversion data (the first real send on the offer is 30 or more days old), ONE idea card is
 * raised proposing updated figures, worked out in code from the ledger only (rule 12):
 *
 * - P(paid): the Beta posterior mean, (prior α + paid) ÷ (prior α + prior β + real sends), with the
 *   allocator's assumed prior Beta(1, 299). Real data moves it; with no sales it can only fall.
 * - Cost to serve: real "serve" spend on the businesses that paid ÷ the number that paid. With no sale
 *   yet it can't be measured, so the assumed figure is kept and says so.
 * - Cost to acquire: real acquisition spend ÷ paid when there are sales; otherwise cost per lead ÷ the
 *   proposed P(paid) (estimated).
 *
 * Nothing changes by itself: the figures live in offers.json and allocator.json (config, not code), so
 * approving the card is Archie's go-ahead to change them in a new config version. The card is raised
 * once per offer version (an idempotent subject), with every count it used written on it.
 */
export const OFFER_FIGURES_MIN_DAYS = 30;
const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;

export const offerFiguresSubject = (offerId: string, version: number) =>
  `offer_figures:${offerId}@${version}`;

export async function proposeOfferFigures(
  storage: Storage,
  o: { now: Date },
): Promise<{ raised: TicketRow | null; reason: string }> {
  const offerId = loadOriginsConfig().icp_research.idea_offer_id;
  const offer = loadOffersConfig().offers.find((x) => x.offer_id === offerId);
  if (!offer) return { raised: null, reason: `offer ${offerId} isn't in offers.json` };
  const subject = offerFiguresSubject(offer.offer_id, offer.version);
  if (await storage.tickets.bySubject(subject, "idea"))
    return { raised: null, reason: "already raised for this offer version" };
  const ev = await storage.offerFigures.evidence(offer.offer_id);
  if (!ev.first_send_at) return { raised: null, reason: "no real sends yet" };
  const days = (o.now.getTime() - Date.parse(ev.first_send_at)) / DAY;
  if (days < OFFER_FIGURES_MIN_DAYS)
    return {
      raised: null,
      reason: `${Math.floor(days)} of ${OFFER_FIGURES_MIN_DAYS} days of real data so far`,
    };

  const prior = loadAllocatorConfig().ranking.prior;
  const p = (prior.alpha + ev.paid) / (prior.alpha + prior.beta + ev.sends);
  const now = ideaCosts();
  const serveMeasured = ev.paid > 0;
  const serve = serveMeasured ? r2(ev.serve_gbp / ev.paid) : offer.cost_to_serve_gbp;
  const acquire =
    ev.paid > 0 ? r2(ev.acquisition_gbp / ev.paid) : r2(costPerLead(offer, loadPlanConfig()) / p);
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
  const working = [
    `From ${ev.sends} real sends since ${ev.first_send_at.slice(0, 10)} (${Math.floor(days)} days): ${ev.replies} replies (${ev.positive_replies} positive), ${ev.paid} paid.`,
    `P(paid): (${prior.alpha} + ${ev.paid}) ÷ (${prior.alpha} + ${prior.beta} + ${ev.sends}) = ${pct(p)} a send, against the assumed ${pct(prior.alpha / (prior.alpha + prior.beta))} (1 in 300).`,
    serveMeasured
      ? `Cost to serve: £${ev.serve_gbp.toFixed(2)} real serve spend ÷ ${ev.paid} paid = £${serve.toFixed(2)} (now £${offer.cost_to_serve_gbp.toFixed(2)}, assumed).`
      : `Cost to serve: no sale yet, so it can't be measured; it stays £${offer.cost_to_serve_gbp.toFixed(2)}, assumed.`,
    ev.paid > 0
      ? `Cost to acquire: £${ev.acquisition_gbp.toFixed(2)} real acquisition spend ÷ ${ev.paid} paid = £${acquire.toFixed(2)} (now £${now.cost_to_acquire_gbp.toFixed(2)}).`
      : `Cost to acquire: cost per lead ÷ the proposed P(paid) = £${acquire.toFixed(2)} (estimated; now £${now.cost_to_acquire_gbp.toFixed(2)}).`,
    "Approving this is your go-ahead to put these figures in offers.json and allocator.json as a new config version; nothing changes by itself.",
  ].join("\n");
  const t = await createTicket(
    { storage, now: () => o.now },
    {
      type: "idea",
      title: `Update the ${offer.name} figures from ${Math.floor(days)} days of real data`.slice(
        0,
        200,
      ),
      summary: working,
      created_by: "system",
      assigned_agent: "researcher",
      subject_ref: subject,
      cost_to_serve_gbp: serve,
      cost_to_serve_basis: serveMeasured ? "real" : "assumed",
      cost_to_acquire_gbp: acquire,
      cost_to_acquire_basis: ev.paid > 0 ? "real" : "estimated",
      market: "UK",
      synthetic: false,
    },
  );
  await storage.tickets.addEvent({
    event_id: `${t.ticket_id}:evidence`,
    ticket_id: t.ticket_id,
    at: o.now.toISOString(),
    actor: "system",
    kind: "comment",
    body: {
      evidence: { ...ev, proposed_p_paid: p, prior },
      note: "Counts from the ledger tables only (touches, replies, opportunity_sales, cost_events); dry-run, synthetic and holdout rows excluded.",
    },
    synthetic: false,
  });
  await requestApproval({ storage, now: () => o.now }, t.ticket_id, {
    actor: "system",
    money_at_stake_gbp: 0,
  });
  return { raised: (await storage.tickets.get(t.ticket_id)) as TicketRow, reason: "raised" };
}
