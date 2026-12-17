import { parseJsonc } from "./access-check.ts";

/**
 * Cutover Stage 1b (Archie, 2026-12-12): the Worker reads TREG_API_TOKEN, NEVERBOUNCE_API_KEY and
 * GEMINI_API_KEY from Cloudflare Secrets Store, and the Keys page writes them there. wrangler.jsonc ships
 * with placeholder IDs that Archie fills in; `pnpm cf:deploy` runs this first and refuses to deploy while
 * any is still a placeholder, or the bindings don't all name the one store.
 */
export const SECRETS_STORE_KEYS = ["TREG_API_TOKEN", "NEVERBOUNCE_API_KEY", "GEMINI_API_KEY"];
/**
 * The store's name for each key (binding name -> secret_name). The binding keeps the name the code reads;
 * the store already holds the treg key as TREG_API_KEY (Archie, 2026-12-17), so that binding points there.
 */
export const SECRETS_STORE_NAMES: Record<string, string> = {
  TREG_API_TOKEN: "TREG_API_KEY",
  NEVERBOUNCE_API_KEY: "NEVERBOUNCE_API_KEY",
  GEMINI_API_KEY: "GEMINI_API_KEY",
};
export const PLACEHOLDER = /^PLACEHOLDER_|^<|^$/;
/** Cloudflare account and store IDs are 32 lowercase hex characters. */
const HEX32 = /^[0-9a-f]{32}$/;

interface Cfg {
  vars?: Record<string, string>;
  secrets_store_secrets?: { binding: string; store_id: string; secret_name: string }[];
}

/** Why the deploy must not go ahead (empty = go). */
export function secretsStoreProblems(wranglerText: string): string[] {
  const c = parseJsonc(wranglerText) as Cfg;
  const out: string[] = [];
  const v = c.vars ?? {};
  const id = (name: string, value: string | undefined) => {
    if (value === undefined) out.push(`vars.${name} is missing`);
    else if (PLACEHOLDER.test(value))
      out.push(
        `vars.${name} is still a placeholder ("${value}"): fill it in (outbound-go-live.md A3)`,
      );
    else if (!HEX32.test(value)) out.push(`vars.${name} isn't a 32-character hex ID`);
  };
  id("CF_ACCOUNT_ID", v.CF_ACCOUNT_ID);
  id("SECRETS_STORE_ID", v.SECRETS_STORE_ID);
  const bindings = c.secrets_store_secrets ?? [];
  for (const k of SECRETS_STORE_KEYS) {
    const b = bindings.find((x) => x.binding === k);
    if (!b) {
      out.push(`secrets_store_secrets has no binding for ${k}`);
      continue;
    }
    const want = SECRETS_STORE_NAMES[k] ?? k;
    if (b.secret_name !== want)
      out.push(`${k}: secret_name must be "${want}" (the Keys page writes that name)`);
    if (PLACEHOLDER.test(b.store_id))
      out.push(`${k}: store_id is still a placeholder ("${b.store_id}")`);
    else if (b.store_id !== v.SECRETS_STORE_ID)
      out.push(`${k}: store_id isn't vars.SECRETS_STORE_ID (one store per account)`);
  }
  return out;
}
