import { describe, expect, it } from "vitest";
import { migrate } from "../migrate.ts";
import { loadMigrations, migrationsDirFor } from "../migrations-fs.ts";
import { offerFigureStorage } from "../offer-figures.ts";
import { sqliteDriver } from "../sqlite.ts";

/**
 * Archie's decision 1 (2026-12-13): the evidence behind the "update the offer figures" card counts REAL
 * rows only. Dry-run, synthetic and holdout sends, synthetic replies, test-mode sales and dry-run spend
 * must all be left out. Foreign keys are switched off so each ledger row can be written on its own.
 */
async function core() {
  const db = sqliteDriver(":memory:");
  await migrate(db, loadMigrations(migrationsDirFor("core")));
  await db.run("PRAGMA foreign_keys = OFF");
  return db;
}

type Db = Awaited<ReturnType<typeof core>>;

const touch = (
  db: Db,
  id: string,
  o: { offer?: string; sent?: string | null; dry?: 0 | 1; syn?: 0 | 1; hold?: 0 | 1; biz?: string },
) =>
  db.run(
    `INSERT INTO touches (touch_id, opportunity_id, version, business_id, channel_id, market, holdout,
       basis, compliance_pack, status, dry_run, synthetic, sent_at, created_at, offer_id)
     VALUES (?, 'opp1', 1, ?, 'email', 'UK', ?, 'corporate_b2b', 'uk', 'sent', ?, ?, ?, ?, ?)`,
    [
      id,
      o.biz ?? `b-${id}`,
      o.hold ?? 0,
      o.dry ?? 0,
      o.syn ?? 0,
      o.sent === undefined ? "2026-11-01T09:00:00.000Z" : o.sent,
      "2026-11-01T09:00:00.000Z",
      o.offer ?? "web_build",
    ],
  );

const reply = (db: Db, id: string, touchId: string, cls: string, syn: 0 | 1 = 0) =>
  db.run(
    `INSERT INTO replies (reply_id, touch_id, class, class_method, synthetic, received_at)
     VALUES (?, ?, ?, 'rule', ?, '2026-11-03T09:00:00.000Z')`,
    [id, touchId, cls, syn],
  );

const sale = (db: Db, id: string, touchId: string, biz: string, test: 0 | 1 = 0) =>
  db.run(
    `INSERT INTO opportunity_sales (sale_id, rail, reference, event, amount_gbp, business_id,
       opportunity_id, version, touch_id, method, why, test_mode, synthetic, at, recorded_at)
     VALUES (?, 'stripe', ?, 'paid', 499, ?, 'opp1', 1, ?, 'offer_link', 'test', ?, 0, ?, ?)`,
    [id, `ref-${id}`, biz, touchId, test, "2026-11-10T00:00:00Z", "2026-11-10T00:00:00Z"],
  );

const cost = (db: Db, id: string, kind: string, gbp: number, o: { biz?: string; dry?: 0 | 1 }) =>
  db.run(
    `INSERT INTO cost_events (event_id, at, opportunity_id, mode, category, unit, quantity,
       unit_price_gbp, amount_gbp, price_table_version, synthetic, dry_run, cost_kind, business_id)
     VALUES (?, '2026-11-05T00:00:00Z', 'opp1', 'live', 'tool', 'call', 1, ?, ?, 'v1', 0, ?, ?, ?)`,
    [id, gbp, gbp, o.dry ?? 0, kind, o.biz ?? null],
  );

describe("offer figures evidence (decision 1)", () => {
  it("is empty before any real send", async () => {
    const db = await core();
    await touch(db, "t-dry", { dry: 1 });
    const ev = await offerFigureStorage(db).offerFigures.evidence("web_build");
    expect(ev.first_send_at).toBeNull();
    expect(ev.sends).toBe(0);
  });

  it("counts real sends, replies, sales and spend, and leaves out dry-run, synthetic, holdout and test rows", async () => {
    const db = await core();
    await touch(db, "t1", { sent: "2026-11-02T09:00:00.000Z", biz: "b1" });
    await touch(db, "t2", { sent: "2026-11-01T09:00:00.000Z", biz: "b2" });
    await touch(db, "t3", { sent: "2026-11-04T09:00:00.000Z", biz: "b3" });
    // Left out: dry-run, synthetic, holdout, never sent, another offer.
    await touch(db, "t-dry", { sent: "2026-10-01T09:00:00.000Z", dry: 1 });
    await touch(db, "t-syn", { sent: "2026-10-01T09:00:00.000Z", syn: 1 });
    await touch(db, "t-hold", { sent: "2026-10-01T09:00:00.000Z", hold: 1 });
    await touch(db, "t-queued", { sent: null });
    await touch(db, "t-other", { sent: "2026-10-01T09:00:00.000Z", offer: "seo_audit" });

    await reply(db, "r1", "t1", "positive");
    await reply(db, "r2", "t2", "question");
    await reply(db, "r3", "t3", "opt_out"); // not a reply that counts as interest
    await reply(db, "r4", "t3", "positive", 1); // synthetic
    await reply(db, "r5", "t-dry", "positive"); // reply to a dry-run send

    await sale(db, "s1", "t1", "b1");
    await sale(db, "s-test", "t2", "b2", 1); // Stripe test mode

    await cost(db, "c1", "acquisition", 3, {});
    await cost(db, "c2", "acquisition", 2, {});
    await cost(db, "c-dry", "acquisition", 100, { dry: 1 });
    await cost(db, "c3", "serve", 40, { biz: "b1" });
    await cost(db, "c-serve-other", "serve", 70, { biz: "b2" }); // b2's sale was test mode

    const ev = await offerFigureStorage(db).offerFigures.evidence("web_build");
    expect(ev).toEqual({
      first_send_at: "2026-11-01T09:00:00.000Z",
      sends: 3,
      replies: 2,
      positive_replies: 1,
      paid: 1,
      sale_ids: ["s1"],
      acquisition_gbp: 5,
      serve_gbp: 40,
      sample_touch_ids: ["t2", "t1", "t3"],
    });
  });
});
