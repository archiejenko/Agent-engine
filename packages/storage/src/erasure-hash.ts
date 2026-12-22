import type { SqlDriver } from "./driver.ts";

/**
 * Keyed suppression entries left by an erasure (Archie, 2026-12-22; docs/plans/erasure.md).
 *
 * An erasure replaces a person's email (or, with no email, their name at a company) on the suppression
 * list with `hmac:<HMAC-SHA-256 hex>`, keyed with the ERASURE_HASH_KEY secret. Storage never sees the key:
 * the composition root hands it a function (built in packages/infra/src/keys.ts, the only reader of key
 * values) that returns the hex for a text, or null when the key isn't set.
 *
 * The send and contact checks match these entries through that function. They FAIL CLOSED: if keyed
 * entries exist and no hash can be computed (no function, or the key is missing), every email is treated as
 * suppressed, because an erased person could otherwise be contacted again.
 */
export const HMAC_PREFIX = "hmac:";
export const ERASURE_KEY_MISSING = "erasure:key_missing";

/** Returns the HMAC-SHA-256 hex of `text`, or null when the key isn't available. */
export type ErasureHasher = (text: string) => Promise<string | null>;

export function normaliseEmail(email: string) {
  return email.trim().toLowerCase();
}

/** A person's name in a form that ignores case, punctuation and order ("SMITH, Jane" = "Jane Smith"). */
export function normaliseName(name: string) {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(Boolean)
    .sort()
    .join(" ");
}

/** The texts that are hashed: one per email, one per person at a business. */
export const hashText = {
  email: (email: string) => `email:${normaliseEmail(email)}`,
  person: (businessId: string, name: string) =>
    `person:${businessId.trim().toLowerCase()}|${normaliseName(name)}`,
};

export interface ErasureHashSlot {
  /** Set by the composition root (Worker, Node API, runner). Null clears it. */
  use(h: ErasureHasher | null): void;
  /** `hmac:<hex>` for a text, or null when no hash can be computed. */
  key(text: string): Promise<string | null>;
}

export function erasureHashSlot(): ErasureHashSlot {
  let hasher: ErasureHasher | null = null;
  return {
    use(h) {
      hasher = h;
    },
    async key(text) {
      if (!hasher) return null;
      const hex = await hasher(text);
      return hex ? `${HMAC_PREFIX}${hex}` : null;
    },
  };
}

// Range on the primary key (uses the index; LIKE wouldn't on every engine).
const ANY_KEYED =
  "SELECT address FROM suppressions WHERE address >= 'hmac:' AND address < 'hmac;' LIMIT 1";

/**
 * The keyed entries to look for when checking these emails and people, or `blocked` when keyed entries
 * exist but can't be checked (fail closed).
 */
export async function erasureCheckKeys(
  db: SqlDriver,
  slot: ErasureHashSlot,
  who: { emails: string[]; people?: { business_id: string; name: string }[] },
): Promise<{ keys: string[]; blocked: boolean }> {
  const texts = [
    ...who.emails.filter((e) => e.includes("@")).map(hashText.email),
    ...(who.people ?? [])
      .filter((p) => p.business_id && normaliseName(p.name))
      .map((p) => hashText.person(p.business_id, p.name)),
  ];
  if (!texts.length) return { keys: [], blocked: false };
  const keys: string[] = [];
  for (const t of texts) {
    const k = await slot.key(t);
    if (!k) {
      const any = await db.all(ANY_KEYED);
      return { keys: [], blocked: any.length > 0 };
    }
    keys.push(k);
  }
  return { keys, blocked: false };
}

/**
 * Which of these contacts match an erasure entry (by email, or by name at their business): their indexes.
 * One read when no erasure has ever run. Fails closed: with erasure entries and no key, all of them.
 */
export async function erasedAmong(
  db: SqlDriver,
  slot: ErasureHashSlot,
  rows: { email: string | null; business_id: string; name: string | null }[],
): Promise<Set<number>> {
  const out = new Set<number>();
  if (!rows.length || !(await db.all(ANY_KEYED)).length) return out;
  for (const [i, r] of rows.entries()) {
    const check = await erasureCheckKeys(db, slot, {
      emails: r.email ? [r.email] : [],
      people: r.name ? [{ business_id: r.business_id, name: r.name }] : [],
    });
    if (check.blocked) out.add(i);
    else if (check.keys.length) {
      const hit = await db.all(
        `SELECT 1 FROM suppressions WHERE address IN (${check.keys.map(() => "?").join(", ")}) LIMIT 1`,
        check.keys,
      );
      if (hit.length) out.add(i);
    }
  }
  return out;
}
