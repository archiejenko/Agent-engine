import type { BlobStore } from "./blobs.ts";
import type { SqlDriver, SqlValue } from "./driver.ts";

/**
 * The data retention job's reads and wipes (Archie, 2026-12-22; plan docs/plans/data-retention.md).
 *
 * After its retention period, everything that links a person to our outreach is wiped: found emails, email
 * checks, contacts' personal details, message text, notes on drafts, webhook payloads and letter PDFs.
 * Keys, business ids, dates and statuses stay, so scores, outcomes and the ledger still add up.
 *
 * NEVER touched, whatever the config says: `suppressions` (an opt-out is kept for good) and every Companies
 * House fact (`claims`, `verified_facts` and their history). No statement in this file names those tables;
 * a test checks that.
 *
 * Every statement is a fixed string here, one per target: config only chooses the periods, never a table
 * or column. Large bodies in the blob store (R2) are deleted before their row is cleared.
 */
export const REMOVED = "[removed]";

/** A target with one age column and one period. Contacts and source fetches have their own rules. */
export type SimpleTarget =
  | "provider_leads"
  | "outbox"
  | "mail_messages"
  | "approvals"
  | "webhook_events"
  | "letters"
  | "run_log"
  | "dead_letters";
export const SIMPLE_TARGETS: readonly SimpleTarget[] = [
  "provider_leads",
  "outbox",
  "mail_messages",
  "approvals",
  "webhook_events",
  "letters",
  "run_log",
  "dead_letters",
];
export type RetentionTarget = SimpleTarget | "contacts" | "source_fetches";

interface SimpleSql {
  /** Rows past the cutoff that still hold something to wipe. Params: [cutoff]. */
  count: string;
  /** The same rows, at most `limit`: their key(s) and any blob key. Params: [cutoff, limit]. */
  pick: string;
  /** Clears one row. Params: the row's key(s). */
  wipe: string;
}

