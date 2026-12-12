import { loadMappingConfig, loadSendRulesConfig } from "@ae/config";
import type { Storage } from "@ae/storage";

/**
 * Decision D10 (Archie, 2026-12-07): "on a business-controlled domain", read from storage only.
 *
 * A domain is business-controlled when it is:
 *   - the business's website domain (its primary domain, or a `domain` external id), or
 *   - the domain of an email or website the business publishes on its OWN listing (Maps; Facebook once
 *     that source exists): the `listing_sources` in send-rules.json.
 * Every one carries its provenance (source, field, fetched_at). A free-mail provider's domain is never
 * business-controlled. Deterministic; no model, no network.
 */
export interface DomainProvenance {
  domain: string;
  source: string;
  field: string;
  fetched_at: string;
}

const lc = (s: string) => s.toLowerCase();
/** A Companies House number is the gb-ch alias; every other id is used as written (as the gate does). */
const canonicalBusinessId = (id: string) => {
  const t = id.trim();
  return /^[A-Z0-9]{8}$/i.test(t) ? `gb-ch:${t.toUpperCase()}` : t;
};
const bare = (d: string | null | undefined) =>
  lc(d ?? "")
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "");
const domainOf = (email: string) => lc(email.split("@").pop() ?? "");

export function freeMailDomains(): string[] {
  return loadMappingConfig().free_mail_domains.map(lc);
}

export async function controlledDomains(
  storage: Storage,
  businessId: string,
  o: { listingSources?: string[]; freeMail?: string[] } = {},
): Promise<DomainProvenance[]> {
  const id = canonicalBusinessId(businessId);
  const listing = new Set(o.listingSources ?? loadSendRulesConfig().listing_sources);
  const free = new Set(o.freeMail ?? freeMailDomains());
  const out: DomainProvenance[] = [];
  const add = (p: DomainProvenance) => {
    const d = bare(p.domain);
    if (!d || !d.includes(".") || free.has(d) || out.some((x) => x.domain === d)) return;
    out.push({ ...p, domain: d });
  };
  const ids = await storage.vault.externalIds.forBusiness(id);
  for (const x of ids.filter((x) => x.scheme === "domain"))
    add({ domain: x.value, source: x.source_id, field: "domain", fetched_at: x.fetched_at });
  const b = await storage.vault.businesses.get(id);
  if (b?.primary_domain)
    add({
      domain: b.primary_domain,
      source: "vault.businesses",
      field: "primary_domain",
      fetched_at: "",
    });
  for (const c of await storage.contacts.forBusiness(id))
    if (c.email && listing.has(c.source_id))
      add({
        domain: domainOf(c.email),
        source: c.source_id,
        field: "email",
        fetched_at: c.fetched_at,
      });
  return out;
}

/** D10: the address exactly as the business publishes it on its own listing, with provenance; else null. */
export async function publishedAddress(
  storage: Storage,
  businessId: string,
  email: string,
  o: { listingSources?: string[] } = {},
): Promise<DomainProvenance | null> {
  const id = canonicalBusinessId(businessId);
  const listing = new Set(o.listingSources ?? loadSendRulesConfig().listing_sources);
  const c = (await storage.contacts.forBusiness(id)).find(
    (x) => x.email && lc(x.email) === lc(email) && listing.has(x.source_id),
  );
  return c?.email
    ? { domain: domainOf(c.email), source: c.source_id, field: "email", fetched_at: c.fetched_at }
    : null;
}

/** The provenance that puts `email` on a business-controlled domain, or null. */
export const controlledFor = (email: string, domains: DomainProvenance[]) =>
  domains.find((d) => d.domain === domainOf(email)) ?? null;
