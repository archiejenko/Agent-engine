import type { CampaignAllocation, NodeResult, PlanCampaign } from "@ae/contracts";
import { canonicalBusinessId, checkAllocation } from "@ae/guardrails";
import { insertTaskWithTicket } from "@ae/infra";
import type { Storage, StoredTask } from "@ae/storage";
import { getVerifiedFacts } from "@ae/verification";
import { done, failed, type ToolsEnv } from "./types.ts";

/**
 * Decision D10 (Archie, 2026-12-07): a UK company in a campaign that allows letters, with no
 * business-controlled email, gets a letter at its registered office instead of being held.
 *
 * Deterministic, no model: the body is fixed wording that makes no claim about the company beyond its
 * name. `prepare_letter` renders the PDF and an unpublished demo page; nothing is posted. Letters wait in
 * the weekly print batch, which Archie approves, prints and posts himself (the existing sme_letter gate),
 * so a prepared letter is a dry run until then. Behind the allocation gate (action `letter`).
 */

export const LETTER_TOOLS = ["prepare_letter"] as const;
export const LEAD_LETTER_PLAYBOOK = "lead_letter";

type Address = Record<string, string>;

/** The campaign Archie approved that this allocation belongs to (from its plan). */
export async function campaignForAllocation(
  storage: Storage,
  a: CampaignAllocation,
): Promise<PlanCampaign | null> {
  if (!a.plan_id) return null;
  const plan = await storage.plans.get(a.plan_id);
  return (
    (plan?.campaigns as PlanCampaign[] | undefined)?.find((x) =>
      x.business_ids.includes(a.business_id),
    ) ?? null
  );
}

/** The registered office from verified facts (open lane), and whether Companies House flags it. */
export async function registeredOffice(
  env: Pick<ToolsEnv, "storage" | "ctx" | "now">,
  businessId: string,
): Promise<{ entity_id: string | null; address: Address | null; undeliverable: boolean }> {
  const ch = canonicalBusinessId(businessId)
    .match(/^gb-ch:([A-Z0-9]{8})$/i)?.[1]
    ?.toUpperCase();
  if (!ch) return { entity_id: null, address: null, undeliverable: false };
  const facts = await getVerifiedFacts(env.storage, env.ctx, {
    entities: [ch],
    fields: ["registered_office_address", "registered_office_flags"],
    minConfidence: 0,
    asOf: env.now().toISOString(),
    lanes: ["open"],
    caller: "playbook",
  });
  const get = (f: string) => facts.find((x) => x.field === f && x.status !== "stale")?.value;
  const flags = get("registered_office_flags") as { undeliverable?: boolean } | undefined;
  return {
    entity_id: ch,
    address: (get("registered_office_address") as Address | undefined) ?? null,
    undeliverable: flags?.undeliverable === true,
  };
}

/** Fixed wording: who we are, what we made, what it costs them (nothing). No claim about the company. */
export function outboundLetterBody(companyName: string): string {
  const name = companyName.replace(/\s+(LIMITED|LTD\.?|PLC|LLP)$/i, "");
  return `I build fast, modern websites for local businesses, and I've made a free demo homepage for ${name} to show what's possible. There's no cost and nothing to sign. If you like it, I'd be glad to talk it through.`;
}

/** The letter task (one per campaign × business): open lane, because a letter uses open data only. */
export async function letterTask(storage: Storage, a: CampaignAllocation): Promise<StoredTask> {
  return insertTaskWithTicket(storage, {
    task_id: crypto.randomUUID(),
    idempotency_key: `lead_letter:${a.opportunity_id}:${a.business_id}`,
    playbook: LEAD_LETTER_PLAYBOOK,
    playbook_version: 1,
    revenue_path: "sme_outreach",
    source_ref: `allocation:${a.opportunity_id}:${a.business_id}`,
    lane: "open",
    autonomy: "L0",
    status: "running",
    budget_gbp: 0.01,
    revenue_gbp: 0,
    cost_gbp: 0,
    priority: "internal",
    synthetic: a.synthetic,
  });
}

export interface OutboundLetterOutput {
  business_id: string;
  task_id: string;
  demo_slug: string;
  /** Always true here: a prepared letter goes out only when Archie approves and posts the print batch. */
  dry_run: true;
}

export async function outboundLetterNode(
  input: { business_id: string; opportunity_id: string; company_name: string },
  env: ToolsEnv,
): Promise<NodeResult<OutboundLetterOutput>> {
  const id = canonicalBusinessId(input.business_id);
  const gate = await checkAllocation(env.storage, {
    business_id: id,
    opportunity_id: input.opportunity_id,
    action: "letter",
  });
  if (!gate.allowed || !gate.allocation) return failed("not_allocated", gate.reason);
  const ro = await registeredOffice(env, id);
  if (!ro.entity_id || !ro.address)
    return failed("bad_input", "no verified registered office address to write to");
  if (ro.undeliverable)
    return failed("bad_input", "Companies House marks the registered office as undeliverable");
  // Addressed to the company as Companies House registers it, not as its Maps listing names it.
  const companyName = (await env.storage.entities.get(ro.entity_id))?.name ?? input.company_name;
  const task = await letterTask(env.storage, gate.allocation);
  let r: { result: unknown };
  try {
    r = await env.tools.call(
      "prepare_letter",
      {
        entity_id: ro.entity_id,
        company_name: companyName,
        address: ro.address,
        town: ro.address.locality ?? null,
        since_year: null,
        body: outboundLetterBody(companyName),
      },
      {
        task,
        role: "writer",
        step_tools: [...LETTER_TOOLS],
        meter: {
          run_id: env.run_id,
          node_id: "outbound_letter",
          step_id: "outbound_letter",
          opportunity_id: input.opportunity_id,
        },
        allocation: { business_id: id, opportunity_id: input.opportunity_id },
      },
    );
  } catch (e) {
    // Suppressed ("no more letters"), in cooldown, or refused by the registry: never prepared.
    return failed("blocked", (e as Error).message);
  }
  const out = r.result as { demo_slug?: string } | null;
  if (!out?.demo_slug) return failed("bad_input", "the letter wasn't prepared");
  return done({ business_id: id, task_id: task.task_id, demo_slug: out.demo_slug, dry_run: true });
}
