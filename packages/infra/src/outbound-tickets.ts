import { loadOriginsConfig, type OriginsConfig } from "@ae/config";
import type { NewTicket, PlanCampaign } from "@ae/contracts";
import type { DecisionRow, TicketRow } from "@ae/storage";
import { createTicket, requestApproval, type TicketDeps } from "./tickets.ts";

/**
 * Core build Phase 4 (core-build-plan.md §4.4): the tickets the two outbound decisions open. Both are
 * opened INSIDE the decision's effect, linked to that same decision, so `onDecisionClosed` (which runs
 * right after the effect) approves them with Archie's recorded approval. No second card, no second tap.
 * The ICP idea tickets in between are opened by the research job (packages/nodes/src/outbound-tickets.ts).
 */

export const researchSubject = (offerResearchId: string) => `offer_research:${offerResearchId}`;
export const icpSubject = (segmentId: string) => `icp:${segmentId}`;
export const campaignSubject = (opportunityId: string) => `campaign:${opportunityId}`;

/** The research run's cap: at most `max_calls_per_url` calls at the expected cost each (assumed). */
export const researchCapGbp = (cfg: OriginsConfig = loadOriginsConfig()) =>
  Math.round(
    cfg.icp_research.max_calls_per_url * cfg.icp_research.expected_cost_gbp_per_call * 100,
  ) / 100;

/** Archie said "research" on an icp_research card: a task ticket for the run, approved by that answer. */
export async function openResearchTicket(
  d: TicketDeps,
  x: DecisionRow,
  o: { offer_research_id: string; url: string },
): Promise<TicketRow> {
  let t = await d.storage.tickets.bySubject(researchSubject(o.offer_research_id), "task");
  if (!t)
    t = await createTicket(
      d,
      {
        type: "task",
        title: `ICP research: ${o.url}`.slice(0, 200),
        summary: `Read ${o.url} and propose up to ${loadOriginsConfig().icp_research.max_icps} ideal customer profiles, each with its TAM. Every ICP comes back as its own idea ticket for Archie.`,
        created_by: "archie",
        assigned_agent: "researcher",
        subject_ref: researchSubject(o.offer_research_id),
        budget_cap_gbp: researchCapGbp(),
        synthetic: x.synthetic,
      } as NewTicket,
      // Gemini spend on a URL Archie hasn't researched before: needs (and gets) this decision.
      { spends_on_new_campaign: true },
    );
  return requestApproval(d, t.ticket_id, {
    actor: "archie",
    decision: { id: x.id, approve: ["research"], cancel: ["cancel"] },
  });
}

/** The campaign's opportunity id (the same rule outbound-plan.ts allocates under). */
export const campaignOpportunityId = (c: Pick<PlanCampaign, "campaign_id" | "target">) =>
  c.target?.opportunity_id ?? `opp_${c.campaign_id}`;

/**
 * Archie approved the plan card: one campaign ticket per campaign Archie kept (none for those left out). Its
 * cap is the campaign's stage-gate spend cap. An ICP campaign hangs under the ICP idea its businesses came
 * from. Allocation and send tasks for the campaign then land on this ticket (ticketForTask).
 */
export async function openCampaignTickets(
  d: TicketDeps,
  x: DecisionRow,
  campaigns: PlanCampaign[],
): Promise<TicketRow[]> {
  const out: TicketRow[] = [];
  for (const c of campaigns) {
    // A campaign that joins an existing signed opportunity (opportunity #1's signal version) adds
    // businesses to work that already has its ticket; only a new campaign gets a campaign ticket, so one
    // plan's small stage-gate cap never throttles a shared opportunity.
    if (c.target) continue;
    const oppId = campaignOpportunityId(c);
    let t = await d.storage.tickets.bySubject(campaignSubject(oppId), "campaign");
    if (!t || t.status === "cancelled" || t.status === "done" || t.status === "failed")
      t = await createTicket(d, {
        type: "campaign",
        title: `Campaign: ${c.offer_id} to ${c.origin} buyers (${c.market})`.slice(0, 200),
        summary: [
          `${c.business_ids.length} businesses; stage gate after ${c.stage_gate.sends} sends.`,
          `Pass: ${c.stage_gate.pass}. Kill: ${c.stage_gate.kill}.`,
          `Expected (assumed): ${c.expected.replies.low}–${c.expected.replies.high} replies, ${c.expected.sales.low}–${c.expected.sales.high} sales.`,
        ].join("\n"),
        created_by: "archie",
        assigned_agent: "campaign_manager",
        subject_ref: campaignSubject(oppId),
        parent_ticket_id: await icpParent(d, c),
        market: c.market,
        budget_cap_gbp: c.stage_gate.spend_cap_gbp,
        synthetic: x.synthetic,
      } as NewTicket);
    if (t.status === "proposed" || t.status === "awaiting_approval")
      t = await requestApproval(d, t.ticket_id, {
        actor: "archie",
        decision: { id: x.id, approve: ["approve"], cancel: ["reject"] },
      });
    out.push(t);
  }
  return out;
}

/** The ICP idea ticket an ICP campaign's businesses came from (first business with an icp origin). */
async function icpParent(d: TicketDeps, c: PlanCampaign): Promise<string | null> {
  if (c.origin !== "icp") return null;
  for (const id of c.business_ids.slice(0, 20)) {
    const o = (await d.storage.vault.origins.forBusiness(id)).find(
      (r) => r.origin === "icp" && r.source_id.startsWith("icp:"),
    );
    if (!o) continue;
    const t = await d.storage.tickets.bySubject(o.source_id, "idea");
    if (t) return t.ticket_id;
  }
  return null;
}
