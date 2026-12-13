import { configVersion, loadGuardrailsConfig, loadMarketPacksConfig } from "@ae/config";
import type { Storage } from "@ae/storage";
import { assertAgentMay } from "./agent-limits.ts";
import { recordAudit } from "./audit.ts";
import { guardrailBundleHash } from "./bundle.ts";
import { type ComplyInput, type ComplyResult, comply } from "./comply.ts";
import { isSuppressed } from "./suppression.ts";

/**
 * The one check every send passes (rule 16: holdout and experiment sends included). The suppression list
 * is read here, never taken from the caller. Every outcome, allowed or blocked, writes one audit entry:
 * what, to whom (hashed), on what basis, from which sources and facts, under which pack and bundle.
 * The send node (Phase 3) calls this and sends only when `allow` is true.
 */
export async function checkSend(
  storage: Storage,
  input: Omit<ComplyInput, "suppressed">,
  meta: {
    opportunity_id: string | null;
    touch_id: string | null;
    business_id: string | null;
    source_ids: string[];
    fact_ids: string[];
    dry_run: boolean;
    synthetic: boolean;
  },
): Promise<ComplyResult & { guardrail_hash: string; suppressed_by: string | null }> {
  const suppressed_by = await isSuppressed(
    storage,
    { email: input.recipient.email, business_id: meta.business_id },
    input.now,
  );
  const result = comply({ ...input, suppressed: suppressed_by !== null });
  const guardrail_hash = await guardrailBundleHash();
  await recordAudit(storage, {
    at: input.now,
    actor: "node:comply@1",
    action: result.allow ? "send_allowed" : `send_blocked:${result.blocked_by.join(",")}`,
    opportunity_id: meta.opportunity_id,
    touch_id: meta.touch_id,
    recipient: input.recipient.email,
    basis: result.basis,
    source_ids: meta.source_ids,
    fact_ids: meta.fact_ids,
    compliance_pack: result.pack,
    guardrail_hash,
    effect_key: null,
    market: input.market,
    dry_run: meta.dry_run,
    synthetic: meta.synthetic,
  });
  return { ...result, guardrail_hash, suppressed_by };
}

/** Copy the packs and rules from config into their tables (config is the truth; the tables are for views). */
export async function syncGuardrailConfig(
  storage: Storage,
  /** Who syncs (Phase 5): the watcher and fixer may never write guardrail config. */
  by = "system",
): Promise<{ packs: number; rules: number }> {
  assertAgentMay(by, "guardrail_change");
  const cfg = loadMarketPacksConfig();
  loadGuardrailsConfig(); // validates; refuses to run on a broken file
  const packs = await Promise.all(
    cfg.packs.map(async (p) => ({ ...p, config_hash: await configVersion(p) })),
  );
  await storage.guardrails.packs.sync(packs, cfg.rules);
  return storage.guardrails.packs.count();
}
