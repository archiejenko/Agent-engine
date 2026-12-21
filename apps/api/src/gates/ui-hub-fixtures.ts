import { loadAgentsConfig, loadInfraConfig } from "@ae/config";
import { allocateForTest } from "@ae/infra";
import type { Storage } from "@ae/storage";

/**
 * UI Phase 1 (PLAN-ui.md): a small outbound world for the Hub's tests and screenshots. TEST AND
 * SCREENSHOT DATA ONLY (gates folder): leads held by each go-live setting, a few sends and replies
 * (one positive reply in the holdout, which must never be counted), today's spend per agent (one at
 * its cap) and one agent acting now. Nothing here sends, spends or calls anything.
 */

export const business = (id: string, market: "UK" | "US") => ({
  business_id: id,
  // Plainly test data: "Test business 008".
  name: `Test business ${id.slice(-3)}`,
  name_normalised: `TEST BUSINESS ${id.slice(-3)}`,
  market,
  region: (market === "UK" ? "ENG" : "FL") as "ENG" | "FL",
  status: "active",
  company_type: "ltd",
  industry_code: null,
  size_band: null,
  primary_domain: null,
  merged_into: null,
  source_run_id: null,
});

export async function holdLeads(
  storage: Storage,
  ids: string[],
  reason: string,
  o: { synthetic?: boolean; at: string; origin?: "icp" | "signal" | "local" },
) {
  const a = await allocateForTest(storage, loadInfraConfig(), ids, {
    state: "queued",
    synthetic: o.synthetic ?? false,
    ...(o.origin ? { origin: o.origin } : {}),
    ...(ids[0]?.startsWith("us-") ? { market: "US" as const } : {}),
  });
  for (const id of ids)
    await storage.campaignAllocations.setState(a.opportunity_id, id, "held", {
      reason,
      actor: "job:enrich_queue",
      at: o.at,
    });
  return a;
}

export async function sendAndReply(
  storage: Storage,
  opp: { opportunity_id: string; version: number },
  id: string,
  o: {
    at: string;
    reply?: "positive" | "question" | null;
    holdout?: boolean;
    dry_run?: boolean;
    synthetic?: boolean;
    origin?: "icp" | "signal" | "local";
  },
) {
  const touch = `tch_${id.replace(/\W/g, "")}_${o.holdout ? "h" : "n"}${o.dry_run ? "d" : ""}`;
  await storage.touches.add({
    touch_id: touch,
    opportunity_id: opp.opportunity_id,
    version: opp.version,
    node_run_id: null,
    business_id: id,
    contact_id: `ct_${touch}`,
    channel_id: "cold_email",
    inbox_id: null,
    market: "UK",
    region: "ENG",
    arm_id: null,
    price_arm: null,
    holdout: o.holdout ?? false,
    basis: "corporate_b2b",
    compliance_pack: "uk@2",
    status: "queued",
    effect_key: null,
    dry_run: o.dry_run ?? false,
    synthetic: o.synthetic ?? false,
    origin: o.origin ?? "icp",
  } as never);
  await storage.touches.setStatus(touch, "sent", { sent_at: o.at });
  if (o.reply)
    await storage.replies.add({
      reply_id: `rp_${touch}`,
      touch_id: touch,
      mail_message_id: null,
      class: o.reply,
      class_method: "rule",
      routed_to: null,
      synthetic: o.synthetic ?? false,
      received_at: o.at,
    } as never);
}

export async function spend(
  storage: Storage,
  id: string,
  agent: string,
  amount: number,
  at: string,
  o: { dry_run?: boolean } = {},
) {
  await storage.costEvents.add({
    event_id: id,
    at,
    run_id: null,
    graph_id: null,
    graph_version: null,
    node_id: null,
    task_id: null,
    opportunity_id: null,
    revenue_path: null,
    shape_fingerprint: null,
    mode: "live",
    category: "tool",
    unit: "call",
    quantity: 1,
    unit_price_gbp: amount,
    amount_gbp: amount,
    price_table_version: "fixture",
    synthetic: false,
    dry_run: o.dry_run ?? false,
    business_id: null,
    agent,
    provider: "fixture",
    ticket_id: null,
  } as never);
}

