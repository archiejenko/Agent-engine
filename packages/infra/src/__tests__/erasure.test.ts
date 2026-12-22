import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadDecisionsConfig } from "@ae/config";
import { isSuppressed } from "@ae/guardrails";
import { FakeKeyStore } from "@ae/ports";
import { ERASURE_KEY_MISSING, memoryBlobStore, type Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyErasureAnswer,
  ERASURE,
  ErasureError,
  findPerson,
  openErasureDeadlines,
  openErasureRequest,
  runErasure,
  tickManual,
} from "../erasure.ts";
import { ERASURE_HASH_KEY, KeyRing, useErasureHash } from "../keys.ts";

/**
 * Erase one person on request (Archie, 2026-12-22). One test per decision:
 * 1. a plain suppressed email is replaced by its hash, and suppressions are never deleted;
 * 2. domain and company suppressions are kept, none created;
 * 3. the hash is keyed (HMAC-SHA-256, ERASURE_HASH_KEY); the checks match it; no key → erasure refuses and
 *    the checks fail closed;
 * 4. non-Companies House claims are redacted (row kept, reason "erasure"); claims are only ever edited here;
 * 5. a sole trader's business name is blanked when it's the person's own name;
 * plus: the record holds only hashes, the due date, the outside steps, and Companies House facts untouched.
 */
const NOW = new Date("2027-01-10T10:00:00Z");
const OLD = "2026-06-01T00:00:00.000Z";
const JANE = "jane@acme.example";
const dcfg = loadDecisionsConfig();
const meta = {
  received_at: "2027-01-09T09:00:00Z",
  channel: "reply" as const,
  identity_check: "asked from the same address",
};

