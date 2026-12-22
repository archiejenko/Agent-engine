import type { BlobStore } from "./blobs.ts";
import { type Bodies, type BodyKind, bodyOf } from "./bodies.ts";
import type { SqlDriver, SqlValue } from "./driver.ts";
import { normaliseName } from "./erasure-hash.ts";

/**
 * Erase one person on request (Archie, 2026-12-22; docs/plans/erasure.md). Storage half: find everything
 * we hold on them, and wipe it. The job (packages/infra/src/erasure.ts) decides when, after Archie's
 * recorded approval.
 *
 * Rules kept here, each tested:
 * - Suppressions are never deleted. The one change ever made to an entry: an erased person's plain address
 *   is REPLACED by its keyed hash (`convertSuppression`); nothing else updates or deletes the list.
 * - Companies House claims and facts are never touched: `redactClaims` refuses any claim whose source is
 *   Companies House, in its WHERE clause, and only sets the redaction marker. It is the only edit to claims.
 * - Every statement is fixed here; the caller only passes ids and the person's search terms.
 * - Large bodies: the R2 object is deleted before (or replaced with) the row's new body.
 */
export const REMOVED = "[removed]";
export const REDACTED_VALUE = '"[redacted]"';
const CH_SOURCE = "companies_house%";

/** Who to look for. Built by the job from what Archie entered and what it matched. */
export interface ErasureSubject {
  /** Lower-cased emails (given, and those of matched contacts). */
  emails: string[];
  /** SHA-256 of each email (the send log and provider rows store that). */
  email_sha256: string[];
  /** Lower-cased name forms ("jane smith", "smith, jane"); empty when no name is known. */
  names: string[];
  /** The name's words, normalised (for business names). */
  name_tokens: string[];
  /** The company: canonical business ids, its Companies House number (claims, letters, tasks). */
  business_ids: string[];
  ch_number: string | null;
  /** Lower-cased words that show a text is about this company (name, number, domains). */
  company_mentions: string[];
  contact_ids: string[];
}

export type ErasureAction = "wipe" | "keep" | "convert";
export interface ErasureFinding {
  place: string;
  action: ErasureAction;
  count: number;
  reason?: string;
  /** Internal row keys (no personal data). Not stored on the request. */
  refs: string[];
}

const ph = (n: number) => Array(n).fill("?").join(", ");
/** `(instr(lower(a), ?) > 0 OR ...)` over columns × needles, with its params. */
function anyOf(cols: string[], needles: string[]): { sql: string; params: string[] } {
  if (!needles.length) return { sql: "0", params: [] };
  const parts: string[] = [];
  const params: string[] = [];
  for (const c of cols)
    for (const n of needles) {
      parts.push(`instr(lower(coalesce(${c}, '')), ?) > 0`);
      params.push(n);
    }
  return { sql: `(${parts.join(" OR ")})`, params };
}
const has = (text: string, needles: string[]) => {
  const t = text.toLowerCase();
  return needles.some((n) => n && t.includes(n));
};
/** Mentions the person: their email anywhere, or their name in a text that's about their company. */
const mentions = (text: string, s: ErasureSubject, scoped: boolean) =>
  has(text, s.emails) || (has(text, s.names) && (scoped || has(text, s.company_mentions)));
const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Replaces every email and name form (any case) with "[removed]". */
export function redactText(text: string, s: ErasureSubject): string {
  let out = text;
  for (const n of [...s.emails, ...s.names].filter(Boolean).sort((a, b) => b.length - a.length))
    out = out.replace(new RegExp(escapeRe(n), "gi"), REMOVED);
  return out;
}
const key = (r: Record<string, unknown>, cols: string[]) =>
  cols.map((c) => String(r[c])).join("\u0001");
const unkey = (k: string) => k.split("\u0001");

