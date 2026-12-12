import { readFileSync } from "node:fs";
import { join } from "node:path";
import { secretsStoreProblems } from "../apps/api/src/secrets-store-check.ts";
import { ROOT } from "./lib.ts";

// Cutover Stage 1b (Archie, 2026-12-12): `pnpm cf:deploy` runs this first. It only reads wrangler.jsonc.
const problems = secretsStoreProblems(readFileSync(join(ROOT, "apps/api/wrangler.jsonc"), "utf8"));
if (problems.length) {
  for (const p of problems) console.error(`✗ ${p}`);
  console.error(
    "Secrets Store isn't set up in apps/api/wrangler.jsonc: nothing was deployed. See docs/runbooks/outbound-go-live.md → A3.",
  );
  process.exit(1);
}
console.log("ok Secrets Store: account, store and the three key bindings are filled in");
