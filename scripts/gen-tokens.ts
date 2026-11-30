// Compiles packages/config/src/tokens.json into the dashboard's CSS variables and TS object
// (missions plan §6). A test fails if the committed files are out of date: run `pnpm gen:tokens`.
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { tokensCss, tokensTs } from "@ae/config";
import { ROOT } from "./lib.ts";

const dir = resolve(ROOT, "apps/dashboard/src/theme");
mkdirSync(dir, { recursive: true });
writeFileSync(resolve(dir, "tokens.css"), tokensCss());
writeFileSync(resolve(dir, "tokens.ts"), tokensTs());
console.log("tokens written to apps/dashboard/src/theme/");
