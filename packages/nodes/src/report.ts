import { loadOffersConfig, loadSendRulesConfig, type SendRulesConfig } from "@ae/config";
import type { NodeResult, OffersConfig } from "@ae/contracts";
import { canonicalBusinessId, checkAllocation } from "@ae/guardrails";
import type { OutboundReportRow } from "@ae/storage";
import { businessDomain, precheckContact } from "./contacts.ts";
import { pageText } from "./icp-research.ts";
import { done, failed, type ToolsEnv } from "./types.ts";

/**
 * report@1 (outbound Phase 5, PLAN-outbound.md §8 and §10). What we found about one business for one
 * offer, built in code (no model) from data we hold and its own home page.
 *
 * It NEVER runs before the address is verified valid and the comply pre-check passes: both are read from
 * storage here, not taken from the caller. A non-ready offer is refused. Offers that use Maps rank
 * (marketing, reputation) need the Local Falcon tool, which isn't registered yet: refused, not guessed.
 * The home page is untrusted data: we only test it for facts (reachable, https, mobile viewport, copyright
 * year); its text never reaches a model or an instruction.
 */

export type Finding = OutboundReportRow["findings"][number];

/** Facts about a home page, from its HTML (pure). */
export function siteFindings(
  url: string,
  page: { status: number; body: string | null },
  now: Date,
  staleYears: number,
): Finding[] {
  const out: Finding[] = [
    { key: "site_reachable", value: page.status === 200 && !!page.body, source: "home_page" },
    { key: "site_https", value: url.startsWith("https://"), source: "home_page" },
  ];
  if (page.status !== 200 || !page.body) return out;
  const html = page.body;
  out.push({
    key: "site_mobile_viewport",
    value: /<meta[^>]+name=["']viewport["']/i.test(html),
    source: "home_page",
  });
  const text = pageText(html);
  const years = [
    ...text.matchAll(/(?:©|&copy;|\(c\)|copyright)\s*(?:\d{4}\s*[-–]\s*)?((?:19|20)\d{2})/gi),
  ]
    .map((m) => Number(m[1]))
    .filter((y) => y <= now.getUTCFullYear());
  if (years.length) {
    const y = Math.max(...years);
    out.push({ key: "site_copyright_year", value: y, source: "home_page", evidence: String(y) });
    out.push({
      key: "site_looks_outdated",
      value: now.getUTCFullYear() - y >= staleYears,
      source: "home_page",
    });
  }
  return out;
}

export interface ReportOutput {
  report_id: string;
  business_id: string;
  offer_id: string;
  findings: Finding[];
}

export async function reportNode(
  input: { business_id: string; opportunity_id: string; offer_id: string; contact_id: string },
  env: ToolsEnv,
  o: { cfg?: SendRulesConfig; offers?: OffersConfig; notice_status?: number | null } = {},
): Promise<NodeResult<ReportOutput>> {
  const cfg = o.cfg ?? loadSendRulesConfig();
  const id = canonicalBusinessId(input.business_id);
  const gate = await checkAllocation(env.storage, {
    business_id: id,
    opportunity_id: input.opportunity_id,
    action: "report",
  });
  if (!gate.allowed) return failed("not_allocated", gate.reason);
  const offer = (o.offers ?? loadOffersConfig()).offers.find((x) => x.offer_id === input.offer_id);
  if (!offer) return failed("bad_input", `no offer ${input.offer_id}`);
  if (!offer.fulfilment_ready)
    return failed("offer_not_ready", `${offer.offer_id} isn't fulfilment-ready`);
  if (offer.uses_rank)
    return failed(
      "not_available",
      `${offer.offer_id} needs Maps rank (Local Falcon), which isn't a registered tool yet`,
    );
  const contact = (await env.storage.contacts.forBusiness(id)).find(
    (c) => c.contact_id === input.contact_id,
  );
  if (!contact) return failed("bad_input", `no contact ${input.contact_id} for ${id}`);
  // Order rule: verify, then comply, then report. Both re-read here.
  if (contact.verify_result !== "valid")
    return failed(
      "not_verified",
      `the address isn't verified valid (${contact.verify_result ?? "not checked"})`,
    );
  const pre = await precheckContact(env.storage, {
    business_id: id,
    contact,
    lane: env.lane,
    now: env.now(),
    cfg,
    notice_status: o.notice_status ?? null,
  });
  if (!pre.allow) return failed("comply_precheck", pre.reasons.join("; "));

  const findings: Finding[] = [];
  const members = await env.storage.cellMembers.forBusiness(id);
  const m = members.sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))[0];
  if (m) {
    findings.push(
      { key: "listing_has_website", value: m.has_website, source: "maps_listing" },
      { key: "listing_rating", value: m.rating, source: "maps_listing" },
      { key: "listing_review_count", value: m.review_count, source: "maps_listing" },
    );
    if (m.claimed !== null)
      findings.push({ key: "listing_claimed", value: m.claimed, source: "maps_listing" });
  }
  for (const v of await env.storage.originSignals.valuesFor(id))
    findings.push({ key: `signal:${v.definition_id}`, value: v.value, source: "verified_facts" });
  const domain = await businessDomain(env.storage, id);
  if (domain && env.web) {
    const url = `https://${domain}/`;
    const page = await env.web.fetch(url);
    findings.push(
      ...siteFindings(
        url,
        {
          status: page.status,
          body: page.body ? page.body.slice(0, cfg.report.page_max_chars) : null,
        },
        env.now(),
        cfg.report.copyright_stale_years,
      ),
    );
  } else
    findings.push({ key: "site_reachable", value: domain ? null : false, source: "home_page" });
  // One report per business × campaign × offer: the id is derived, so a re-run updates the same row.
  const report_id = `rpt_${[
    ...new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(`${id}|${input.opportunity_id}|${offer.offer_id}`),
      ),
    ),
  ]
    .slice(0, 10)
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("")}`;
  await env.storage.outboundReports.put({
    report_id,
    business_id: id,
    opportunity_id: input.opportunity_id,
    offer_id: offer.offer_id,
    contact_id: contact.contact_id,
    findings,
    uses_rank: false,
    cost_gbp: 0,
    run_id: env.run_id,
    synthetic: env.synthetic,
    created_at: env.now().toISOString(),
  });
  return done({ report_id, business_id: id, offer_id: offer.offer_id, findings });
}