const SIMPLE: Record<SimpleTarget, SimpleSql> = {
  provider_leads: {
    count: `SELECT COUNT(*) AS n FROM provider_leads WHERE updated_at < ? AND recipient != '[removed]'`,
    pick: `SELECT provider AS k1, touch_id AS k2, NULL AS blob FROM provider_leads WHERE updated_at < ? AND recipient != '[removed]' ORDER BY updated_at LIMIT ?`,
    wipe: `UPDATE provider_leads SET recipient = '[removed]', recipient_hash = '[removed]', email_stats_id = NULL WHERE provider = ? AND touch_id = ?`,
  },
  outbox: {
    count: `SELECT COUNT(*) AS n FROM outbox WHERE created_at < ? AND recipient != '[removed]'`,
    pick: `SELECT id AS k1, NULL AS k2, body_key AS blob FROM outbox WHERE created_at < ? AND recipient != '[removed]' ORDER BY created_at LIMIT ?`,
    wipe: `UPDATE outbox SET recipient = '[removed]', subject = '[removed]', body = '[removed]', body_key = NULL, body_size = NULL, body_sha256 = NULL WHERE id = ?`,
  },
  mail_messages: {
    count: `SELECT COUNT(*) AS n FROM mail_messages WHERE received_at < ? AND body != '[removed]'`,
    pick: `SELECT id AS k1, NULL AS k2, body_key AS blob FROM mail_messages WHERE received_at < ? AND body != '[removed]' ORDER BY received_at LIMIT ?`,
    wipe: `UPDATE mail_messages SET from_addr = '[removed]', to_addr = '[removed]', subject = '[removed]', body = '[removed]', body_key = NULL, body_size = NULL, body_sha256 = NULL WHERE id = ?`,
  },
  // Notes on drafts: what was shown, Archie's edit and his comment. The decision itself stays.
  approvals: {
    count: `SELECT COUNT(*) AS n FROM approvals WHERE decided_at < ? AND item_shown != '[removed]'`,
    pick: `SELECT id AS k1, NULL AS k2, NULL AS blob FROM approvals WHERE decided_at < ? AND item_shown != '[removed]' ORDER BY decided_at LIMIT ?`,
    wipe: `UPDATE approvals SET item_shown = '[removed]', edited_text = NULL, comment = NULL WHERE id = ?`,
  },
  // Only the id is needed to spot a replayed delivery; the payload (reply text, addresses) goes.
  webhook_events: {
    count: `SELECT COUNT(*) AS n FROM webhook_events WHERE received_at < ? AND payload IS NOT NULL`,
    pick: `SELECT provider AS k1, event_id AS k2, NULL AS blob FROM webhook_events WHERE received_at < ? AND payload IS NOT NULL ORDER BY received_at LIMIT ?`,
    wipe: `UPDATE webhook_events SET payload = NULL WHERE provider = ? AND event_id = ?`,
  },
  letters: {
    count: `SELECT COUNT(*) AS n FROM letters WHERE created_at < ? AND (pdf_b64 != '' OR pdf_b64_key IS NOT NULL)`,
    pick: `SELECT task_id AS k1, NULL AS k2, pdf_b64_key AS blob FROM letters WHERE created_at < ? AND (pdf_b64 != '' OR pdf_b64_key IS NOT NULL) ORDER BY created_at LIMIT ?`,
    wipe: `UPDATE letters SET pdf_b64 = '', pdf_b64_key = NULL, pdf_b64_size = NULL, pdf_b64_sha256 = NULL WHERE task_id = ?`,
  },
  run_log: {
    count: `SELECT COUNT(*) AS n FROM run_log WHERE timestamp < ? AND output != '[removed]'`,
    pick: `SELECT id AS k1, NULL AS k2, body_key AS blob FROM run_log WHERE timestamp < ? AND output != '[removed]' ORDER BY timestamp LIMIT ?`,
    wipe: `UPDATE run_log SET output = '[removed]', body_key = NULL, body_size = NULL, body_sha256 = NULL WHERE id = ?`,
  },
  dead_letters: {
    count: `SELECT COUNT(*) AS n FROM dead_letters WHERE received_at < ? AND body != '[removed]'`,
    pick: `SELECT id AS k1, NULL AS k2, NULL AS blob FROM dead_letters WHERE received_at < ? AND body != '[removed]' ORDER BY received_at LIMIT ?`,
    wipe: `UPDATE dead_letters SET body = '[removed]' WHERE id = ?`,
  },
};

const CONTACT_CANDIDATES = `SELECT contact_id FROM contacts WHERE fetched_at < ? AND contact_id > ? AND (email IS NOT NULL OR name IS NOT NULL OR title IS NOT NULL) ORDER BY contact_id LIMIT ?`;
const CONTACT_WIPE = `UPDATE contacts SET email = NULL, name = NULL, title = NULL, email_verified = 'unknown', verifier_source_id = NULL, verify_result = NULL, verified_at = NULL, provider_verified = NULL WHERE contact_id = ?`;
// D1 allows 100 bound parameters per statement.
const TOUCH_CHUNK = 90;
const lastTouchSql = (n: number) =>
  `SELECT contact_id, MAX(created_at) AS last FROM touches WHERE contact_id IN (${Array(n).fill("?").join(", ")}) GROUP BY contact_id`;
// A fetch from a source that keeps personal data for `retain_days` (people finder, email checks).
const FETCH_DUE = `FROM source_fetches f JOIN sources s ON s.source_id = f.source_id WHERE s.retain_days IS NOT NULL AND julianday(?) - julianday(f.fetched_at) > s.retain_days AND (f.body IS NOT NULL OR f.body_key IS NOT NULL OR f.request != '[removed]')`;
const FETCH_COUNT = `SELECT COUNT(*) AS n ${FETCH_DUE}`;
const FETCH_PICK = `SELECT f.fetch_key AS k1, f.body_key AS blob ${FETCH_DUE} ORDER BY f.fetched_at LIMIT ?`;
const FETCH_WIPE = `UPDATE source_fetches SET request = '[removed]', body = NULL, body_key = NULL, body_size = NULL, body_sha256 = NULL, ids = '[]' WHERE fetch_key = ?`;

