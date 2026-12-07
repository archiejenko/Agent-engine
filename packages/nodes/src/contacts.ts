import { loadSendRulesConfig, loadSourcesConfig, type SendRulesConfig } from "@ae/config";
import type { Contact, Market, NodeResult } from "@ae/contracts";
import {
  canonicalBusinessId,
  checkAllocation,
  complyPrecheck,
  isFreeMail,
  isSuppressed,
  type PrecheckInput,
  routeRecipient,
} from "@ae/guardrails";
import { controlledDomains, type DomainProvenance, publishedAddress } from "@ae/infra";
import type { Storage } from "@ae/storage";
import { getVerifiedFacts } from "@ae/verification";
import { done, failed, lanesFor, type ToolsEnv } from "./types.ts";

/**
 * Outbound Phase 5 (PLAN-outbound.md §6, §8): who we'd write to, and whether that address is real.
 * Deterministic (no model); each paid call goes through the tool registry, which checks the business's
 * campaign allocation itself (the hard gate), carries `max_cost_gbp`, and is effect-recorded.
 *
 * - contacts_find@1: Companies House directors (verified facts) → treg's people finder on the business's
 *   own domain (strict domain match) → the business email we already hold from its listing. A named
 *   address is only looked for at a matched corporate body with its own, non-personal domain.
 * - verify_email@1: NeverBounce. Only `valid` is ever sendable; catch-all and unknown are held and counted.
 */

/** A REST tool's parsed answer sits in `body` (the registry adds status and headers around it). */
const bodyOf = <T>(x: unknown): T | null =>
  ((x as { body?: T } | null)?.body ?? (x as T | null)) || null;

export const CONTACT_TOOLS = ["people_email_find"] as const;
export const VERIFY_TOOLS = ["verify_email"] as const;

const domainOf = (email: string) => email.split("@").pop()?.toLowerCase() ?? "";
const bareDomain = (d: string | null | undefined) =>
  (d ?? "")
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "");

/** "SMITH, Jane Anne" → "Jane Anne Smith" (Companies House names are surname first). */
export function chNameToFull(name: string): string {
  const [surname, rest] = name.split(",").map((x) => x.trim());
  const title = (s: string) =>
    s
      .toLowerCase()
      .split(/([\s-])/)
      .map((w) => (w.length > 1 ? (w[0] as string).toUpperCase() + w.slice(1) : w))
      .join("");
  return rest ? `${title(rest)} ${title(surname ?? "")}`.trim() : title(surname ?? "");
}

/** The business's own website domain: its primary domain, else a domain external id. */
export async function businessDomain(storage: Storage, businessId: string): Promise<string | null> {
  const b = await storage.vault.businesses.get(businessId);
  const own = bareDomain(b?.primary_domain);
  if (own) return own;
  const ids = await storage.vault.externalIds.forBusiness(businessId);
  const d = ids.find((x) => x.scheme === "domain");
  return d ? bareDomain(d.value) : null;
}

export interface ContactsFindOutput {
  business_id: string;
  route: "email" | "sme_letter" | "held";
  route_reason: string;
  directors: number;
  calls: number;
  dry_run_calls: number;
  named_found: number;
  chosen: { contact_id: string; kind: Contact["kind"]; email: string } | null;
}

/**
 * The address we'd write to, best first: a named work address on a business-controlled domain, then a role
 * address on one, then (US only, decision D10) the free-mail address the business publishes on its own
 * listing, then any other role address (which routing and comply will then refuse, with the reason).
 */
export function chooseContact(
  contacts: Contact[],
  domains: string | string[] | null,
  o: { market?: Market; listingSources?: string[] } = {},
): Contact | null {
  const own = new Set((Array.isArray(domains) ? domains : domains ? [domains] : []).map(lc));
  const listing = new Set(o.listingSources ?? loadSendRulesConfig().listing_sources);
  const published = (c: Contact) => o.market === "US" && listing.has(c.source_id);
  const usable = contacts.filter(
    (c) =>
      c.email &&
      (!isFreeMail(c.email) || published(c)) &&
      c.verify_result !== "invalid" &&
      c.verify_result !== "disposable",
  );
  const onDomain = (c: Contact) => own.has(domainOf(c.email as string));
  return (
    usable.find((c) => c.kind === "named_person" && onDomain(c)) ??
    usable.find((c) => c.kind === "role_address" && onDomain(c)) ??
    usable.find((c) => published(c) && isFreeMail(c.email as string)) ??
    usable.find((c) => c.kind === "role_address" && !isFreeMail(c.email as string)) ??
    null
  );
}