let storage: Storage;
let keys: FakeKeyStore;
let ring: KeyRing;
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
  for (const s of Object.values(db().stores)) await s.run("PRAGMA foreign_keys = OFF");
  await run(
    `INSERT INTO runs (run_id, kind, started_at, status) VALUES ('r1', 'ingest', ?, 'succeeded')`,
    [OLD],
  );
  for (const [id, name, domain] of [
    ["gb-ch:01234567", "ACME LTD", "acme.example"],
    ["bz:sole1", "Jane Smith Plumbing", null],
  ] as const)
    await run(
      `INSERT INTO businesses (business_id, name, name_normalised, market, primary_domain, created_at, updated_at) VALUES (?, ?, lower(?), 'UK', ?, ?, ?)`,
      [id, name, name, domain, OLD, OLD],
    );
  for (const [id, email, name] of [
    ["k_jane", JANE, "Jane Smith"],
    ["k_john", "john@acme.example", "John Brown"],
  ] as const)
    await run(
      `INSERT INTO contacts (contact_id, business_id, kind, email, email_verified, name, title, recipient_type, source_id, lane, confidence, market, fetched_at) VALUES (?, 'gb-ch:01234567', 'named_person', ?, 'valid', ?, 'Director', 'corporate', 'treg_people', 'paid_own_use', 0.9, 'UK', ?)`,
      [id, email, name, OLD],
    );
  // Claims: a Companies House officer (kept) and a website email claim (redacted).
  await run(
    `INSERT INTO claims (claim_id, entity_id, raw_source_id, field, value, source, source_tier, lane, method, evidence, observed_at, published_at, fetched_at, run_id, inserted_at) VALUES ('00000000-0000-4000-8000-00000000c0c1', '01234567', 'ch', 'officers_active', '[{"name":"SMITH, Jane","officer_role":"director"}]', 'companies_house', 1, 'open', 'api', '{"kind":"record","ref":"https://api.example/officers"}', ?, ?, ?, 'r1', ?)`,
    [OLD, OLD, OLD, OLD],
  );
  await run(
    `INSERT INTO claims (claim_id, entity_id, raw_source_id, field, value, source, source_tier, lane, method, evidence, observed_at, published_at, fetched_at, run_id, inserted_at) VALUES ('00000000-0000-4000-8000-00000000c0c2', '01234567', 'web', 'contact_email', '"jane@acme.example"', 'company_website', 3, 'open', 'llm_extract', '{"kind":"span","ref":"https://acme.example/team","text":"Email jane@acme.example"}', ?, ?, ?, 'r1', ?)`,
    [OLD, OLD, OLD, OLD],
  );
  for (const [field, value, claim] of [
    [
      "officers_active",
      '[{"name":"SMITH, Jane","officer_role":"director"}]',
      "00000000-0000-4000-8000-00000000c0c1",
    ],
    ["contact_email", '"jane@acme.example"', "00000000-0000-4000-8000-00000000c0c2"],
  ] as const) {
    await run(
      `INSERT INTO verified_facts (entity_id, field, value, confidence, supporting_claims, conflicting_claims, lane, valid_from, first_observed_at, last_verified_at, status, version) VALUES ('01234567', ?, ?, 0.9, ?, '[]', 'open', ?, ?, ?, 'verified', 1)`,
      [field, value, `["${claim}"]`, OLD, OLD, OLD],
    );
    await run(
      `INSERT INTO verified_fact_versions (entity_id, field, version, value, confidence, supporting_claims, conflicting_claims, lane, valid_from, first_observed_at, last_verified_at, status, recorded_at, run_id) VALUES ('01234567', ?, 1, ?, 0.9, ?, '[]', 'open', ?, ?, ?, 'verified', ?, 'r1')`,
      [field, value, `["${claim}"]`, OLD, OLD, OLD, OLD],
    );
  }
  // Suppressions: Jane's plain address (from an earlier opt-out), the domain and the company.
  for (const a of [JANE, "acme.example", "business:gb-ch:01234567"])
    await run(
      `INSERT INTO suppressions (address, reason, added_at, scope) VALUES (?, 'replied stop', ?, 'address')`,
      [a, OLD],
    );
  // Outreach trail.
  await run(
    `INSERT INTO tasks (task_id, idempotency_key, playbook, playbook_version, revenue_path, source_ref, lane, autonomy, status, budget_gbp, priority, created_at, updated_at, ticket_id) VALUES ('t1', 't1', 'sme_outreach', 1, 'lead_gen', 'lead:entity:01234567', 'open', 'L0', 'done', 1, 'normal', ?, ?, 'tk1')`,
    [OLD, OLD],
  );
  await run(
    `INSERT INTO outbox (id, thread_id, attempt, recipient, sender, subject, body, status, created_at) VALUES ('o1', 'th', 1, ?, 'hello@sender.example', 'Hi Jane', 'Dear Jane Smith', 'dry_run', ?)`,
    [JANE, OLD],
  );
  await run(
    `INSERT INTO outbox (id, thread_id, attempt, recipient, sender, subject, body, status, created_at) VALUES ('o2', 'th2', 1, 'john@acme.example', 'hello@sender.example', 'Hi John', 'Dear John', 'dry_run', ?)`,
    [OLD],
  );
  await run(
    `INSERT INTO mail_messages (id, folder, from_addr, to_addr, subject, body, received_at) VALUES ('m1', 'inbox', 'Jane Smith <jane@acme.example>', 'replies@sender.example', 'Re: Hi', 'Please delete my data', ?)`,
    [OLD],
  );
  await run(
    `INSERT INTO provider_leads (provider, touch_id, campaign_id, recipient, recipient_hash, recipient_domain, status, email_stats_id, created_at, updated_at) VALUES ('smartlead', 'tc1', '1', ?, 'h', 'acme.example', 'sent', 's1', ?, ?)`,
    [JANE, OLD, OLD],
  );
  await run(
    `INSERT INTO webhook_events (provider, event_id, kind, received_at, payload) VALUES ('smartlead', 'w1', 'EMAIL_REPLY', ?, '{"to_email":"jane@acme.example"}')`,
    [OLD],
  );
  await run(
    `INSERT INTO approvals (task_id, step_id, item_shown, decision, edited_text, decided_at) VALUES ('t1', 'write', 'Dear Jane Smith', 'edit', 'Hi Jane Smith', ?)`,
    [OLD],
  );
  await run(
    `INSERT INTO run_log (task_id, step_id, role, tool_calls, output, tokens_in, tokens_out, cost_gbp, duration_ms, timestamp) VALUES ('t1', 'write', 'writer', '[]', 'Draft for Jane Smith', 0, 0, 0, 0, ?)`,
    [OLD],
  );
  await run(
    `INSERT INTO dead_letters (id, queue, body, attempts, received_at) VALUES ('d1', 'ae-jobs', '{"to":"jane@acme.example"}', 3, ?)`,
    [OLD],
  );
  // Free text: one about Jane at ACME (redacted), one about another Jane Smith (left alone).
  await run(
    `INSERT INTO digests (day, body, created_at) VALUES ('2027-01-01', 'Reply from Jane Smith at ACME LTD', ?)`,
    [OLD],
  );
  await run(
    `INSERT INTO digests (day, body, created_at) VALUES ('2027-01-02', 'Jane Smith of another firm called', ?)`,
    [OLD],
  );
  // A demo page naming her, through storage (its HTML always goes to R2).
  await storage.demoPages.put({
    slug: "acme",
    entity_id: "01234567",
    task_id: "l1",
    html: "<p>Hello Jane Smith, here is a site for ACME LTD</p>",
  });
  // A letter to her, through storage (its PDF goes to R2).
  await storage.letters.put({
    task_id: "l1",
    entity_id: "01234567",
    company_name: "ACME LTD",
    address: ["Jane Smith", "1 High St"],
    demo_slug: "acme",
    opt_out_code: "X1",
    pdf_b64: Buffer.from("PDF for Jane Smith").toString("base64"),
    flags: [],
  });
}

