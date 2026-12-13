import { loadDecisionsConfig } from "@ae/config";
import {
  autonomyLadderTick,
  decide,
  openSpotChecks,
  SAMPLE_CARD_TYPE,
  SAMPLE_PROBLEM,
  spotCheckSelected,
} from "@ae/infra";
import type { StoredTask } from "@ae/storage";
import { describe, expect, it } from "vitest";
import { entity, type Harness, opportunityHarness } from "./gates/opportunity-harness.ts";

/**
 * Archie's 20% post-send spot-check (2026-12-04), on the hosted graph. At S2 a draft that comply allowed
 * and the checker passed is sent without the Email draft card (never recorded as Archie's approval); a
 * seeded 20% go on a Sample review card after they're sent; a failed sample drops the node back to D1
 * within one tick, after which drafts go to the card again. Holdout touches always go to the card.
 */
const OPP = "opp_uk_gm_website_retainer_email";

async function atS2(h: Harness) {
  const dcfg = loadDecisionsConfig();
  await autonomyLadderTick(h.storage, { dcfg, now: new Date(h.clock.t) }); // gives every node a rung
  const [row] = await h.storage.portfolio.opportunities.latest();
  const version = (row as { version: number }).version;
  await h.storage.nodeRungs.move({
    event_id: crypto.randomUUID(),
    opportunity_id: OPP,
    version,
    node_id: "send",
    from_rung: "D1",
    to_rung: "S2",
    direction: "promote",
    reason: "test: as if Archie's lock had been met",
    evidence: {},
    approval_id: null,
    synthetic: true,
    at: new Date(h.clock.t).toISOString(),
  });
}

const touchTasks = async (h: Harness) =>
  (await h.storage.tasks.list({ limit: 500 })).filter(
    (t) => (t.state as { opportunity_touch?: unknown }).opportunity_touch,
  ) as StoredTask[];

describe("the 20% post-send spot-check", () => {
  it("selection is seeded by the touch and close to 20%", () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `touch_${i}`);
    const picked = ids.filter((id) => spotCheckSelected(id)).length;
    expect(picked / ids.length).toBeGreaterThan(0.17);
    expect(picked / ids.length).toBeLessThan(0.23);
    expect(ids.map((id) => spotCheckSelected(id))).toEqual(ids.map((id) => spotCheckSelected(id)));
  });

  it("GATE: at S2 sends skip the draft card, 20% get a Sample review card after sending, and a failed sample demotes within one tick", async () => {
    const h = await opportunityHarness();
    await h.sign();
    await atS2(h);
    const ids = Array.from({ length: 20 }, (_, i) => 300 + i);
    for (const i of ids) await h.seed(i);
    for (const i of ids) await h.service.startOpportunityTouch(entity(i), { holdout: false });
    await h.drain();

    // No draft cards: every one was sent (dry run, kill switch on) and none is recorded as Archie's.
    const tasks = await touchTasks(h);
    expect(tasks).toHaveLength(20);
    for (const t of tasks) {
      expect((await h.storage.tasks.get(t.task_id))?.status).toBe("done");
      expect(await h.storage.approvals.forTask(t.task_id)).toHaveLength(0);
      expect(await h.card(t.task_id)).toBeNull();
    }
    expect(h.email.sent).toHaveLength(20);
    expect(h.email.sent.every((m) => m.dryRun)).toBe(true);

    // After sending: a Sample review card for exactly the seeded selection, once each.
    const dcfg = loadDecisionsConfig();
    const now = new Date(h.clock.t);
    const cards = await openSpotChecks(h.storage, { cfg: h.dd.cfg, dcfg, now });
    const touches = await h.storage.touches.forOpportunity(OPP);
    const expected = touches.filter((t) => spotCheckSelected(t.touch_id)).map((t) => t.touch_id);
    expect(expected.length).toBeGreaterThan(0);
    expect(cards.map((c) => (c.context as { touch_id: string }).touch_id).sort()).toEqual(
      expected.sort(),
    );
    expect(await openSpotChecks(h.storage, { cfg: h.dd.cfg, dcfg, now })).toHaveLength(0);
    const card = cards[0];
    if (!card) throw new Error("no card");
    expect(card.safe_default).toBe("skip");
    const ctx = card.context as { email: { body: string; to: string } };
    expect(ctx.email.body).toContain("just reply 'stop' or 'no thanks'"); // exactly what was sent
    expect(JSON.stringify(card.context)).not.toMatch(/holdout/); // rule 22

    // Archie flags one: an alert at once, and the next ladder tick drops send to D1.
    await decide(h.dd, card.id, SAMPLE_PROBLEM, "archie");
    expect(
      (await h.storage.alerts.list({ limit: 50 })).some((a) => a.kind === "sample_review_failed"),
    ).toBe(true);
    await autonomyLadderTick(h.storage, { dcfg, now });
    const rung = (
      await h.storage.nodeRungs.forOpportunity(OPP, (card.context as { version: number }).version)
    ).find((r) => r.node_id === "send");
    expect(rung?.rung).toBe("D1");

    // Back at D1, the next draft waits for Archie's card again.
    await h.seed(399);
    const r = await h.service.startOpportunityTouch(entity(399), { holdout: false });
    await h.drain();
    const id = (r.task as StoredTask).task_id;
    expect((await h.storage.tasks.get(id))?.status).toBe("awaiting_approval");
    expect((await h.card(id))?.type).toBe("opportunity_draft");
    expect(h.email.sent).toHaveLength(20);
  }, 180_000);

  it("a defaulted Sample review card counts for nothing; a holdout touch at S2 still waits for the card", async () => {
    const h = await opportunityHarness();
    await h.sign();
    await atS2(h);
    await h.seed(400);
    const held = await h.service.startOpportunityTouch(entity(400), { holdout: true });
    await h.drain();
    const id = (held.task as StoredTask).task_id;
    expect((await h.storage.tasks.get(id))?.status).toBe("awaiting_approval");
    expect(h.email.sent).toHaveLength(0);

    // A defaulted sample review: not a review (rule 19), so it can't demote or promote anything.
    const card = await h.storage.decisions.open({
      type: SAMPLE_CARD_TYPE,
      source_ref: "spot:test",
      summary: "sample",
      money_at_stake_gbp: 0,
      money_kind: "none",
      options: [
        { key: "looks_right", label: "Looks right", effect: "" },
        { key: SAMPLE_PROBLEM, label: "Something's wrong", effect: "" },
        { key: "skip", label: "Skip", effect: "" },
      ],
      recommended: "skip",
      safe_default: "skip",
      // Noon UTC yesterday: already past, and never inside the night window (22:00-07:00 London),
      // which would move the deadline to 09:00 (decision T3) and make this test depend on the hour.
      deadline: `${new Date(h.clock.t - 86_400_000).toISOString().slice(0, 10)}T12:00:00.000Z`,
      context: { opportunity_id: OPP, version: 1, touch_id: "none", task_id: "none" },
      synthetic: true,
    });
    const { expireDecisions } = await import("@ae/infra");
    await expireDecisions(h.dd);
    expect((await h.storage.decisions.get(card.id))?.status).toBe("defaulted");
    expect(
      (await h.storage.alerts.list({ limit: 50 })).some((a) => a.kind === "sample_review_failed"),
    ).toBe(false);
  }, 60_000);
});