const lc = (s: string) => s.toLowerCase();

export async function contactsFindNode(
  input: { business_id: string; opportunity_id: string },
  env: ToolsEnv,
  o: { cfg?: SendRulesConfig; letters_allowed?: boolean; has_postal_address?: boolean } = {},
): Promise<NodeResult<ContactsFindOutput>> {
  const cfg = (o.cfg ?? loadSendRulesConfig()).contacts_find;
  const id = canonicalBusinessId(input.business_id);
  const gate = await checkAllocation(env.storage, {
    business_id: id,
    opportunity_id: input.opportunity_id,
    action: "contacts_find",
  });
  if (!gate.allowed) return failed("not_allocated", gate.reason);
  const business = await env.storage.vault.businesses.get(id);
  if (!business) return failed("bad_input", `no business ${id}`);
  const domain = await businessDomain(env.storage, id);
  const held = await env.storage.contacts.forBusiness(id);
  const ch = id.match(/^gb-ch:([A-Z0-9]{8})$/i)?.[1]?.toUpperCase() ?? null;
  const corporate = (business.company_type ?? "").toLowerCase();
  // D10: the address routing looks at is the one we'd choose, judged against the business-controlled
  // domains (website or own listing) and, in the US, the address the business itself publishes.
  const domains = await controlledDomains(env.storage, id);
  const own = domains.map((d) => d.domain);
  const candidate = chooseContact(held, own, { market: business.market });
  // Nothing held yet: judge by an address on the website domain, as before D10 (the finder may find one).
  const routeEmail = candidate?.email ?? (domain ? `info@${domain}` : null);
  const route = routeRecipient({
    market: business.market,
    ch_matched: !!ch,
    company_type: business.company_type,
    recipient_type: ch ? "corporate" : "unknown",
    email: routeEmail,
    email_controlled:
      !!routeEmail && (own.includes(domainOf(routeEmail)) || domainOf(routeEmail) === domain),
    email_published: !!routeEmail && (await publishedAddress(env.storage, id, routeEmail)) !== null,
    letters_allowed: o.letters_allowed ?? false,
    has_postal_address: o.has_postal_address ?? false,
  });
  let directors: string[] = [];
  let calls = 0;
  let dryRunCalls = 0;
  let cost = 0;
  const found: Contact[] = [];
  // A named address only at a matched corporate body, on its own non-personal domain (uk@2).
  const namedAllowed =
    business.market === "UK" && route.route === "email" && !!ch && !!domain && !!corporate;
  if (namedAllowed && cfg.max_directors > 0) {
    const facts = await getVerifiedFacts(env.storage, env.ctx, {
      entities: [ch as string],
      fields: ["officers_active"],
      minConfidence: 0.5,
      asOf: env.now().toISOString(),
      lanes: lanesFor(env.lane),
      caller: "playbook",
    });
    const officers = (facts.find((f) => f.field === "officers_active")?.value ?? []) as {
      name?: string;
      officer_role?: string;
    }[];
    directors = officers
      .filter((x) => x.name && cfg.director_roles.includes((x.officer_role ?? "").toLowerCase()))
      .map((x) => chNameToFull(x.name as string))
      .slice(0, cfg.max_directors);
    const price = env.tools.get("people_email_find")?.cost_gbp_per_call ?? 0;
    for (const full_name of directors) {
      // Already found earlier: never paid for twice.
      if (held.some((c) => c.kind === "named_person" && c.name === full_name)) continue;
      const r = await env.tools.call(
        "people_email_find",
        { domain, full_name },
        {
          task: env.task,
          role: "researcher",
          step_tools: [...CONTACT_TOOLS],
          meter: {
            run_id: env.run_id,
            node_id: "contacts_find",
            step_id: "contacts_find",
            opportunity_id: input.opportunity_id,
          },
          allocation: { business_id: id, opportunity_id: input.opportunity_id },
        },
      );
      calls++;
      if (r.dry_run) {
        dryRunCalls++;
        continue;
      }
      const hit = bodyOf<{
        email: string | null;
        provider: string | null;
        domain_match: boolean | null;
        confidence?: number | null;
        verified?: boolean | null;
      }>(r.result);
      cost += price;
      if (!hit?.email || hit.domain_match === false || domainOf(hit.email) !== domain) continue;
      if (isFreeMail(hit.email)) continue;
      found.push({
        contact_id: `ct_${crypto.randomUUID()}`,
        business_id: id,
        kind: "named_person",
        email: hit.email,
        email_verified: "unknown",
        verifier_source_id: null,
        name: full_name,
        title: "Director",
        recipient_type: "corporate",
        source_id: "treg_people",
        lane: "paid_own_use",
        // D12: the finder's own 0..1 confidence (0 when it gave none: unknown means no), and whether it
        // checked the mailbox. Kept so the send rules can refuse pattern-guessed results.
        confidence: hit.confidence ?? 0,
        provider_verified: hit.verified ?? null,
        market: business.market,
        region: business.region,
        fetched_at: env.now().toISOString(),
        synthetic: env.synthetic,
        provider: hit.provider,
        tool_id: "people_email_find",
        verified_at: null,
        verify_result: null,
      });
      break; // one named address per business is enough
    }
    if (found.length) await env.storage.contacts.putMany(found);
  }
  const all = [...held, ...found];
  const chosen =
    route.route === "email" ? chooseContact(all, own, { market: business.market }) : null;
  return done(
    {
      business_id: id,
      route: route.route,
      route_reason: route.reason,
      directors: directors.length,
      calls,
      dry_run_calls: dryRunCalls,
      named_found: found.length,
      chosen: chosen
        ? { contact_id: chosen.contact_id, kind: chosen.kind, email: chosen.email as string }
        : null,
    },
    cost,
  );
}