/** Seeds the Hub's world. `now` is the screenshot or test clock. */
export async function seedHubFixtures(storage: Storage, now: Date): Promise<void> {
  const at = new Date(now.getTime() - 3_600_000).toISOString();
  const uk = Array.from({ length: 14 }, (_, i) => `gb-ch:${String(90000001 + i)}`);
  const us = ["us-fl:L90000001"];
  await storage.vault.businesses.putMany([
    ...uk.map((id) => business(id, "UK")),
    ...us.map((id) => business(id, "US")),
  ]);
  await holdLeads(storage, uk.slice(0, 5), "comply:named_person_switch", { at, origin: "icp" });
  await holdLeads(storage, uk.slice(5, 7), "route:held", { at, origin: "local" });
  await holdLeads(storage, us, "route:held", { at, origin: "local" });
  const sent = uk.slice(7);
  const opp = await allocateForTest(storage, loadInfraConfig(), sent, {
    state: "queued",
    origin: "icp",
    synthetic: false,
  });
  for (const [i, id] of sent.entries())
    await sendAndReply(storage, opp, id, {
      at,
      reply: i === 0 ? "positive" : i === 1 ? "question" : null,
    });
  // A holdout send that got a positive reply: never shown or counted (rule 22).
  await sendAndReply(storage, opp, sent[2] as string, { at, reply: "positive", holdout: true });

  const cfg = loadAgentsConfig();
  const cap = (id: string) => cfg.agents.find((a) => a.id === id)?.daily_cap_gbp ?? 0;
  await spend(storage, "fx_research", "researcher", 1.24, at);
  await spend(storage, "fx_campaign", "campaign_manager", 0.42, at);
  await spend(storage, "fx_enrich", "enricher", cap("enricher"), at);
  await storage.agentActions.append({
    action_id: "fx_acting_researcher",
    at: new Date(now.getTime() - 20_000).toISOString(),
    run_id: "fx_run",
    graph_id: "pb-icp-research",
    node_id: "read",
    task_id: null,
    mission_id: null,
    mission_kind: null,
    entity_id: null,
    step: "read",
    agent: "Reader",
    phase: "start",
    action: "Reading salfordphysio.co.uk for ICP research",
    reasons: [],
    quote_ref: null,
    cost_gbp: 0,
    synthetic: false,
    dry_run: true,
  });
}

/** The business the page fixtures give a verified fact (it also has the positive reply). */
export const FACT_BUSINESS = "gb-ch:90000008";

/**
 * UI Phases 2–3: on top of the Hub's world, what the Agents, Money and Sources pages show: a finished
 * researcher action with its reasons, money held for a running call, simulated (dry-run) spend, and one
 * verified fact with its claim and evidence. Nothing here sends, spends or calls anything.
 */
export async function seedPageFixtures(storage: Storage, now: Date): Promise<void> {
  const at = new Date(now.getTime() - 1_800_000).toISOString();
  await storage.agentActions.append({
    action_id: "fx_done_researcher",
    at,
    run_id: "fx_run_done",
    graph_id: "pb-icp-research",
    node_id: "read",
    task_id: null,
    mission_id: null,
    mission_kind: null,
    entity_id: FACT_BUSINESS,
    step: "read",
    agent: "Reader",
    phase: "end",
    action: "Read the site of a Salford dental practice",
    reasons: [
      { code: "site_old", text: "Site last updated 2019" },
      { code: "no_booking", text: "No online booking" },
    ],
    quote_ref: null,
    cost_gbp: 0.02,
    synthetic: false,
    dry_run: true,
  });
  await storage.budgetEvents.put({
    id: "fx_held_call",
    task_id: null,
    playbook: "icp_research",
    explore: false,
    reserved_gbp: 0.5,
    actual_gbp: null,
    status: "reserved",
    reason: null,
  });
  await spend(storage, "fx_sim_1", "researcher", 0.8, at, { dry_run: true });
  const run = await storage.runs.start({ kind: "ui-fixtures" });
  const claimId = "7a2b3c4d-1e2f-4a5b-8c6d-0e1f2a3b4c5d";
  const entity = FACT_BUSINESS.slice("gb-ch:".length);
  await storage.claims.insertMany([
    {
      claim_id: claimId,
      entity_id: entity,
      raw_entity_ref: { source_id: entity, name: "Fixture Dental Ltd" },
      field: "website_copyright_year",
      value: 2019,
      source: "company_website",
      source_tier: 3,
      lane: "open",
      method: "scrape",
      evidence: {
        kind: "span",
        ref: "https://fixture-dental.example/",
        text: "© 2019 Fixture Dental. All rights reserved.",
      },
      observed_at: at,
      published_at: at,
      fetched_at: at,
      run_id: run.run_id,
    },
  ] as never);
  await storage.facts.put(
    {
      entity_id: entity,
      field: "website_copyright_year",
      value: 2019,
      confidence: 0.88,
      supporting_claims: [claimId],
      conflicting_claims: [],
      lane: "open",
      valid_from: at,
      first_observed_at: at,
      last_verified_at: at,
      expires_at: null,
      status: "verified",
    } as never,
    { run_id: run.run_id, recorded_at: at },
  );
}