beforeEach(async () => {
  blobs = memoryBlobStore();
  storage = await openSqliteStorage(":memory:", { blobs });
  keys = new FakeKeyStore();
  ring = new KeyRing(keys, storage);
  await ring.set(ERASURE_HASH_KEY, "test-erasure-key-0123456789abcdef", "test");
  useErasureHash(storage, ring);
  await seed();
});

/** Opens, approves (as a recorded approval would) and runs an erasure of Jane by email. */
async function eraseJane(input = { email: JANE }) {
  const r = await openErasureRequest(storage, input, meta, { dcfg, now: NOW });
  await applyErasureAnswer(storage, ERASURE.ref(r.request_id), "erase", {
    defaulted: false,
    approvalId: "appr_1",
    now: NOW,
  });
  const out = await runErasure(storage, r.request_id, input, { now: NOW });
  return { ...r, ...out };
}

describe("decision 3: a keyed hash", () => {
  it("is HMAC-SHA-256 under ERASURE_HASH_KEY: same text same hash, another key another hash, no key none", async () => {
    const a = await ring.hmac(ERASURE_HASH_KEY, "email:jane@acme.example");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await ring.hmac(ERASURE_HASH_KEY, "email:jane@acme.example")).toBe(a);
    const other = new KeyRing(new FakeKeyStore(), storage);
    await other.set(ERASURE_HASH_KEY, "a-different-key-0123456789", "test");
    expect(await other.hmac(ERASURE_HASH_KEY, "email:jane@acme.example")).not.toBe(a);
    expect(await new KeyRing(new FakeKeyStore(), storage).hmac(ERASURE_HASH_KEY, "x")).toBeNull();
  });

  it("without the key, erasure refuses to run and records nothing", async () => {
    storage.erasureHash.use(async () => null);
    await expect(
      openErasureRequest(storage, { email: JANE }, meta, { dcfg, now: NOW }),
    ).rejects.toThrow(/ERASURE_HASH_KEY isn't set/);
    expect(await storage.erasure.requests.list()).toEqual([]);
  });

  it("the send checks match the keyed entry; with entries but no key they fail closed", async () => {
    await eraseJane();
    // Test setup: take the domain and company entries away so only the keyed entry can match.
    await run("DELETE FROM suppressions WHERE address NOT LIKE 'hmac:%'");
    const at = NOW.toISOString();
    expect(await isSuppressed(storage, { email: JANE }, at)).toMatch(/^hmac:[0-9a-f]{64}$/);
    expect(await storage.suppressions.isSuppressed(JANE)).toBe(true);
    // An unrelated address at another company isn't blocked while the key is there...
    expect(await isSuppressed(storage, { email: "sam@other.example" }, at)).toBeNull();
    // ...but with no key, every address is (an erased person must never be contacted again).
    storage.erasureHash.use(null);
    expect(await isSuppressed(storage, { email: "sam@other.example" }, at)).toBe(
      ERASURE_KEY_MISSING,
    );
    expect(await storage.suppressions.isSuppressed("sam@other.example")).toBe(true);
  });

  it("an erased person can't be re-found: contacts with their email, or their name at that company, aren't stored", async () => {
    await eraseJane({ email: JANE, name: "Jane Smith", company: "01234567" } as never);
    const base = {
      kind: "named_person",
      email_verified: "valid",
      verifier_source_id: null,
      title: null,
      recipient_type: "corporate",
      source_id: "treg_people",
      lane: "paid_own_use",
      confidence: 0.9,
      market: "UK",
      region: null,
      fetched_at: NOW.toISOString(),
      synthetic: false,
    };
    const dropped = await storage.contacts.putMany([
      { ...base, contact_id: "n1", business_id: "gb-ch:01234567", email: JANE, name: null },
      {
        ...base,
        contact_id: "n2",
        business_id: "gb-ch:01234567",
        email: null,
        name: "SMITH, Jane",
      },
      {
        ...base,
        contact_id: "n3",
        business_id: "gb-ch:01234567",
        email: "sam@acme.example",
        name: "Sam Lee",
      },
    ] as never);
    expect(dropped).toBe(2);
    expect(
      (await q("SELECT contact_id FROM contacts WHERE contact_id IN ('n1','n2','n3')")).map(
        (r) => r.contact_id,
      ),
    ).toEqual(["n3"]);
  });
});

