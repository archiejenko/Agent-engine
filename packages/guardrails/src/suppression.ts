import type { Storage } from "@ae/storage";

/**
 * The one global suppression list (guardrail 5), checked before every send at every scope: the address,
 * its whole domain, the Companies House entity (letters' existing key) and the canonical business.
 * The list only grows: this module adds and checks, and nothing anywhere removes (rule 14).
 */
export function suppressionKeys(r: { email: string; business_id?: string | null }): string[] {
  const e = r.email.trim().toLowerCase();
  const domain = e.split("@")[1] ?? "";
  const keys = [e, domain, `@${domain}`];
  if (r.business_id) {
    keys.push(`business:${r.business_id.toLowerCase()}`);
    const ch = r.business_id.match(/^gb-ch:([A-Z0-9]{8})$/i)?.[1];
    if (ch) keys.push(`entity:${ch.toLowerCase()}`, `entity:${ch.toUpperCase()}`);
  }
  return [...new Set(keys.filter((k) => k !== "" && k !== "@"))];
}

/**
 * The first suppression entry that covers this recipient, or null. Erased people are matched by their
 * keyed hash (email, or name at the business when `name` is given); with erasure entries on the list and
 * no key to check them, the answer is "erasure:key_missing" and the send is refused (fail closed).
 */
export async function isSuppressed(
  storage: Storage,
  r: { email: string; business_id?: string | null; name?: string | null },
  at: string,
): Promise<string | null> {
  const people = r.business_id && r.name ? [{ business_id: r.business_id, name: r.name }] : [];
  return storage.guardrails.suppression.firstListed(suppressionKeys(r), at, people);
}

// Writes go through ONE function, `makeSuppressor` in @ae/nodes (Archie, 2026-12-02): it writes this
// list and pulls any lead still queued at the email provider. An architecture test refuses any other.