export interface VerifyEmailOutput {
  contact_id: string;
  result: "valid" | "invalid" | "disposable" | "catchall" | "unknown" | null;
  /** Only `valid` is ever sendable (catch-all and unknown are held and counted). */
  sendable: boolean;
  reused: boolean;
  dry_run: boolean;
}

export async function verifyEmailNode(
  input: { business_id: string; opportunity_id: string; contact_id: string },
  env: ToolsEnv,
  o: { cfg?: SendRulesConfig } = {},
): Promise<NodeResult<VerifyEmailOutput>> {
  const cfg = (o.cfg ?? loadSendRulesConfig()).verify_email;
  const id = canonicalBusinessId(input.business_id);
  const gate = await checkAllocation(env.storage, {
    business_id: id,
    opportunity_id: input.opportunity_id,
    action: "verify_email",
  });
  if (!gate.allowed) return failed("not_allocated", gate.reason);
  const c = (await env.storage.contacts.forBusiness(id)).find(
    (x) => x.contact_id === input.contact_id,
  );
  if (!c?.email) return failed("bad_input", `no address ${input.contact_id} for ${id}`);
  const now = env.now();
  if (
    c.verify_result &&
    c.verified_at &&
    now.getTime() - Date.parse(c.verified_at) < cfg.reuse_days * 86_400_000
  )
    return done({
      contact_id: c.contact_id,
      result: c.verify_result,
      sendable: c.verify_result === "valid",
      reused: true,
      dry_run: false,
    });
  const r = await env.tools.call(
    "verify_email",
    { email: c.email },
    {
      task: env.task,
      role: "researcher",
      step_tools: [...VERIFY_TOOLS],
      meter: {
        run_id: env.run_id,
        node_id: "verify_email",
        step_id: "verify_email",
        opportunity_id: input.opportunity_id,
      },
      allocation: { business_id: id, opportunity_id: input.opportunity_id },
    },
  );
  // A simulated check proves nothing: not sendable, and nothing recorded on the contact.
  if (r.dry_run)
    return done({
      contact_id: c.contact_id,
      result: null,
      sendable: false,
      reused: false,
      dry_run: true,
    });
  const result = bodyOf<{ result: VerifyEmailOutput["result"] }>(r.result)?.result ?? null;
  if (!result) return failed("bad_input", "the verifier gave no result");
  await env.storage.contacts.setVerification(c.contact_id, {
    result: result as NonNullable<VerifyEmailOutput["result"]>,
    at: now.toISOString(),
    source_id: "neverbounce",
  });
  const price = env.tools.get("verify_email")?.cost_gbp_per_call ?? 0;
  return done(
    {
      contact_id: c.contact_id,
      result,
      sendable: result === "valid",
      reused: false,
      dry_run: false,
    },
    price,
  );
}

