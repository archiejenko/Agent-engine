import { loadMappingConfig } from "@ae/config";
import type { Market } from "@ae/contracts";
import { packFor } from "./comply.ts";

/**
 * Where a business's approach goes (outbound Phase 5, PLAN-outbound.md §6 "Routing"). Not a comply rule:
 * comply blocks; routing decides the channel before anything is written or paid for.
 *
 * UK: an email only to a Companies House-matched corporate body (Ltd, PLC, LLP, Scottish partnership) at
 * an address on a business-controlled domain (decision D10: its website, or the domain of an email or
 * website it publishes on its own listing), never free-mail. Sole traders, ordinary partnerships,
 * unmatched businesses and businesses with no business-controlled email go to `sme_letter` when the
 * campaign allows letters, else `held` (never emailed).
 * US (CAN-SPAM): an email to an address on a business-controlled domain, or (D10) the free-mail address the
 * business itself publishes on its own listing; any other address is held (never guessed, never a people
 * finder's free-mail hit).
 */
export type Route = "email" | "sme_letter" | "held";

export interface RouteInput {
  market: Market;
  ch_matched: boolean;
  company_type: string | null;
  recipient_type: "corporate" | "sole_trader" | "partnership" | "unknown";
  /** The address we'd write to, or null when there isn't one. */
  email: string | null;
  /** D10: that address is on a business-controlled domain (with recorded provenance). */
  email_controlled: boolean;
  /** D10: that address is exactly the one the business publishes on its own listing. */
  email_published: boolean;
  letters_allowed: boolean;
  /** A postal address we may write to (letters need one). */
  has_postal_address: boolean;
}

/** The corporate company types, read from the UK pack's own rule so routing and comply never disagree. */
export function corporateTypes(): string[] {
  const rule = packFor("UK").rules.find((r) => r.check_fn === "uk_corporate_evidence");
  const t = (rule?.params as { company_types?: string[] } | undefined)?.company_types;
  if (!t?.length) throw new Error("the UK pack has no corporate company types");
  return t.map((x) => x.toLowerCase());
}

export const isFreeMail = (email: string, domains = loadMappingConfig().free_mail_domains) =>
  domains.map((d) => d.toLowerCase()).includes(email.split("@").pop()?.toLowerCase() ?? "");

export function routeRecipient(i: RouteInput): { route: Route; reason: string } {
  const letter = (why: string) =>
    i.letters_allowed && i.has_postal_address
      ? { route: "sme_letter" as const, reason: `${why}: a letter instead` }
      : { route: "held" as const, reason: `${why}: held (no letter route)` };
  const free = i.email ? isFreeMail(i.email) : false;
  if (i.market === "US") {
    if (!i.email) return { route: "held", reason: "no email address" };
    if (free)
      return i.email_published
        ? { route: "email", reason: "CAN-SPAM email to the address the business publishes" }
        : { route: "held", reason: "a personal mail address the business doesn't publish" };
    return i.email_controlled
      ? { route: "email", reason: "CAN-SPAM email" }
      : { route: "held", reason: "not on a business-controlled domain" };
  }
  if (!i.ch_matched) return letter("not matched to Companies House");
  if (
    i.recipient_type !== "corporate" ||
    !corporateTypes().includes((i.company_type ?? "").toLowerCase())
  )
    return letter(`not a corporate body (${i.company_type ?? i.recipient_type})`);
  if (!i.email) return letter("no email address");
  if (free) return letter("only a personal mail address");
  if (!i.email_controlled) return letter("no business-controlled email");
  return { route: "email", reason: "a matched corporate body at a business address" };
}
