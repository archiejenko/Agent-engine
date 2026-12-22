import { loadDecisionsConfig, loadRetentionConfig, RETENTION_PROTECTED } from "@ae/config";
import { memoryBlobStore, RETENTION_SQL, type Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { RETENTION, retentionPass, retentionTick } from "../retention.ts";

/**
 * The data retention job (Archie, 2026-12-22). Suppressions and Companies House facts are never touched;
 * everything that links a person to our outreach is wiped after its (assumed) period; the first real run
 * waits for Archie's recorded approval.
 */
const NOW = new Date("2028-06-01T04:00:00Z");
const OLD = "2025-01-01T00:00:00.000Z"; // past every period
const RECENT = "2028-05-30T00:00:00.000Z"; // inside every period
const dcfg = loadDecisionsConfig();

let storage: Storage;
let blobs: ReturnType<typeof memoryBlobStore>;
type Driver = {
  run(sql: string, p?: unknown[]): Promise<unknown>;
  all<T>(sql: string, p?: unknown[]): Promise<T[]>;
  stores: Record<string, { run(sql: string): Promise<unknown> }>;
};
const db = () => (storage as unknown as { driver: Driver }).driver;
const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => db().all<T>(sql, p);
const run = (sql: string, p: unknown[] = []) => db().run(sql, p);

async function seed() {
  // Parent rows aren't the point here: foreign keys off for the seed.
  for (const s of Object.values(db().stores)) await s.run("PRAGMA foreign_keys = OFF");
  // Companies House facts: an officer's name, as a claim and a verified fact. Never touched.
  await run(
    `INSERT INTO claims (claim_id, entity_id, raw_source_id, raw_name, field, value, source, source_tier, lane, method, evidence, observed_at, published_at, fetched_at, run_id, inserted_at) VALUES ('c1', '01234567', 'ch', 'ACME LTD', 'officers_active', '[{"name":"SMITH, Jane"}]', 'companies_house', 1, 'open', 'api', NULL, ?, ?, ?, 'r1', ?)`,
    [OLD, OLD, OLD, OLD],
  );
  await run(
    `INSERT INTO verified_facts (entity_id, field, value, confidence, supporting_claims, conflicting_claims, lane, valid_from, first_observed_at, last_verified_at, expires_at, status, version) VALUES ('01234567', 'officers_active', '[{"name":"SMITH, Jane"}]', 0.9, '["c1"]', '[]', 'open', ?, ?, ?, NULL, 'verified', 1)`,
    [OLD, OLD, OLD],
  );
  // Suppressions: kept forever.
  await run(
    `INSERT INTO suppressions (address, reason, added_at, scope, market, source) VALUES ('jane@acme.example', 'replied asking not to be contacted', ?, 'email', 'UK', 'opt_out')`,
    [OLD],
  );
  // A people-finder source that keeps data 365 days, and Companies House with no retain_days.
  for (const [id, days] of [
    ["treg_people", 365],
    ["ch_api", null],
  ] as const)
    await run(
      `INSERT INTO sources (source_id, name, market, kind, tier, lane, retention, cost_model, freshness_target_h, config_hash, updated_at, retain_days) VALUES (?, ?, 'UK', 'api', 3, 'paid_own_use', 'full', 'per_call', 24, 'h', ?, ?)`,
      [id, id, OLD, days],
    );
  for (const [key, src, at] of [
    ["f_old", "treg_people", OLD],
    ["f_new", "treg_people", RECENT],
    ["f_ch", "ch_api", OLD],
  ] as const)
    await run(
      `INSERT INTO source_fetches (fetch_key, source_id, request, fetched_at, expires_at, body, ids, status) VALUES (?, ?, '{"name":"Jane Smith"}', ?, ?, '{"email":"jane@acme.example"}', '["p1"]', 'ok')`,
      [key, src, at, at],
    );
  // Contacts: one never contacted (old), one contacted recently (old find), one contacted long ago, one new.
  for (const [id, at] of [
    ["k_never", OLD],
    ["k_recent_touch", OLD],
    ["k_old_touch", OLD],
    ["k_new", RECENT],
  ] as const)
    await run(
      `INSERT INTO contacts (contact_id, business_id, kind, email, email_verified, verifier_source_id, name, title, recipient_type, source_id, lane, confidence, market, fetched_at, verify_result, verified_at) VALUES (?, 'gb-ch:01234567', 'named_person', ?, 'valid', 'neverbounce', 'Jane Smith', 'Director', 'corporate', 'treg_people', 'paid_own_use', 0.9, 'UK', ?, 'valid', ?)`,
      [id, `${id}@acme.example`, at, at],
    );
  for (const [id, contact, at] of [
    ["t1", "k_recent_touch", RECENT],
    ["t2", "k_old_touch", OLD],
  ] as const)
    await run(
      `INSERT INTO touches (touch_id, opportunity_id, version, business_id, contact_id, channel_id, market, holdout, basis, compliance_pack, status, dry_run, synthetic, created_at) VALUES (?, 'opp1', 1, 'gb-ch:01234567', ?, 'cold_email', 'UK', 0, 'corporate_b2b', 'uk', 'sent', 1, 0, ?)`,
      [id, contact, at],
    );
  // Message text and its trail, one old and one recent each.
  for (const [id, at] of [
    ["o_old", OLD],
    ["o_new", RECENT],
  ] as const) {
    await run(
      `INSERT INTO outbox (id, thread_id, attempt, recipient, sender, subject, body, status, created_at) VALUES (?, 'th', 1, 'jane@acme.example', 'hello@sender.example', 'Hi Jane', 'Dear Jane', 'dry_run', ?)`,
      [id, at],
    );
    await run(
      `INSERT INTO mail_messages (id, folder, from_addr, to_addr, subject, body, received_at) VALUES (?, 'inbox', 'jane@acme.example', 'replies@sender.example', 'Re: Hi', 'Thanks, Jane', ?)`,
      [id, at],
    );
    await run(
      `INSERT INTO provider_leads (provider, touch_id, campaign_id, recipient, recipient_hash, recipient_domain, status, email_stats_id, created_at, updated_at) VALUES ('smartlead', ?, '1', 'jane@acme.example', 'hash', 'acme.example', 'sent', 'stats-1', ?, ?)`,
      [id, at, at],
    );
    await run(
      `INSERT INTO webhook_events (provider, event_id, kind, received_at, payload) VALUES ('smartlead', ?, 'EMAIL_REPLY', ?, '{"to_email":"jane@acme.example"}')`,
      [id, at],
    );
    await run(
      `INSERT INTO approvals (task_id, step_id, item_shown, decision, edited_text, decided_at, comment) VALUES (?, 'write', 'Dear Jane', 'edit', 'Hi Jane', ?, 'mention her shop')`,
      [id, at],
    );
    await run(
      `INSERT INTO run_log (task_id, step_id, role, tool_calls, output, tokens_in, tokens_out, cost_gbp, duration_ms, timestamp) VALUES (?, 'write', 'writer', '[]', 'Dear Jane', 0, 0, 0, 0, ?)`,
      [id, at],
    );
    await run(
      `INSERT INTO dead_letters (id, queue, body, attempts, received_at) VALUES (?, 'ae-jobs', '{"to":"jane@acme.example"}', 3, ?)`,
      [id, at],
    );
  }
  // A letter: storage always keeps its PDF in the blob store.
  await storage.letters.put({
    task_id: "l_old",
    entity_id: "01234567",
    company_name: "ACME LTD",
    address: ["Jane Smith", "1 High St"],
    demo_slug: "acme",
    opt_out_code: "X1",
    pdf_b64: Buffer.from("PDF for Jane Smith").toString("base64"),
    flags: [],
  });
  await run("UPDATE letters SET created_at = ? WHERE task_id = 'l_old'", [OLD]);
  expect(blobs.keys().filter((k) => k.startsWith("letters/"))).toHaveLength(1);
}

const snapshot = async () => ({
  claims: await q("SELECT * FROM claims ORDER BY claim_id"),
  facts: await q("SELECT * FROM verified_facts ORDER BY entity_id, field"),
  suppressions: await q("SELECT * FROM suppressions ORDER BY address"),
});

beforeEach(async () => {
  blobs = memoryBlobStore();
  storage = await openSqliteStorage(":memory:", { blobs });
  await seed();
});

describe("data retention: what is never touched", () => {
  it("no statement of the job names a suppression or Companies House table", () => {
    for (const sql of RETENTION_SQL)
      for (const t of RETENTION_PROTECTED)
        expect(new RegExp(`\\b${t}\\b`, "i").test(sql), `${t} in: ${sql}`).toBe(false);
  });

  it("a config that drops suppressions or claims from never_touch is refused", () => {
    const raw = { ...loadRetentionConfig() } as Record<string, unknown>;
    expect(() =>
      loadRetentionConfig({ ...raw, never_touch: ["claims", "verified_facts"] }),
    ).toThrow(/suppressions must stay/);
    expect(() =>
      loadRetentionConfig({
        ...raw,
        keep_days: { ...(raw.keep_days as object), suppressions: 30 },
      }),
    ).toThrow();
  });

  it("refuses periods that would wipe a contact inside the 90-day send cooldown", async () => {
    const cfg = loadRetentionConfig();
    await expect(
      retentionPass(storage, {
        now: NOW,
        apply: false,
        cfg: { ...cfg, contacts: { ...cfg.contacts, after_last_touch_days: 60 } },
      }),
    ).rejects.toThrow(/send cooldown/);
  });

  it("a real run leaves suppressions and Companies House claims and facts exactly as they were", async () => {
    const before = await snapshot();
    const r = await retentionPass(storage, { now: NOW, apply: true });
    expect(r.total_wiped).toBeGreaterThan(0);
    expect(await snapshot()).toEqual(before);
  });
});

describe("data retention: dry run first, real run only after Archie's approval", () => {
  it("before approval the daily run only counts, and opens one decision card", async () => {
    const r = await retentionTick(storage, { dcfg, now: NOW });
    expect(r?.mode).toBe("dry_run");
    expect(r?.total_wiped).toBe(0);
    expect(r?.total_due).toBeGreaterThan(0);
    // Nothing changed.
    expect((await q("SELECT email FROM contacts WHERE contact_id = 'k_never'"))[0]?.email).toBe(
      "k_never@acme.example",
    );
    const card = await storage.decisions.openFor(RETENTION.type, RETENTION.ref);
    expect(card?.safe_default).toBe("dont_run");
    expect(card?.summary).toMatch(/dry run would wipe/);
    // Once a day: a second tick the same day does nothing.
    expect(await retentionTick(storage, { dcfg, now: new Date(NOW.getTime() + 3_600_000) })).toBe(
      null,
    );
    // Before run_hour_utc nothing happens at all.
    expect(await retentionTick(storage, { dcfg, now: new Date("2028-06-02T01:00:00Z") })).toBe(
      null,
    );
  });

  it("a defaulted card is not an approval; only a recorded approval starts real runs", async () => {
    await retentionTick(storage, { dcfg, now: NOW });
    expect(await storage.controls.get(RETENTION.approved)).toBeNull();
    // Archie approves: the same day's run happens again, for real.
    await storage.controls.set(RETENTION.approved, { approval_id: "appr_1" }, "archie");
    const r = await retentionTick(storage, { dcfg, now: new Date(NOW.getTime() + 60_000) });
    expect(r?.mode).toBe("applied");
    expect(r?.total_wiped).toBe(r?.total_due);
  });
});

describe("data retention: what a real run wipes", () => {
  beforeEach(async () => {
    await retentionPass(storage, { now: NOW, apply: true });
  });

  it("contacts: never-contacted and long-ago-contacted are wiped; recently contacted and new are kept", async () => {
    const rows = await q<{ contact_id: string; email: string | null; name: string | null }>(
      "SELECT contact_id, email, name, title, verify_result, business_id FROM contacts ORDER BY contact_id",
    );
    const by = Object.fromEntries(rows.map((r) => [r.contact_id, r]));
    for (const id of ["k_never", "k_old_touch"])
      expect(by[id]).toMatchObject({
        email: null,
        name: null,
        title: null,
        verify_result: null,
        business_id: "gb-ch:01234567",
      });
    expect(by.k_recent_touch?.email).toBe("k_recent_touch@acme.example");
    expect(by.k_new?.name).toBe("Jane Smith");
    // Touches stay (no personal data in them), so outcomes still add up.
    expect(await q("SELECT touch_id FROM touches")).toHaveLength(2);
  });

  it("found emails: fetches past their source's retain_days lose request and body; others are kept", async () => {
    const rows = await q<{ fetch_key: string; body: string | null; request: string }>(
      "SELECT fetch_key, body, request, ids FROM source_fetches ORDER BY fetch_key",
    );
    const by = Object.fromEntries(rows.map((r) => [r.fetch_key, r]));
    expect(by.f_old).toMatchObject({ body: null, request: "[removed]", ids: "[]" });
    expect(by.f_new?.body).toContain("jane@acme.example");
    expect(by.f_ch?.body).toContain("jane@acme.example"); // no retain_days: not ours to wipe
  });

  it("message text, notes, payloads and dead letters past their period are wiped; recent ones kept", async () => {
    const one = async (sql: string, id: string) =>
      (await q(sql, [id]))[0] as Record<string, unknown>;
    expect(await one("SELECT recipient, subject, body FROM outbox WHERE id = ?", "o_old")).toEqual({
      recipient: "[removed]",
      subject: "[removed]",
      body: "[removed]",
    });
    expect(await one("SELECT from_addr, body FROM mail_messages WHERE id = ?", "o_old")).toEqual({
      from_addr: "[removed]",
      body: "[removed]",
    });
    expect(
      await one(
        "SELECT recipient, recipient_hash, email_stats_id, recipient_domain FROM provider_leads WHERE touch_id = ?",
        "o_old",
      ),
    ).toEqual({
      recipient: "[removed]",
      recipient_hash: "[removed]",
      email_stats_id: null,
      recipient_domain: "acme.example",
    });
    expect(await one("SELECT payload FROM webhook_events WHERE event_id = ?", "o_old")).toEqual({
      payload: null,
    });
    expect(
      await one(
        "SELECT item_shown, edited_text, comment, decision FROM approvals WHERE task_id = ?",
        "o_old",
      ),
    ).toEqual({ item_shown: "[removed]", edited_text: null, comment: null, decision: "edit" });
    expect(await one("SELECT output FROM run_log WHERE task_id = ?", "o_old")).toEqual({
      output: "[removed]",
    });
    expect(await one("SELECT body FROM dead_letters WHERE id = ?", "o_old")).toEqual({
      body: "[removed]",
    });
    // The recent copies are untouched.
    expect(await one("SELECT body FROM outbox WHERE id = ?", "o_new")).toEqual({
      body: "Dear Jane",
    });
    expect(await one("SELECT payload FROM webhook_events WHERE event_id = ?", "o_new")).toEqual({
      payload: '{"to_email":"jane@acme.example"}',
    });
  });

  it("letter PDFs: the blob is deleted and the row cleared; the letter itself stays", async () => {
    expect(blobs.keys().filter((k) => k.startsWith("letters/"))).toEqual([]);
    const l = await storage.letters.get("l_old");
    expect(l?.pdf_b64).toBe("");
    expect(l?.status).toBe("waiting");
  });

  it("a second run finds nothing more to do", async () => {
    const r = await retentionPass(storage, { now: NOW, apply: true });
    expect(r.total_due).toBe(0);
    expect(r.total_wiped).toBe(0);
  });
});