/** Free-text places where the person can be mentioned: the text is redacted in place, the row stays. */
interface TextPlace {
  table: string;
  keys: string[];
  cols: string[];
  /** A body that may live in R2 (inline column, its `<col>_key` siblings). */
  blob?: { col: string; kind: BodyKind };
  /** Rows tied to the company: a name alone is enough there. */
  scope?: { col: string; by: "business_ids" | "ch_number" };
}
export const TEXT_PLACES: readonly TextPlace[] = [
  { table: "decisions", keys: ["id"], cols: ["summary", "context"] },
  { table: "tickets", keys: ["ticket_id"], cols: ["summary"] },
  { table: "ticket_events", keys: ["seq"], cols: ["body"] },
  { table: "alerts", keys: ["id"], cols: ["message"] },
  { table: "digests", keys: ["day"], cols: ["body"] },
  { table: "dept_run_steps", keys: ["run_id", "seq"], cols: ["body"] },
  { table: "workflow_instances", keys: ["id"], cols: ["output"] },
  { table: "idea_thread", keys: ["id"], cols: ["text"] },
  { table: "owner_approvals", keys: ["id"], cols: ["note"] },
  { table: "note_versions", keys: ["id"], cols: [], blob: { col: "body", kind: "note" } },
  {
    table: "briefs",
    keys: ["business_id", "brief_version"],
    cols: [],
    blob: { col: "body", kind: "brief" },
    scope: { col: "business_id", by: "business_ids" },
  },
  {
    table: "demo_pages",
    keys: ["slug"],
    cols: [],
    blob: { col: "html", kind: "demo_html" },
    scope: { col: "entity_id", by: "ch_number" },
  },
];

const SCAN_CAP = 2000;

