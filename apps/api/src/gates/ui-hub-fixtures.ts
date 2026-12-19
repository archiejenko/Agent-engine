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
  name: id,
  name_normalised: id,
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

async function spend(storage: Storage, id: string, agent: string, amount: number, at: string) {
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
    dry_run: false,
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
