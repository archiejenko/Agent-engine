import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SECRETS_STORE_KEYS,
  SECRETS_STORE_NAMES,
  secretsStoreProblems,
} from "./secrets-store-check.ts";

/**
 * Cutover Stage 1b (Archie, 2026-12-12): Secrets Store bindings for the three pilot keys, with the
 * account and store IDs as placeholders Archie fills in. The deploy refuses while any is a placeholder.
 */
const committed = readFileSync(
  fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
  "utf8",
);
/** The committed file with its real IDs (A3, 2026-12-17) put back to the placeholders, as a template. */
const idOf = (key: string) =>
  new RegExp(`"${key}": "([^"]*)"`).exec(committed)?.[1] ?? `PLACEHOLDER_${key}`;
const text = committed
  .replaceAll(`"${idOf("CF_ACCOUNT_ID")}"`, '"PLACEHOLDER_CF_ACCOUNT_ID"')
  .replaceAll(`"${idOf("SECRETS_STORE_ID")}"`, '"PLACEHOLDER_SECRETS_STORE_ID"');
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const STORE = "fedcba9876543210fedcba9876543210";
const filled = (t = text) =>
  t
    .replaceAll("PLACEHOLDER_CF_ACCOUNT_ID", ACCOUNT)
    .replaceAll("PLACEHOLDER_SECRETS_STORE_ID", STORE);
const pkg = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../package.json", import.meta.url)), "utf8"),
) as { scripts: Record<string, string> };

describe("Secrets Store in wrangler.jsonc", () => {
  it("passes: binds exactly the three pilot keys, each under the store's name for it", () => {
    expect(SECRETS_STORE_KEYS).toEqual(["TREG_API_TOKEN", "NEVERBOUNCE_API_KEY", "GEMINI_API_KEY"]);
    for (const k of SECRETS_STORE_KEYS) expect(text).toContain(`"binding": "${k}"`);
    expect(SECRETS_STORE_NAMES.TREG_API_TOKEN).toBe("TREG_API_KEY");
    expect(committed).toContain('"secret_name": "TREG_API_KEY"');
    expect(committed).not.toContain('"secret_name": "TREG_API_TOKEN"');
  });

  it("passes: the committed file has both real IDs filled in everywhere (A3)", () => {
    expect(secretsStoreProblems(committed)).toEqual([]);
  });

  it("fails: with the placeholders, the deploy refuses and names each one", () => {
    const p = secretsStoreProblems(text);
    expect(p.join("\n")).toMatch(/vars\.CF_ACCOUNT_ID is still a placeholder/);
    expect(p.join("\n")).toMatch(/vars\.SECRETS_STORE_ID is still a placeholder/);
    for (const k of SECRETS_STORE_KEYS)
      expect(p.join("\n")).toMatch(new RegExp(`${k}: store_id is still a placeholder`));
  });

  it("passes: with both IDs filled in everywhere, nothing is refused", () => {
    expect(secretsStoreProblems(filled())).toEqual([]);
  });

  it("fails: one binding left on the placeholder, a different store, a bad ID or a renamed secret", () => {
    const oneLeft = filled(
      text.replace(
        /"store_id": "PLACEHOLDER_SECRETS_STORE_ID",(\s*)"secret_name": "GEMINI_API_KEY"/,
        '"store_id": "PLACEHOLDER_X",$1"secret_name": "GEMINI_API_KEY"',
      ),
    );
    expect(secretsStoreProblems(oneLeft).join("\n")).toMatch(
      /GEMINI_API_KEY: store_id is still a placeholder/,
    );
    const otherStore = filled().replace(
      `"store_id": "${STORE}",\n      "secret_name": "TREG_API_KEY"`,
      `"store_id": "${"a".repeat(32)}",\n      "secret_name": "TREG_API_KEY"`,
    );
    expect(secretsStoreProblems(otherStore).join("\n")).toMatch(
      /TREG_API_TOKEN: store_id isn't vars/,
    );
    const badId = filled().replace(
      `"CF_ACCOUNT_ID": "${ACCOUNT}"`,
      '"CF_ACCOUNT_ID": "my-account"',
    );
    expect(secretsStoreProblems(badId).join("\n")).toMatch(
      /CF_ACCOUNT_ID isn't a 32-character hex ID/,
    );
    const renamed = filled().replace(
      '"secret_name": "NEVERBOUNCE_API_KEY"',
      '"secret_name": "neverbounce"',
    );
    expect(secretsStoreProblems(renamed).join("\n")).toMatch(/NEVERBOUNCE_API_KEY: secret_name/);
    const empty = filled().replace(`"SECRETS_STORE_ID": "${STORE}"`, '"SECRETS_STORE_ID": ""');
    expect(secretsStoreProblems(empty).join("\n")).toMatch(
      /SECRETS_STORE_ID is still a placeholder/,
    );
  });

  it("passes: pnpm cf:deploy runs the check before anything else (so the Deploy workflow does too)", () => {
    expect(pkg.scripts["cf:deploy"]).toMatch(/^pnpm check:secrets-store && /);
    expect(pkg.scripts["check:secrets-store"]).toBe("tsx scripts/check-secrets-store.ts");
  });
});