describe("decisions 1 and 2: suppressions", () => {
  it("Jane's plain entry becomes its keyed hash; nothing is deleted; domain and company entries stay; none added", async () => {
    const before = await q<{ address: string; added_at: string }>(
      "SELECT address, added_at FROM suppressions ORDER BY address",
    );
    await eraseJane();
    const after = await q<{ address: string; added_at: string; reason: string }>(
      "SELECT address, added_at, reason FROM suppressions ORDER BY address",
    );
    expect(after.length).toBe(before.length); // replaced in place: no row removed, none added
    expect(after.some((r) => r.address === JANE)).toBe(false);
    const keyed = after.find((r) => r.address.startsWith("hmac:"));
    expect(keyed?.added_at).toBe(OLD); // the same row, its date kept
    expect(keyed?.reason).toBe("erasure: replied stop");
    expect(after.map((r) => r.address)).toEqual(
      expect.arrayContaining(["acme.example", "business:gb-ch:01234567"]),
    );
  });

  it("with no earlier entry, one keyed entry is added (reason: erasure) and no domain or company entry", async () => {
    await run("DELETE FROM suppressions"); // test setup only
    await eraseJane();
    const rows = await q<{ address: string; reason: string }>(
      "SELECT address, reason FROM suppressions",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.address).toMatch(/^hmac:/);
    expect(rows[0]?.reason).toBe("erasure");
  });

  it("static: no code anywhere deletes a suppression, and the only update is erasure's replacement", () => {
    const hits = sourceFiles().flatMap(([rel, text]) => [
      ...(/DELETE\s+FROM\s+suppressions\b/i.test(text) ? [`${rel}: DELETE`] : []),
      ...(/UPDATE\s+(OR\s+\w+\s+)?suppressions\b/i.test(text) &&
      rel !== "packages/storage/src/erasure.ts"
        ? [`${rel}: UPDATE`]
        : []),
    ]);
    expect(hits).toEqual([]);
    const erasure = readFileSync(join(ROOT, "packages/storage/src/erasure.ts"), "utf8");
    const updates = erasure.match(/UPDATE\s+suppressions\s+SET[^`]*/gi) ?? [];
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatch(
      /SET address = \?, reason = 'erasure: ' \|\| reason WHERE address = \?/,
    );
  });
});

describe("decision 4: claims", () => {
  it("the website claim is redacted in place (reason erasure); the Companies House claim and facts are untouched", async () => {
    const chBefore = await q(
      "SELECT * FROM claims WHERE claim_id = '00000000-0000-4000-8000-00000000c0c1'",
    );
    const chFact = await q("SELECT * FROM verified_facts WHERE field = 'officers_active'");
    const chVersions = await q(
      "SELECT * FROM verified_fact_versions WHERE field = 'officers_active'",
    );
    await eraseJane({ email: JANE, name: "Jane Smith", company: "01234567" } as never);
    expect(
      await q("SELECT * FROM claims WHERE claim_id = '00000000-0000-4000-8000-00000000c0c1'"),
    ).toEqual(chBefore);
    expect(await q("SELECT * FROM verified_facts WHERE field = 'officers_active'")).toEqual(chFact);
    expect(await q("SELECT * FROM verified_fact_versions WHERE field = 'officers_active'")).toEqual(
      chVersions,
    );
    const web = (
      await q(
        "SELECT value, evidence, redacted_reason FROM claims WHERE claim_id = '00000000-0000-4000-8000-00000000c0c2'",
      )
    )[0];
    expect(web).toEqual({
      value: '"[redacted]"',
      evidence: '{"kind":"span","ref":"redacted:erasure","text":"[redacted]"}',
      redacted_reason: "erasure",
    });
    // The fact built from it is gone (no other claim supports it) and its history no longer names her.
    expect(await q("SELECT 1 FROM verified_facts WHERE field = 'contact_email'")).toEqual([]);
    expect(
      (await q("SELECT value FROM verified_fact_versions WHERE field = 'contact_email'"))[0]?.value,
    ).toBe('"[redacted]"');
    // The redacted claim still parses through the contract (the facts page can list it).
    expect((await storage.claims.listUsableFor(["01234567"], ["contact_email"])).length).toBe(0);
  });

  it("redaction refuses a Companies House claim, whatever it's given", async () => {
    const before = await q(
      "SELECT * FROM claims WHERE claim_id = '00000000-0000-4000-8000-00000000c0c1'",
    );
    expect(
      await storage.erasure.redactClaims(
        ["00000000-0000-4000-8000-00000000c0c1"],
        NOW.toISOString(),
      ),
    ).toBe(0);
    expect(
      await q("SELECT * FROM claims WHERE claim_id = '00000000-0000-4000-8000-00000000c0c1'"),
    ).toEqual(before);
  });

  it("the database itself refuses any other claim edit, and erasure's edit on a Companies House claim", async () => {
    const CH = "00000000-0000-4000-8000-00000000c0c1";
    const WEB = "00000000-0000-4000-8000-00000000c0c2";
    await expect(
      run("UPDATE claims SET value = '\"x\"' WHERE claim_id = ?", [WEB]),
    ).rejects.toThrow(/append-only/);
    await expect(run("DELETE FROM claims WHERE claim_id = ?", [WEB])).rejects.toThrow(
      /append-only/,
    );
    await expect(
      run(
        `UPDATE claims SET value = '"[redacted]"', evidence = '{"kind":"record","ref":"redacted:erasure"}', redacted_reason = 'erasure', redacted_at = 'now' WHERE claim_id = ?`,
        [CH],
      ),
    ).rejects.toThrow(/append-only/);
    // Erasure's marker with any other column changed is refused too.
    await expect(
      run(
        `UPDATE claims SET value = '"[redacted]"', evidence = '{"kind":"span","ref":"redacted:erasure","text":"[redacted]"}', redacted_reason = 'erasure', redacted_at = 'now', field = 'other' WHERE claim_id = ?`,
        [WEB],
      ),
    ).rejects.toThrow(/append-only/);
  });

  it("static: claims are only ever edited by erasure's redaction, which excludes Companies House", () => {
    const hits = sourceFiles()
      .filter(
        ([rel, text]) =>
          /UPDATE\s+(OR\s+\w+\s+)?claims\b/i.test(text) &&
          rel !== "packages/storage/src/erasure.ts",
      )
      .map(([rel]) => rel);
    expect(hits).toEqual([]);
    const erasure = readFileSync(join(ROOT, "packages/storage/src/erasure.ts"), "utf8");
    const updates = erasure.match(/UPDATE claims SET[^`]*/g) ?? [];
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatch(/redacted_reason = 'erasure'/);
    expect(updates[0]).toMatch(/AND source NOT LIKE \?/);
    expect(erasure).toMatch(/const CH_SOURCE = "companies_house%"/);
    // And no code deletes a claim.
    expect(
      sourceFiles()
        .filter(([, t]) => /DELETE\s+FROM\s+claims\b/i.test(t))
        .map(([r]) => r),
    ).toEqual([]);
  });
});

