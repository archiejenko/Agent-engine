import {
  loadOffersConfig,
  loadOriginsConfig,
  loadPlanConfig,
  type OriginsConfig,
  type PlanConfig,
} from "@ae/config";
import type { NewTicket, OffersConfig } from "@ae/contracts";
import {
  createTicket,
  icpSubject,
  requestApproval,
  researchSubject,
  type TicketDeps,
  TicketError,
  transitionTicket,
} from "@ae/infra";
import type { TicketRow } from "@ae/storage";
import { listBuildCapGbp } from "./list-build.ts";
import type { IcpTam } from "./origins.ts";
import { costPerLead, pPaid } from "./plan-generate.ts";

/**
 * Core build Phase 4 (core-build-plan.md §4.4): outbound work as tickets Archie recognises.
 *
 *   Archie says "research" on a URL  →  task ticket "ICP research: <url>"   (opened in infra decisions.ts)
 *   research proposes ICPs           →  one idea ticket per ICP, each waiting for Archie
 *   Archie approves an ICP idea      →  its 25-business list is built (and only then)
 *   Archie approves the plan card    →  one campaign ticket per approved campaign (infra decisions.ts)
 *
 * Nothing here decides anything: every approval is Archie's, through the one decisions queue (rule 18).
 * All the money figures are computed here from config, and every one is labelled "assumed" (rule 23).
 */

const r2 = (x: number) => Math.round(x * 100) / 100;

/** An ICP idea's two costs, and the working behind them (shown on the ticket). */
export interface IdeaCosts {
  offer_id: string;
  cost_to_serve_gbp: number;
  cost_to_acquire_gbp: number;
  /** Plain-English working, so Archie can check the sum by hand. */
  working: string;
}

/**
 * Cost to serve = the offer's cost to serve (offers.json).
 * Cost to acquire = cost per lead ÷ P(paid): what it costs to reach enough leads for one sale, with the
 * plan's assumed per-lead costs and the allocator's prior chance a lead pays. Both are ASSUMED until the
 * ledger has real numbers.
 */
export function ideaCosts(
  o: { origins?: OriginsConfig; offers?: OffersConfig; plan?: PlanConfig; p?: number } = {},
): IdeaCosts {
  const origins = o.origins ?? loadOriginsConfig();
  const offers = o.offers ?? loadOffersConfig();
  const offerId = origins.icp_research.idea_offer_id;
  const offer = offers.offers.find((x) => x.offer_id === offerId);
  if (!offer) throw new Error(`origins.json idea_offer_id "${offerId}" isn't in offers.json`);
  const cpl = costPerLead(offer, o.plan ?? loadPlanConfig());
  const p = o.p ?? pPaid();
  const acquire = r2(cpl / p);
  return {
    offer_id: offer.offer_id,
    cost_to_serve_gbp: offer.cost_to_serve_gbp,
    cost_to_acquire_gbp: acquire,
    working:
      `Cost to serve: £${offer.cost_to_serve_gbp.toFixed(2)} (${offer.name}, offers.json, assumed). ` +
      `Cost to acquire: £${cpl} per lead ÷ ${p.toFixed(4)} chance a lead pays = £${acquire.toFixed(2)} per customer (plan.json and allocator.json, assumed).`,
  };
}

/** The ICP's TAM in one line: registry count, and for local buyers the Maps count and the gap. */
export function tamLine(t: IcpTam): string {
  const reg = `${t.registry_count.toLocaleString("en-GB")} on the ${t.registry_source === "companies_house" ? "Companies House" : "Census CBP"} register`;
  if (t.treg_count === null) return `TAM: ${reg}.`;
  return `TAM: ${reg}; ${t.treg_count.toLocaleString("en-GB")} found on Maps (gap ${t.gap ?? 0}). Neither number is picked.`;
}

export interface ProposedIcp {
  segment_id: string;
  name: string;
  market: "UK" | "US";
  tam: IcpTam;
}

/**
 * After ICP research: one idea ticket per proposed ICP, each linked to a generic decision Archie answers
 * (approve / send back / cancel). Its budget cap is the list build's expected cost. Safe to call twice:
 * an ICP that already has an open ticket keeps it. The research ticket, if there is one, moves to done.
 */