type Picked = { k1: SqlValue; k2?: SqlValue; blob: string | null };

export function retentionStorage(db: SqlDriver, blobs: BlobStore) {
  /** Deletes each row's blob first, then clears the row: a failure leaves no unreachable copy behind. */
  const clear = async (rows: Picked[], wipeSql: string, twoKeys: boolean) => {
    for (const r of rows) if (r.blob) await blobs.delete(r.blob);
    if (!rows.length) return 0;
    await db.batch(
      rows.map((r) => ({
        sql: wipeSql,
        params: twoKeys ? [r.k1, r.k2 ?? null] : [r.k1],
      })),
    );
    return rows.length;
  };
  return {
    retention: {
      /** How many rows of a simple target are past `cutoff` (ISO time) and not yet wiped. */
      async count(target: SimpleTarget, cutoff: string): Promise<number> {
        const r = await db.all<{ n: number }>(SIMPLE[target].count, [cutoff]);
        return Number(r[0]?.n ?? 0);
      },
      /** Wipes up to `limit` such rows; returns how many. */
      async wipe(target: SimpleTarget, cutoff: string, limit: number): Promise<number> {
        const s = SIMPLE[target];
        const rows = await db.all<Picked>(s.pick, [cutoff, limit]);
        return clear(rows, s.wipe, s.wipe.split("?").length - 1 === 2);
      },
      /**
       * Contacts found before `cutoff` that still hold personal details, in id order after `after` (a
       * cursor, so contacts that must be kept never block the ones behind them).
       */
      async contactCandidates(cutoff: string, after: string, limit: number): Promise<string[]> {
        const r = await db.all<{ contact_id: string }>(CONTACT_CANDIDATES, [cutoff, after, limit]);
        return r.map((x) => x.contact_id);
      },
      /** The latest touch (any status) for each contact that has one. */
      async lastTouches(contactIds: string[]): Promise<Map<string, string>> {
        const out = new Map<string, string>();
        for (let i = 0; i < contactIds.length; i += TOUCH_CHUNK) {
          const ids = contactIds.slice(i, i + TOUCH_CHUNK);
          const rows = await db.all<{ contact_id: string; last: string }>(
            lastTouchSql(ids.length),
            ids,
          );
          for (const r of rows) if (r.last) out.set(r.contact_id, r.last);
        }
        return out;
      },
      async wipeContacts(contactIds: string[]): Promise<number> {
        if (!contactIds.length) return 0;
        await db.batch(contactIds.map((id) => ({ sql: CONTACT_WIPE, params: [id] })));
        return contactIds.length;
      },
      /** Source fetches past their source's `retain_days` at `now` and not yet wiped. */
      async fetchCount(now: string): Promise<number> {
        const r = await db.all<{ n: number }>(FETCH_COUNT, [now]);
        return Number(r[0]?.n ?? 0);
      },
      async wipeFetches(now: string, limit: number): Promise<number> {
        const rows = await db.all<Picked>(FETCH_PICK, [now, limit]);
        return clear(rows, FETCH_WIPE, false);
      },
    },
  };
}
export type RetentionStorage = ReturnType<typeof retentionStorage>;

/** Every SQL statement above, for the test that no statement names a protected table. */
export const RETENTION_SQL: readonly string[] = [
  ...Object.values(SIMPLE).flatMap((s) => [s.count, s.pick, s.wipe]),
  CONTACT_CANDIDATES,
  CONTACT_WIPE,
  lastTouchSql(TOUCH_CHUNK),
  FETCH_COUNT,
  FETCH_PICK,
  FETCH_WIPE,
];