describe("decision 5: sole traders", () => {
  it("blanks a non-Companies House business named after the person; a Companies House company is never renamed", async () => {
    await run(
      `INSERT INTO contacts (contact_id, business_id, kind, email, email_verified, name, recipient_type, source_id, lane, confidence, market, fetched_at) VALUES ('k_sole', 'bz:sole1', 'named_person', 'jane@solemail.example', 'valid', 'Jane Smith', 'sole_trader', 'treg_local_business', 'paid_own_use', 0.9, 'UK', ?)`,
      [OLD],
    );
    await eraseJane({
      email: "jane@solemail.example",
      name: "Jane Smith",
      company: "bz:sole1",
    } as never);
    expect(
      (await q("SELECT name, name_normalised FROM businesses WHERE business_id = 'bz:sole1'"))[0],
    ).toEqual({
      name: "[erased]",
      name_normalised: "[erased]",
    });
    expect(
      (await q("SELECT name FROM businesses WHERE business_id = 'gb-ch:01234567'"))[0]?.name,
    ).toBe("ACME LTD");
  });
});

describe("what a run wipes, and what it leaves", () => {
  it("every place is wiped, R2 objects go, other people and unrelated text are untouched, and a second search finds nothing to wipe", async () => {
    const r = await eraseJane({ email: JANE, name: "Jane Smith", company: "01234567" } as never);
    expect(r.left).toEqual([]);
    expect(r.ch_number).toBe("01234567");
    const one = async (sql: string) => (await q(sql))[0];
    expect(
      await one("SELECT email, name, title FROM contacts WHERE contact_id = 'k_jane'"),
    ).toEqual({ email: null, name: null, title: null });
    expect(await one("SELECT email, name FROM contacts WHERE contact_id = 'k_john'")).toEqual({
      email: "john@acme.example",
      name: "John Brown",
    });
    expect(await one("SELECT recipient, body FROM outbox WHERE id = 'o1'")).toEqual({
      recipient: "[removed]",
      body: "[removed]",
    });
    expect(await one("SELECT body FROM outbox WHERE id = 'o2'")).toEqual({ body: "Dear John" });
    expect(await one("SELECT from_addr, body FROM mail_messages WHERE id = 'm1'")).toEqual({
      from_addr: "[removed]",
      body: "[removed]",
    });
    expect(await one("SELECT recipient, email_stats_id FROM provider_leads")).toEqual({
      recipient: "[removed]",
      email_stats_id: null,
    });
    expect(await one("SELECT payload FROM webhook_events")).toEqual({ payload: null });
    expect(await one("SELECT item_shown, edited_text, decision FROM approvals")).toEqual({
      item_shown: "[removed]",
      edited_text: null,
      decision: "edit",
    });
    expect(await one("SELECT output FROM run_log")).toEqual({ output: "[removed]" });
    expect(await one("SELECT body FROM dead_letters")).toEqual({ body: "[removed]" });
    expect(await one("SELECT body FROM digests WHERE day = '2027-01-01'")).toEqual({
      body: "Reply from [removed] at ACME LTD",
    });
    expect(await one("SELECT body FROM digests WHERE day = '2027-01-02'")).toEqual({
      body: "Jane Smith of another firm called",
    });
    // R2: the letter PDF is deleted; the demo page's new HTML doesn't name her.
    expect(blobs.keys().some((k) => k.startsWith("letters/"))).toBe(false);
    expect((await storage.demoPages.get("acme"))?.html).toBe(
      "<p>Hello [removed], here is a site for ACME LTD</p>",
    );
    expect((await storage.letters.get("l1"))?.address).toEqual([]);
    for (const k of blobs.keys())
      expect((await blobs.get(k))?.toString() ?? "").not.toMatch(/jane/i);
    const again = await findPerson(storage, { email: JANE });
    expect(again.findings.filter((f) => f.action !== "keep")).toEqual([]);
  });

  it("running it again (after a crash, say) changes nothing more and keeps the first run's counts", async () => {
    const r = await eraseJane();
    const snap = async () => [
      await q("SELECT * FROM contacts ORDER BY contact_id"),
      await q("SELECT * FROM outbox ORDER BY id"),
      await q("SELECT * FROM suppressions ORDER BY address"),
      await q("SELECT claim_id, value, redacted_at FROM claims ORDER BY claim_id"),
    ];
    const before = await snap();
    const first = (await storage.erasure.requests.get(r.request_id))?.counts;
    await runErasure(
      storage,
      r.request_id,
      { email: JANE },
      { now: new Date("2027-01-11T10:00:00Z") },
    );
    expect(await snap()).toEqual(before);
    expect((await storage.erasure.requests.get(r.request_id))?.counts).toEqual(first);
  });

  it("find changes nothing, and lists what's kept with a reason", async () => {
    const before = await q("SELECT * FROM contacts ORDER BY contact_id");
    const f = await findPerson(storage, { email: JANE, name: "Jane Smith", company: "01234567" });
    expect(await q("SELECT * FROM contacts ORDER BY contact_id")).toEqual(before);
    const kept = f.findings.filter((x) => x.action === "keep");
    expect(kept.map((x) => x.place)).toEqual(
      expect.arrayContaining([
        "facts.claims (Companies House)",
        "core.suppressions (domain, company)",
      ]),
    );
    for (const k of kept) expect(k.reason).toBeTruthy();
    expect(f.findings.find((x) => x.place === "core.suppressions")?.action).toBe("convert");
  });
});

