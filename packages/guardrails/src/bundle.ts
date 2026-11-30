import { configVersion, loadGuardrailsConfig, loadMarketPacksConfig } from "@ae/config";

/**
 * The guardrail bundle's fingerprint: thresholds + market packs + rules. Recorded on every audit entry.
 * A send carrying a different hash from the deployed bundle is refused (tamper evidence, PLAN.md §6.1).
 */
export function guardrailBundleHash(): Promise<string> {
  return configVersion({ guardrails: loadGuardrailsConfig(), packs: loadMarketPacksConfig() });
}

export async function assertBundle(hash: string): Promise<void> {
  const current = await guardrailBundleHash();
  if (hash !== current)
    throw new Error(
      `guardrail bundle ${hash} doesn't match the deployed bundle ${current}: refused`,
    );
}