export async function openIcpIdeaTickets(
  d: TicketDeps,
  x: { offer_research_id: string; icps: ProposedIcp[]; synthetic: boolean },
  o: { origins?: OriginsConfig; costs?: IdeaCosts } = {},
): Promise<TicketRow[]> {
  const origins = o.origins ?? loadOriginsConfig();
  const costs = o.costs ?? ideaCosts({ origins });
  const research = await d.storage.tickets.bySubject(researchSubject(x.offer_research_id), "task");
  const out: TicketRow[] = [];
  for (const icp of x.icps) {
    let t = await d.storage.tickets.bySubject(icpSubject(icp.segment_id), "idea");
    if (!t)
      t = await createTicket(d, {
        type: "idea",
        title: `ICP: ${icp.name}`.slice(0, 200),
        summary: [
          `Proposed by ICP research ${x.offer_research_id} (a hypothesis, not tested).`,
          tamLine(icp.tam),
          costs.working,
          `Approving builds a list of up to ${origins.list_build.max_candidates} businesses (about £${origins.list_build.expected_cost_gbp} of model calls, at most £${listBuildCapGbp(origins).toFixed(2)}). Nothing is sent: campaigns come later, on the plan card.`,
        ].join("\n"),
        created_by: "researcher",
        assigned_agent: "list_builder",
        subject_ref: icpSubject(icp.segment_id),
        parent_ticket_id: research?.ticket_id ?? null,
        market: icp.market,
        budget_cap_gbp: listBuildCapGbp(origins),
        cost_to_serve_gbp: costs.cost_to_serve_gbp,
        cost_to_serve_basis: "assumed",
        cost_to_acquire_gbp: costs.cost_to_acquire_gbp,
        cost_to_acquire_basis: "assumed",
        synthetic: x.synthetic,
      } as NewTicket);
    if (t.status === "proposed")
      t = await requestApproval(d, t.ticket_id, {
        actor: "researcher",
        money_at_stake_gbp: listBuildCapGbp(origins),
      });
    out.push(t);
  }
  if (research && (research.status === "approved" || research.status === "in_progress")) {
    if (research.status === "approved")
      await transitionTicket(d, research.ticket_id, "in_progress", {
        actor: "researcher",
        event_id: `${research.ticket_id}:run:${x.offer_research_id}`,
      });
    await transitionTicket(d, research.ticket_id, "done", {
      actor: "researcher",
      reason: `${x.icps.length} ICP idea(s) proposed`,
      event_id: `${research.ticket_id}:done:${x.offer_research_id}`,
    });
  }
  return out;
}

/** Research failed: its ticket (if any) records why. */
export async function failResearchTicket(
  d: TicketDeps,
  offerResearchId: string,
  reason: string,
): Promise<void> {
  const t = await d.storage.tickets.bySubject(researchSubject(offerResearchId), "task");
  if (!t || (t.status !== "approved" && t.status !== "in_progress")) return;
  if (t.status === "approved")
    await transitionTicket(d, t.ticket_id, "in_progress", { actor: "researcher" });
  await transitionTicket(d, t.ticket_id, "failed", { actor: "researcher", reason });
}

/** The research ticket, when Archie's research decision opened one (metering names it). */
export async function researchTicket(
  d: TicketDeps,
  offerResearchId: string,
): Promise<TicketRow | null> {
  const t = await d.storage.tickets.bySubject(researchSubject(offerResearchId), "task");
  return t && (t.status === "approved" || t.status === "in_progress") ? t : null;
}

/**
 * ICP idea tickets Archie has approved whose list isn't built yet (status "approved"). Each is moved to
 * in_progress BEFORE its list is built, so a second tick can't build it twice (rule 17): a crash mid-build
 * leaves it in_progress, for the watcher to flag rather than a silent second spend.
 */
export async function claimApprovedIcps(
  d: TicketDeps,
  o: { includeSynthetic?: boolean; limit?: number } = {},
): Promise<{ ticket: TicketRow; segment_id: string }[]> {
  const out: { ticket: TicketRow; segment_id: string }[] = [];
  const approved = await d.storage.tickets.list({
    type: "idea",
    status: ["approved"],
    subjectPrefix: "icp:",
    includeSynthetic: o.includeSynthetic ?? true,
    limit: o.limit ?? 10,
  });
  for (const t of approved) {
    try {
      const moved = await transitionTicket(d, t.ticket_id, "in_progress", {
        actor: "list_builder",
        reason: "building the list",
        event_id: `${t.ticket_id}:list_build`,
      });
      out.push({ ticket: moved, segment_id: (t.subject_ref as string).slice("icp:".length) });
    } catch (e) {
      // Another tick claimed it first: skip it.
      if (!(e instanceof TicketError && e.code === "changed_meanwhile")) throw e;
    }
  }
  return out;
}

/** After the list build: done (with the count) or failed (with the reason). */
export async function finishIcpTicket(
  d: TicketDeps,
  ticketId: string,
  r: { ok: true; listed: number } | { ok: false; reason: string },
): Promise<TicketRow> {
  return r.ok
    ? transitionTicket(d, ticketId, "done", {
        actor: "list_builder",
        reason: `list built: ${r.listed} business(es)`,
      })
    : transitionTicket(d, ticketId, "failed", { actor: "list_builder", reason: r.reason });
}