describe("approval and the request record", () => {
  it("nothing is wiped before a recorded approval; a defaulted card doesn't approve; another person's email is refused", async () => {
    const r = await openErasureRequest(storage, { email: JANE }, meta, { dcfg, now: NOW });
    await expect(runErasure(storage, r.request_id, { email: JANE }, { now: NOW })).rejects.toThrow(
      /isn't approved/,
    );
    await applyErasureAnswer(storage, ERASURE.ref(r.request_id), "erase", {
      defaulted: true,
      approvalId: null,
      now: NOW,
    });
    expect((await storage.erasure.requests.get(r.request_id))?.status).toBe("open");
    expect((await q("SELECT email FROM contacts WHERE contact_id = 'k_jane'"))[0]?.email).toBe(
      JANE,
    );
    await applyErasureAnswer(storage, ERASURE.ref(r.request_id), "erase", {
      defaulted: false,
      approvalId: "appr_1",
      now: NOW,
    });
    await expect(
      runErasure(storage, r.request_id, { email: "john@acme.example" }, { now: NOW }),
    ).rejects.toThrow(/isn't the one/);
    expect(
      (await storage.decisions.openFor(ERASURE.type, ERASURE.ref(r.request_id)))?.safe_default,
    ).toBe("not_now");
  });

  it("the record holds only hashes, is due one month after receipt, and is done once wiped and both steps are ticked", async () => {
    const r = await eraseJane({ email: JANE, name: "Jane Smith", company: "01234567" } as never);
    const [row] = await q("SELECT * FROM erasure_requests");
    const text = JSON.stringify(row).toLowerCase();
    for (const t of ["jane", "smith", "acme", "01234567"]) expect(text).not.toContain(t);
    expect(row?.email_hmac).toMatch(/^hmac:[0-9a-f]{64}$/);
    expect(row?.person_hmac).toMatch(/^hmac:[0-9a-f]{64}$/);
    expect(row?.due_at).toBe("2027-02-09T09:00:00.000Z");
    let rec = await storage.erasure.requests.get(r.request_id);
    expect(rec?.manual.map((m) => m.key)).toEqual(["mailbox", "ch_cache", "smartlead"]);
    expect(rec?.status).toBe("approved");
    expect(await openErasureDeadlines(storage, NOW)).toEqual([
      expect.objectContaining({ request_id: r.request_id, days_left: 30 }),
    ]);
    for (const k of ["mailbox", "ch_cache", "smartlead"])
      await tickManual(storage, r.request_id, k, { now: NOW });
    rec = await storage.erasure.requests.get(r.request_id);
    expect(rec?.status).toBe("done");
    expect(rec?.completed_at).toBe(NOW.toISOString());
    expect(await openErasureDeadlines(storage, NOW)).toEqual([]);
  });

  it("refuses notes that name the person, and a single first name", async () => {
    await expect(
      openErasureRequest(
        storage,
        { email: JANE },
        { ...meta, note: `from ${JANE}` },
        { dcfg, now: NOW },
      ),
    ).rejects.toThrow(/hashes only/);
    await expect(findPerson(storage, { name: "Jane", company: "01234567" })).rejects.toThrow(
      ErasureError,
    );
  });
});

const ROOT = resolve(import.meta.dirname, "../../../..");
function sourceFiles(): [string, string][] {
  const out: [string, string][] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (["node_modules", "__tests__", "dist", ".wrangler", "migrations"].includes(e.name))
          continue;
        walk(p);
      } else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name))
        out.push([p.slice(ROOT.length + 1), readFileSync(p, "utf8")]);
    }
  };
  for (const d of ["packages", "apps", "scripts"]) walk(join(ROOT, d));
  return out;
}
