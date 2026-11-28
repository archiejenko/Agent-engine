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

export async function isSuppressed(
  storage: Storage,
  r: { email: string; business_id?: string | null },
  at: string,
): Promise<string | null> {
  return storage.guardrails.suppression.firstListed(suppressionKeys(r), at);
}

/** An opt-out, complaint or hard bounce: suppress the address and its business, permanently. */
export async function suppressRecipient(
  storage: Storage,
  r: {
    email: string;
    business_id?: string | null;
    source: "opt_out" | "complaint" | "bounce";
    market: "UK" | "US";
    reason: string;
  },
): Promise<void> {
  await storage.guardrails.suppression.add({
    key: r.email,
    reason: r.reason,
    scope: "address",
    market: r.market,
    source: r.source,
  });
  if (r.business_id && r.source !== "bounce")
    await storage.guardrails.suppression.add({
      key: `business:${r.business_id}`,
      reason: r.reason,
      scope: "business",
      market: r.market,
      source: r.source,
    });
}