export function erasureStorage(db: SqlDriver, bodies: Bodies, blobs: BlobStore) {
  const all = <T = Record<string, unknown>>(sql: string, params: SqlValue[] = []) =>
    db.all<T>(sql, params);

  const scopeValues = (p: TextPlace, s: ErasureSubject): string[] =>
    !p.scope
      ? []
      : p.scope.by === "business_ids"
        ? s.business_ids
        : s.ch_number
          ? [s.ch_number]
          : [];

  /** Rows of a text place that mention the person (inline text, and R2 bodies where there are any). */
  async function findText(p: TextPlace, s: ErasureSubject) {
    const scoped = scopeValues(p, s);
    if (p.scope && !scoped.length) return [];
    const cols = [...p.cols, ...(p.blob ? [p.blob.col] : [])];
    const needles = [...s.emails, ...s.names];
    const m = anyOf(cols, needles);
    const blobSql = p.blob ? ` OR ${p.blob.col}_key IS NOT NULL` : "";
    const where = p.scope
      ? `${p.scope.col} IN (${ph(scoped.length)}) AND (${m.sql}${blobSql})`
      : `(${m.sql}${blobSql})`;
    const params = p.scope ? [...scoped, ...m.params] : m.params;
    const extra = p.blob ? `, ${p.blob.col}_key, ${p.blob.col}_size, ${p.blob.col}_sha256` : "";
    const rows = await all(
      `SELECT ${[...p.keys, ...cols].join(", ")}${extra} FROM ${p.table} WHERE ${where} LIMIT ${SCAN_CAP}`,
      params,
    );
    const hits: string[] = [];
    for (const r of rows) {
      let text = p.cols.map((c) => String(r[c] ?? "")).join("\n");
      if (p.blob) text += `\n${await bodies.text(bodyOf(r, p.blob.col))}`;
      if (mentions(text, s, Boolean(p.scope))) hits.push(key(r, p.keys));
    }
    return hits;
  }

  async function wipeText(p: TextPlace, refs: string[], s: ErasureSubject) {
    const where = p.keys.map((k) => `${k} = ?`).join(" AND ");
    const extra = p.blob
      ? `, ${p.blob.col}, ${p.blob.col}_key, ${p.blob.col}_size, ${p.blob.col}_sha256`
      : "";
    let n = 0;
    for (const ref of refs) {
      const ids = unkey(ref);
      const [r] = await all(
        `SELECT ${[...p.keys, ...p.cols].join(", ")}${extra} FROM ${p.table} WHERE ${where}`,
        ids,
      );
      if (!r) continue;
      const sets: string[] = [];
      const params: SqlValue[] = [];
      for (const c of p.cols)
        if (r[c] != null) {
          sets.push(`${c} = ?`);
          params.push(redactText(String(r[c]), s));
        }
      if (p.blob) {
        const old = bodyOf(r, p.blob.col);
        const fresh = await bodies.put(
          p.blob.kind,
          ids.join("-"),
          redactText(await bodies.text(old), s),
        );
        if (old.key && old.key !== fresh.key) await blobs.delete(old.key);
        const c = p.blob.col;
        sets.push(`${c} = ?`, `${c}_key = ?`, `${c}_size = ?`, `${c}_sha256 = ?`);
        params.push(fresh.inline, fresh.key, fresh.size, fresh.sha256);
      }
      if (!sets.length) continue;
      await db.run(`UPDATE ${p.table} SET ${sets.join(", ")} WHERE ${where}`, [...params, ...ids]);
      n++;
    }
    return n;
  }

  /** Clears rows whose body may be in R2: the object first, then the row. */
  async function clearWithBlob(
    rows: { ref: string; blob: string | null }[],
    sql: string,
  ): Promise<number> {
    for (const r of rows) if (r.blob) await blobs.delete(r.blob);
    if (!rows.length) return 0;
    await db.batch(rows.map((r) => ({ sql, params: [r.ref] })));
    return rows.length;
  }

  // ---- the places with a fixed wipe (columns cleared, row kept) ----

  /** Contacts that still hold personal details (a wiped contact has none left). */
  async function findContacts(s: ErasureSubject) {
    if (!s.contact_ids.length) return { count: 0, refs: [] };
    const rows = await all<{ contact_id: string }>(
      `SELECT contact_id FROM contacts WHERE contact_id IN (${ph(s.contact_ids.length)})
         AND (email IS NOT NULL OR name IS NOT NULL OR title IS NOT NULL OR verify_result IS NOT NULL)`,
      s.contact_ids,
    );
    return { count: rows.length, refs: rows.map((r) => r.contact_id) };
  }

  async function findFetches(s: ErasureSubject) {
    const needles = [...s.emails, ...s.names, ...s.company_mentions];
    const m = anyOf(["request", "body"], needles);
    const rows = await all<{
      fetch_key: string;
      request: string;
      body: string | null;
      body_key: string | null;
      body_size: number | null;
      body_sha256: string | null;
    }>(
      `SELECT fetch_key, request, body, body_key, body_size, body_sha256 FROM source_fetches
       WHERE source_id IN (SELECT source_id FROM sources WHERE retain_days IS NOT NULL)
         AND request != '[removed]' AND (${m.sql} OR body_key IS NOT NULL) LIMIT ${SCAN_CAP}`,
      m.params,
    );
    const refs: string[] = [];
    for (const r of rows) {
      const req = r.request ?? "";
      // An R2 body is opened only when the request is about this person or company.
      if (r.body_key && !has(req, needles) && !has(r.body ?? "", needles)) continue;
      const text = `${req}\n${await bodies.text(bodyOf(r, "body"))}`;
      if (mentions(text, s, false)) refs.push(r.fetch_key);
    }
    return { count: refs.length, refs };
  }

  async function findByEmail(table: "outbox" | "provider_leads", s: ErasureSubject) {
    if (!s.emails.length && !s.email_sha256.length) return { count: 0, refs: [] };
    const rows =
      table === "outbox"
        ? await all<{ k: string }>(
            `SELECT id AS k FROM outbox WHERE lower(recipient) IN (${ph(Math.max(1, s.emails.length))})`,
            s.emails.length ? s.emails : [""],
          )
        : await all<{ k: string }>(
            `SELECT provider || char(1) || touch_id AS k FROM provider_leads
             WHERE lower(recipient) IN (${ph(Math.max(1, s.emails.length))})
                OR recipient_hash IN (${ph(Math.max(1, s.email_sha256.length))})`,
            [
              ...(s.emails.length ? s.emails : [""]),
              ...(s.email_sha256.length ? s.email_sha256 : [""]),
            ],
          );
    return { count: rows.length, refs: rows.map((r) => r.k) };
  }

  async function findMail(s: ErasureSubject) {
    const m = anyOf(["from_addr", "to_addr"], s.emails);
    const rows = await all<{ id: string }>(
      `SELECT id FROM mail_messages WHERE body != '[removed]' AND ${m.sql}`,
      m.params,
    );
    return { count: rows.length, refs: rows.map((r) => r.id) };
  }

  async function findWebhooks(s: ErasureSubject) {
    const m = anyOf(["payload"], s.emails);
    const rows = await all<{ k: string }>(
      `SELECT provider || char(1) || event_id AS k FROM webhook_events WHERE payload IS NOT NULL AND ${m.sql}`,
      m.params,
    );
    return { count: rows.length, refs: rows.map((r) => r.k) };
  }

  async function findApprovals(s: ErasureSubject) {
    const cols = ["item_shown", "edited_text", "comment"];
    const byEmail = anyOf(cols, s.emails);
    const byName = anyOf(cols, s.names);
    const rows = await all<{ id: number }>(
      `SELECT id FROM approvals WHERE item_shown != '[removed]' AND (${byEmail.sql}
         OR (task_id IN (SELECT task_id FROM tasks WHERE entity_ref = ?) AND ${byName.sql}))`,
      [...byEmail.params, s.ch_number ?? "", ...byName.params],
    );
    return { count: rows.length, refs: rows.map((r) => String(r.id)) };
  }

  async function findRunLog(s: ErasureSubject, taskIds: string[]) {
    const refs = new Map<string, string | null>();
    const check = async (rows: Record<string, unknown>[], scoped: boolean) => {
      for (const r of rows) {
        const text = r.body_key
          ? await bodies.text(bodyOf({ ...r, body: r.output }, "body"))
          : String(r.output ?? "");
        if (mentions(text, s, scoped)) refs.set(String(r.id), (r.body_key as string) ?? null);
      }
    };
    const m = anyOf(["output"], s.emails);
    await check(
      await all(
        `SELECT id, output, body_key, body_size, body_sha256 FROM run_log WHERE output != '[removed]' AND ${m.sql} LIMIT ${SCAN_CAP}`,
        m.params,
      ),
      false,
    );
    for (let i = 0; i < taskIds.length; i += 80) {
      const ids = taskIds.slice(i, i + 80);
      await check(
        await all(
          `SELECT id, output, body_key, body_size, body_sha256 FROM run_log WHERE output != '[removed]' AND task_id IN (${ph(ids.length)})`,
          ids,
        ),
        true,
      );
    }
    return { count: refs.size, refs: [...refs.keys()] };
  }

  async function findDeadLetters(s: ErasureSubject) {
    const m = anyOf(["body"], s.emails);
    const rows = await all<{ id: string }>(
      `SELECT id FROM dead_letters WHERE body != '[removed]' AND ${m.sql}`,
      m.params,
    );
    return { count: rows.length, refs: rows.map((r) => r.id) };
  }

  async function findLetters(s: ErasureSubject) {
    if (!s.ch_number || !s.names.length) return { count: 0, refs: [] };
    const m = anyOf(["address"], s.names);
    const rows = await all<{ task_id: string }>(
      `SELECT task_id FROM letters WHERE entity_id = ? AND ${m.sql}`,
      [s.ch_number, ...m.params],
    );
    return { count: rows.length, refs: rows.map((r) => r.task_id) };
  }

  /** Non-Companies House businesses (sole traders) whose name is the person's own name. */
  async function findBusinessNames(s: ErasureSubject) {
    if (!s.name_tokens.length) return { count: 0, refs: [] };
    const ids = s.business_ids.filter((b) => !b.toLowerCase().startsWith("gb-ch:"));
    if (!ids.length) return { count: 0, refs: [] };
    const rows = await all<{ business_id: string; name: string }>(
      `SELECT business_id, name FROM businesses WHERE business_id IN (${ph(ids.length)}) AND name != '[erased]'`,
      ids,
    );
    const refs = rows
      .filter((r) => {
        const words = new Set(normaliseName(r.name).split(" "));
        return s.name_tokens.every((t) => words.has(t));
      })
      .map((r) => r.business_id);
    return { count: refs.length, refs };
  }

  /** Claims that name the person, split: Companies House (kept) and every other source (redacted). */
  async function findClaims(s: ErasureSubject) {
    if (!s.ch_number) return { ch: [] as string[], other: [] as string[] };
    const m = anyOf(["value", "evidence"], [...s.emails, ...s.names]);
    const rows = await all<{ claim_id: string; source: string }>(
      `SELECT claim_id, source FROM claims WHERE entity_id = ? AND redacted_reason IS NULL AND ${m.sql}`,
      [s.ch_number, ...m.params],
    );
    const isCh = (src: string) => src.toLowerCase().startsWith("companies_house");
    return {
      ch: rows.filter((r) => isCh(r.source)).map((r) => r.claim_id),
      other: rows.filter((r) => !isCh(r.source)).map((r) => r.claim_id),
    };
  }

  /**
   * The ONLY edit ever made to a claim: the value becomes "[redacted]" and the evidence a pointer to the
   * redaction, with reason "erasure". The row stays. A Companies House claim is refused by the WHERE
   * clause, whatever the caller passes. Returns how many claims were redacted.
   */
  async function redactClaims(claimIds: string[], now: string): Promise<number> {
    let n = 0;
    for (const id of claimIds) {
      const before = await all(
        `SELECT 1 FROM claims WHERE claim_id = ? AND redacted_reason IS NULL AND source NOT LIKE ?`,
        [id, CH_SOURCE],
      );
      if (!before.length) continue;
      await db.run(
        `UPDATE claims SET value = '"[redacted]"',
           evidence = CASE
             WHEN evidence IS NULL THEN NULL
             WHEN json_extract(evidence, '$.kind') = 'span' THEN '{"kind":"span","ref":"redacted:erasure","text":"[redacted]"}'
             ELSE '{"kind":"record","ref":"redacted:erasure"}' END,
           redacted_reason = 'erasure', redacted_at = ?
         WHERE claim_id = ? AND redacted_reason IS NULL AND source NOT LIKE ?`,
        [now, id, CH_SOURCE],
      );
      n++;
    }
    return n;
  }

  return {
    erasure: {
      /** Everything held on the person: where, how many, and whether it's wiped or kept (and why). */
      async find(s: ErasureSubject, o: { taskIds: string[] }): Promise<ErasureFinding[]> {
        const f: ErasureFinding[] = [];
        const push = (
          place: string,
          action: ErasureAction,
          r: { count: number; refs: string[] },
          reason?: string,
        ) => {
          if (r.count > 0)
            f.push({ place, action, count: r.count, refs: r.refs, ...(reason ? { reason } : {}) });
        };
        push("facts.contacts", "wipe", await findContacts(s));
        push("facts.source_fetches", "wipe", await findFetches(s));
        push("core.outbox", "wipe", await findByEmail("outbox", s));
        push("core.mail_messages", "wipe", await findMail(s));
        push("core.provider_leads", "wipe", await findByEmail("provider_leads", s));
        push("core.webhook_events", "wipe", await findWebhooks(s));
        push("core.approvals", "wipe", await findApprovals(s));
        push("telemetry.run_log", "wipe", await findRunLog(s, o.taskIds));
        push("telemetry.dead_letters", "wipe", await findDeadLetters(s));
        push("core.letters", "wipe", await findLetters(s));
        push("facts.businesses", "wipe", await findBusinessNames(s));
        for (const p of TEXT_PLACES) {
          const refs = await findText(p, s);
          const store = p.table === "briefs" ? "facts" : "core";
          push(`${store}.${p.table}`, "wipe", { count: refs.length, refs });
        }
        const claims = await findClaims(s);
        push("facts.claims", "wipe", { count: claims.other.length, refs: claims.other });
        push(
          "facts.claims (Companies House)",
          "keep",
          { count: claims.ch.length, refs: claims.ch },
          "Companies House public register: never wiped (Archie, 2026-12-22)",
        );
        // Suppressions: a plain address is converted to its keyed hash; nothing is removed.
        if (s.emails.length) {
          const plain = await all<{ address: string }>(
            `SELECT address FROM suppressions WHERE address IN (${ph(s.emails.length)})`,
            s.emails,
          );
          push("core.suppressions", "convert", {
            count: plain.length,
            refs: plain.map((r) => r.address),
          });
          const domains = [...new Set(s.emails.map((e) => e.split("@")[1] ?? "").filter(Boolean))];
          const scoped = [
            ...domains,
            ...domains.map((d) => `@${d}`),
            ...s.business_ids.map((b) => `business:${b.toLowerCase()}`),
            ...(s.ch_number ? [`entity:${s.ch_number.toLowerCase()}`] : []),
          ];
          const kept = scoped.length
            ? await all<{ address: string }>(
                `SELECT address FROM suppressions WHERE address IN (${ph(scoped.length)})`,
                scoped,
              )
            : [];
          push(
            "core.suppressions (domain, company)",
            "keep",
            { count: kept.length, refs: [] },
            "about the company, not the person: kept as they are (Archie, 2026-12-22)",
          );
        }
        if (s.email_sha256.length) {
          const audit = await all<{ n: number }>(
            `SELECT COUNT(*) AS n FROM audit_log WHERE recipient_hash IN (${ph(s.email_sha256.length)})`,
            s.email_sha256,
          );
          push(
            "telemetry.audit_log",
            "keep",
            { count: Number(audit[0]?.n ?? 0), refs: [] },
            "evidence that each send was lawful; holds only a hash of the address",
          );
        }
        if (s.emails.length) {
          const cust = await all<{ n: number }>(
            `SELECT COUNT(*) AS n FROM customers WHERE lower(email) IN (${ph(s.emails.length)})`,
            s.emails,
          );
          const claimsRows = await all<{ n: number }>(
            `SELECT COUNT(*) AS n FROM site_claims WHERE lower(email) IN (${ph(s.emails.length)})`,
            s.emails,
          );
          const n = Number(cust[0]?.n ?? 0) + Number(claimsRows[0]?.n ?? 0);
          push(
            "core.customers, core.site_claims",
            "keep",
            { count: n, refs: [] },
            "a customer's records are kept six years (accounting law)",
          );
        }
        if (s.contact_ids.length) {
          const t = await all<{ n: number }>(
            `SELECT COUNT(*) AS n FROM touches WHERE contact_id IN (${ph(s.contact_ids.length)})`,
            s.contact_ids,
          );
          push(
            "core.touches",
            "keep",
            { count: Number(t[0]?.n ?? 0), refs: [] },
            "ids, dates and outcomes only: no personal data once the contact is wiped",
          );
        }
        return f;
      },

      /** Wipes one finding's rows. Returns how many changed. */
      async wipe(f: ErasureFinding, s: ErasureSubject, now: string): Promise<number> {
        if (f.action !== "wipe") return 0;
        const refs = f.refs;
        switch (f.place) {
          case "facts.contacts":
            if (!refs.length) return 0;
            await db.batch(
              refs.map((id) => ({
                sql: `UPDATE contacts SET email = NULL, name = NULL, title = NULL, email_verified = 'unknown', verifier_source_id = NULL, verify_result = NULL, verified_at = NULL, provider_verified = NULL WHERE contact_id = ?`,
                params: [id],
              })),
            );
            return refs.length;
          case "facts.source_fetches": {
            const rows = refs.length
              ? await all<{ fetch_key: string; body_key: string | null }>(
                  `SELECT fetch_key, body_key FROM source_fetches WHERE fetch_key IN (${ph(refs.length)})`,
                  refs,
                )
              : [];
            return clearWithBlob(
              rows.map((r) => ({ ref: r.fetch_key, blob: r.body_key })),
              `UPDATE source_fetches SET request = '[removed]', body = NULL, body_key = NULL, body_size = NULL, body_sha256 = NULL, ids = '[]' WHERE fetch_key = ?`,
            );
          }
          case "core.outbox": {
            const rows = refs.length
              ? await all<{ id: string; body_key: string | null }>(
                  `SELECT id, body_key FROM outbox WHERE id IN (${ph(refs.length)})`,
                  refs,
                )
              : [];
            return clearWithBlob(
              rows.map((r) => ({ ref: r.id, blob: r.body_key })),
              `UPDATE outbox SET recipient = '[removed]', subject = '[removed]', body = '[removed]', body_key = NULL, body_size = NULL, body_sha256 = NULL WHERE id = ?`,
            );
          }
          case "core.mail_messages": {
            const rows = refs.length
              ? await all<{ id: string; body_key: string | null }>(
                  `SELECT id, body_key FROM mail_messages WHERE id IN (${ph(refs.length)})`,
                  refs,
                )
              : [];
            return clearWithBlob(
              rows.map((r) => ({ ref: r.id, blob: r.body_key })),
              `UPDATE mail_messages SET from_addr = '[removed]', to_addr = '[removed]', subject = '[removed]', body = '[removed]', body_key = NULL, body_size = NULL, body_sha256 = NULL WHERE id = ?`,
            );
          }
          case "core.provider_leads":
            if (!refs.length) return 0;
            await db.batch(
              refs.map((r) => ({
                sql: `UPDATE provider_leads SET recipient = '[removed]', recipient_hash = '[removed]', email_stats_id = NULL WHERE provider = ? AND touch_id = ?`,
                params: unkey(r),
              })),
            );
            return refs.length;
          case "core.webhook_events":
            if (!refs.length) return 0;
            await db.batch(
              refs.map((r) => ({
                sql: `UPDATE webhook_events SET payload = NULL WHERE provider = ? AND event_id = ?`,
                params: unkey(r),
              })),
            );
            return refs.length;
          case "core.approvals":
            if (!refs.length) return 0;
            await db.batch(
              refs.map((id) => ({
                sql: `UPDATE approvals SET item_shown = '[removed]', edited_text = NULL, comment = NULL WHERE id = ?`,
                params: [Number(id)],
              })),
            );
            return refs.length;
          case "telemetry.run_log": {
            const rows = refs.length
              ? await all<{ id: number; body_key: string | null }>(
                  `SELECT id, body_key FROM run_log WHERE id IN (${ph(refs.length)})`,
                  refs.map(Number),
                )
              : [];
            return clearWithBlob(
              rows.map((r) => ({ ref: String(r.id), blob: r.body_key })),
              `UPDATE run_log SET output = '[removed]', body_key = NULL, body_size = NULL, body_sha256 = NULL WHERE id = CAST(? AS INTEGER)`,
            );
          }
          case "telemetry.dead_letters":
            if (!refs.length) return 0;
            await db.batch(
              refs.map((id) => ({
                sql: `UPDATE dead_letters SET body = '[removed]' WHERE id = ?`,
                params: [id],
              })),
            );
            return refs.length;
          case "core.letters": {
            const rows = refs.length
              ? await all<{ task_id: string; pdf_b64_key: string | null }>(
                  `SELECT task_id, pdf_b64_key FROM letters WHERE task_id IN (${ph(refs.length)})`,
                  refs,
                )
              : [];
            return clearWithBlob(
              rows.map((r) => ({ ref: r.task_id, blob: r.pdf_b64_key })),
              `UPDATE letters SET address = '[]', pdf_b64 = '', pdf_b64_key = NULL, pdf_b64_size = NULL, pdf_b64_sha256 = NULL WHERE task_id = ?`,
            );
          }
          case "facts.businesses":
            if (!refs.length) return 0;
            await db.batch(
              refs.map((id) => ({
                // Never a Companies House company: the WHERE refuses one.
                sql: `UPDATE businesses SET name = '[erased]', name_normalised = '[erased]', updated_at = ? WHERE business_id = ? AND business_id NOT LIKE 'gb-ch:%'`,
                params: [now, id],
              })),
            );
            return refs.length;
          case "facts.claims":
            return redactClaims(refs, now);
        }
        const p = TEXT_PLACES.find((x) => f.place.endsWith(`.${x.table}`));
        return p ? wipeText(p, refs, s) : 0;
      },

      redactClaims: (ids: string[], now: string) => redactClaims(ids, now),

      /** The (entity, field) pairs of these claims, for the fact rebuild. */
      async claimPairs(claimIds: string[]): Promise<{ entity_id: string; field: string }[]> {
        if (!claimIds.length) return [];
        return all<{ entity_id: string; field: string }>(
          `SELECT DISTINCT entity_id, field FROM claims WHERE claim_id IN (${ph(claimIds.length)}) AND entity_id IS NOT NULL`,
          claimIds,
        );
      },

      /**
       * Blanks earlier versions of a non-Companies House fact that name the person (the current fact is
       * rebuilt from the remaining claims). A field with any Companies House claim for that company is left
       * alone. Returns how many versions changed.
       */
      async redactFactVersions(
        pairs: { entity_id: string; field: string }[],
        s: ErasureSubject,
      ): Promise<number> {
        let n = 0;
        for (const p of pairs) {
          const ch = await all(
            `SELECT 1 FROM claims WHERE entity_id = ? AND field = ? AND source LIKE ? LIMIT 1`,
            [p.entity_id, p.field, CH_SOURCE],
          );
          if (ch.length) continue;
          const rows = await all<{ version: number; value: string }>(
            `SELECT version, value FROM verified_fact_versions WHERE entity_id = ? AND field = ?`,
            [p.entity_id, p.field],
          );
          for (const r of rows)
            if (has(r.value, [...s.emails, ...s.names])) {
              await db.run(
                `UPDATE verified_fact_versions SET value = '"[redacted]"' WHERE entity_id = ? AND field = ? AND version = ?`,
                [p.entity_id, p.field, r.version],
              );
              n++;
            }
        }
        return n;
      },

      /**
       * The one change ever made to a suppression entry: a plain address becomes its keyed hash (the row,
       * its date and scope stay; the reason gains "erasure"). Then each keyed entry is made sure of. Nothing
       * is ever deleted: if the keyed entry already exists, the plain one is left and reported. Returns how
       * many plain entries were converted.
       */
      async suppressErased(o: {
        pairs: { plain: string; keyed: string }[];
        extra: string[];
        now: string;
      }): Promise<number> {
        let converted = 0;
        for (const { plain, keyed } of o.pairs) {
          const exists = await all("SELECT 1 FROM suppressions WHERE address = ?", [keyed]);
          const isPlain = await all("SELECT 1 FROM suppressions WHERE address = ?", [plain]);
          if (isPlain.length && !exists.length) {
            await db.run(
              `UPDATE suppressions SET address = ?, reason = 'erasure: ' || reason WHERE address = ?`,
              [keyed, plain],
            );
            converted++;
          }
        }
        for (const k of [...o.pairs.map((p) => p.keyed), ...o.extra])
          await db.run(
            `INSERT OR IGNORE INTO suppressions (address, reason, added_at, scope, market, source) VALUES (?, 'erasure', ?, 'address', NULL, 'erasure')`,
            [k, o.now],
          );
        return converted;
      },

      /** Contacts at these businesses with a name (the job matches names in code). */
      async namedContacts(businessIds: string[]) {
        if (!businessIds.length) return [];
        return all<{ contact_id: string; business_id: string; email: string | null; name: string }>(
          `SELECT contact_id, business_id, email, name FROM contacts WHERE business_id IN (${ph(businessIds.length)}) AND name IS NOT NULL`,
          businessIds,
        );
      },
      async contactsByEmail(emails: string[]) {
        if (!emails.length) return [];
        return all<{
          contact_id: string;
          business_id: string;
          email: string | null;
          name: string | null;
        }>(
          `SELECT contact_id, business_id, email, name FROM contacts WHERE lower(email) IN (${ph(emails.length)})`,
          emails,
        );
      },
      /** A company by Companies House number, business id or exact name. */
      async businesses(q: string) {
        const t = q.trim();
        const ch = t.toUpperCase().match(/^(?:GB-CH:)?([A-Z0-9]{8})$/)?.[1];
        return all<{ business_id: string; name: string; primary_domain: string | null }>(
          `SELECT business_id, name, primary_domain FROM businesses
           WHERE business_id = ? OR business_id = ? OR lower(name) = lower(?) LIMIT 20`,
          [t, ch ? `gb-ch:${ch}` : "", t],
        );
      },
      /** Tasks about a company (for its drafts and run log). */
      async taskIds(chNumber: string | null) {
        if (!chNumber) return [];
        const r = await all<{ task_id: string }>(
          `SELECT task_id FROM tasks WHERE entity_ref = ? LIMIT ${SCAN_CAP}`,
          [chNumber],
        );
        return r.map((x) => x.task_id);
      },

      // ---- the request record: hashes only ----
      requests: {
        async create(r: {
          request_id: string;
          received_at: string;
          due_at: string;
          channel: "reply" | "email" | "other";
          email_hmac: string | null;
          person_hmac: string | null;
          identity_check: string;
          manual: { key: string; label: string; done_at: string | null }[];
          note: string | null;
          now: string;
        }) {
          await db.run(
            `INSERT INTO erasure_requests (request_id, received_at, due_at, channel, email_hmac, person_hmac, identity_check, manual, note, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              r.request_id,
              r.received_at,
              r.due_at,
              r.channel,
              r.email_hmac,
              r.person_hmac,
              r.identity_check,
              JSON.stringify(r.manual),
              r.note,
              r.now,
              r.now,
            ],
          );
        },
        async get(id: string) {
          const [r] = await all<ErasureRequestRow>(
            `SELECT * FROM erasure_requests WHERE request_id = ?`,
            [id],
          );
          return r ? parseRequest(r) : null;
        },
        async list(o: { open?: boolean } = {}) {
          const rows = await all<ErasureRequestRow>(
            o.open
              ? `SELECT * FROM erasure_requests WHERE status IN ('open', 'approved') ORDER BY due_at`
              : `SELECT * FROM erasure_requests ORDER BY received_at DESC LIMIT 200`,
          );
          return rows.map(parseRequest);
        },
        async update(
          id: string,
          p: Partial<{
            status: "open" | "approved" | "done" | "cancelled";
            decision_id: string;
            approval_id: string;
            found: unknown;
            counts: unknown;
            kept: unknown;
            manual: unknown;
            completed_at: string;
          }>,
          now: string,
        ) {
          const sets: string[] = [];
          const params: SqlValue[] = [];
          for (const [k, v] of Object.entries(p)) {
            if (
              ![
                "status",
                "decision_id",
                "approval_id",
                "found",
                "counts",
                "kept",
                "manual",
                "completed_at",
              ].includes(k)
            )
              continue;
            sets.push(`${k} = ?`);
            params.push(typeof v === "object" && v !== null ? JSON.stringify(v) : (v as SqlValue));
          }
          if (!sets.length) return;
          await db.run(
            `UPDATE erasure_requests SET ${sets.join(", ")}, updated_at = ? WHERE request_id = ?`,
            [...params, now, id],
          );
        },
      },
    },
  };
}
export type ErasureStorage = ReturnType<typeof erasureStorage>;

interface ErasureRequestRow {
  request_id: string;
  received_at: string;
  due_at: string;
  channel: "reply" | "email" | "other";
  email_hmac: string | null;
  person_hmac: string | null;
  identity_check: string;
  status: "open" | "approved" | "done" | "cancelled";
  decision_id: string | null;
  approval_id: string | null;
  found: string;
  counts: string;
  kept: string;
  manual: string;
  note: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}
export interface ErasureRequest
  extends Omit<ErasureRequestRow, "found" | "counts" | "kept" | "manual"> {
  found: Omit<ErasureFinding, "refs">[];
  counts: Record<string, number | string | null>;
  kept: Omit<ErasureFinding, "refs">[];
  manual: { key: string; label: string; done_at: string | null }[];
}
function parseRequest(r: ErasureRequestRow): ErasureRequest {
  return {
    ...r,
    found: JSON.parse(r.found),
    counts: JSON.parse(r.counts),
    kept: JSON.parse(r.kept),
    manual: JSON.parse(r.manual),
  };
}
