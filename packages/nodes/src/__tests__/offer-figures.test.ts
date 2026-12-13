import { loadOffersConfig, loadPlanConfig } from "@ae/config";
import type { OfferEvidence, Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { describe, expect, it } from "vitest";
import {
  OFFER_FIGURES_MIN_DAYS,
  offerFiguresSubject,
  proposeOfferFigures,
} from "../offer-figures.ts";
import { costPerLead } from "../plan-generate.ts";

/**
 * Archie's decision 1 (2026-12-13): the website build stays the research-idea offer with ASSUMED figures
 * (cost to serve £40, 1 sale in 300 sends) until there are 30 days of real data; then ONE idea card
 * proposes updated figures. The ledger read is tested in packages/storage (offer-figures.test.ts); here
 * the evidence is fixed so every figure can be checked by hand.
 */

const NOW = new Date("2026-12-13T09:00:00.000Z");
const offer = loadOffersConfig().offers.find((o) => o.offer_id === "web_build");
if (!offer) throw new Error("web_build missing from offers.json");

const none: OfferEvidence = {
  first_send_at: null,
  sends: 0,
  replies: 0,
  positive_replies: 0,
  paid: 0,
  sale_ids: [],
  acquisition_gbp: 0,
  serve_gbp: 0,
  sample_touch_ids: [],
};
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

async function withEvidence(ev: OfferEvidence): Promise<Storage> {
  const s = await openSqliteStorage(":memory:");
  // Swap the ledger read for fixed evidence; everything else is the real storage.
  (s as unknown as { offerFigures: { evidence: () => Promise<OfferEvidence> } }).offerFigures = {
    evidence: async () => ev,
  };
  return s;
}

describe("proposeOfferFigures (decision 1)", () => {
  it("raises nothing before any real send", async () => {
    const s = await withEvidence(none);
    const r = await proposeOfferFigures(s, { now: NOW });
    expect(r).toEqual({ raised: null, reason: "no real sends yet" });
    expect(await s.tickets.list({ type: "idea" })).toEqual([]);
  });

  it("raises nothing until the first real send is 30 days old", async () => {
    const s = await withEvidence({ ...none, first_send_at: daysAgo(29.9), sends: 400 });
    const r = await proposeOfferFigures(s, { now: NOW });
    expect(r.raised).toBeNull();
    expect(r.reason).toBe(`29 of ${OFFER_FIGURES_MIN_DAYS} days of real data so far`);
    expect(await s.tickets.list({ type: "idea" })).toEqual([]);
  });

  it("after 30 days with no sale: P(paid) falls, cost to serve stays assumed, and Archie is asked", async () => {
    const s = await withEvidence({
      ...none,
      first_send_at: daysAgo(30),
      sends: 600,
      replies: 9,
      positive_replies: 3,
      sample_touch_ids: ["t1"],
    });
    const r = await proposeOfferFigures(s, { now: NOW });
    const t = r.raised;
    if (!t) throw new Error(r.reason);
    // (1 + 0) ÷ (1 + 299 + 600) = 1/900.
    const p = 1 / 900;
    const acquire = Math.round((costPerLead(offer, loadPlanConfig()) / p) * 100) / 100;
    expect(t.type).toBe("idea");
    expect(t.subject_ref).toBe(offerFiguresSubject("web_build", offer.version));
    expect(t.cost_to_serve_gbp).toBe(40);
    expect(t.cost_to_serve_basis).toBe("assumed");
    expect(t.cost_to_acquire_gbp).toBe(acquire);
    expect(t.cost_to_acquire_basis).toBe("estimated");
    expect(t.summary).toContain("(1 + 0) ÷ (1 + 299 + 600) = 0.11% a send");
    expect(t.summary).toContain("no sale yet, so it can't be measured; it stays £40.00, assumed");
    expect(t.status).toBe("awaiting_approval");
    const ev = (await s.tickets.events(t.ticket_id)).find((e) => e.event_id.endsWith(":evidence"));
    expect(ev?.body).toMatchObject({ evidence: { sends: 600, proposed_p_paid: p } });
  });

  it("with real sales: cost to serve and cost to acquire are measured", async () => {
    const s = await withEvidence({
      ...none,
      first_send_at: daysAgo(45),
      sends: 600,
      replies: 20,
      positive_replies: 6,
      paid: 2,
      sale_ids: ["s1", "s2"],
      acquisition_gbp: 90,
      serve_gbp: 70,
    });
    const t = (await proposeOfferFigures(s, { now: NOW })).raised;
    if (!t) throw new Error("expected a card");
    // (1 + 2) ÷ 900 = 1 in 300, the same as assumed; £70 ÷ 2 = £35; £90 ÷ 2 = £45.
    expect(t.cost_to_serve_gbp).toBe(35);
    expect(t.cost_to_serve_basis).toBe("real");
    expect(t.cost_to_acquire_gbp).toBe(45);
    expect(t.cost_to_acquire_basis).toBe("real");
    expect(t.summary).toContain("= 0.33% a send");
  });

  it("raises one card per offer version, however often the job runs", async () => {
    const s = await withEvidence({ ...none, first_send_at: daysAgo(31), sends: 300 });
    expect((await proposeOfferFigures(s, { now: NOW })).raised).not.toBeNull();
    const again = await proposeOfferFigures(s, { now: new Date(NOW.getTime() + 86_400_000) });
    expect(again).toEqual({ raised: null, reason: "already raised for this offer version" });
    expect(await s.tickets.list({ type: "idea" })).toHaveLength(1);
  });
});