/**
 * The comply pre-check for one contact (outbound Phase 5): the recipient-level rules of the newest pack,
 * read from storage (suppression, cooldown, verification, provenance), never from the caller.
 */
export async function precheckContact(
  storage: Storage,
  o: {
    business_id: string;
    contact: Contact;
    lane: ToolsEnv["lane"];
    now: Date;
    cfg?: SendRulesConfig;
    /** D11: the Article 14 notice page's live status (absent = not checked: named people stay off). */
    notice_status?: number | null;
  },
): Promise<{
  allow: boolean;
  blocked_by: string[];
  reasons: string[];
  pack: string;
  basis: "corporate_b2b" | "business_published_address" | null;
  /** D10: what puts the address on a business-controlled domain, or the listing that publishes it. */
  provenance: DomainProvenance | null;
}> {
  const id = canonicalBusinessId(o.business_id);
  const b = await storage.vault.businesses.get(id);
  const c = o.contact;
  if (!b || !c.email)
    return {
      allow: false,
      blocked_by: ["no_address"],
      reasons: ["no business or address"],
      pack: "",
      basis: null,
      provenance: null,
    };
  const lia = (o.cfg ?? loadSendRulesConfig()).lia_ref;
  const registered = loadSourcesConfig().sources.some((s) => s.source_id === c.source_id);
  const ch = /^gb-ch:/i.test(id);
  const domains = await controlledDomains(storage, id, {
    ...(o.cfg ? { listingSources: o.cfg.listing_sources } : {}),
  });
  const published = await publishedAddress(storage, id, c.email, {
    ...(o.cfg ? { listingSources: o.cfg.listing_sources } : {}),
  });
  const input: PrecheckInput = {
    market: b.market,
    channel_id: "cold_email",
    lane: o.lane,
    recipient: {
      email: c.email,
      recipient_type: ch ? "corporate" : c.recipient_type,
      company_type: b.company_type,
      ch_matched: ch,
      kind: c.kind,
      email_verified: c.verify_result ?? null,
      business_domain: await businessDomain(storage, id),
      controlled_domains: domains,
      published_by_business: published !== null,
    },
    named:
      c.kind === "named_person"
        ? {
            source_id: c.source_id,
            tool_id: c.tool_id ?? "",
            fetched_at: c.fetched_at,
            lia_ref: lia ?? "",
            notice_status: o.notice_status ?? null,
            // D12 (US): the finder, its confidence and whether it checked the mailbox.
            provider: c.provider ?? null,
            confidence: c.confidence,
            provider_verified: c.provider_verified ?? null,
          }
        : null,
    contact_source: { source_id: c.source_id, registered, harvested: false },
    suppressed:
      (await isSuppressed(storage, { email: c.email, business_id: id }, o.now.toISOString())) !==
      null,
    last_contact_at: await storage.touchHistory.lastSentAt(id),
    now: o.now.toISOString(),
  };
  const r = complyPrecheck(input);
  return {
    allow: r.allow,
    blocked_by: r.blocked_by,
    reasons: r.results.filter((x) => !x.ok).map((x) => `${x.rule_id}: ${x.reason}`),
    pack: r.pack,
    basis: r.basis,
    provenance: domains.find((d) => d.domain === domainOf(c.email as string)) ?? published,
  };
}
