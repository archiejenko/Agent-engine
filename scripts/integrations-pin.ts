/**
 * Pin an integration's tool schemas (integrations plan §3.3). Run on Archie's machine with the server's
 * key in .dev.vars:  pnpm integrations:pin exa
 * Reads each allowed tool's live input schema, writes its hash into packages/config/src/integrations.json
 * and prints what changed. Review the diff and merge it like any other change: a first pin is a reviewed
 * change. Keys are read from .dev.vars and never printed.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadIntegrationsConfig } from "@ae/config";
import { keyFromEnv, pinServer } from "@ae/infra";
import { HttpMcpToolClient } from "@ae/ports/mcp-real";
import { loadDevVars, log, ROOT } from "./lib.ts";

const server = process.argv[2];
if (!server) {
  console.error("Usage: pnpm integrations:pin <server>   (for example: exa)");
  process.exit(1);
}
const path = resolve(ROOT, "packages/config/src/integrations.json");
const raw = JSON.parse(readFileSync(path, "utf8"));
const cfg = loadIntegrationsConfig(raw);
const sv = cfg.servers.find((s) => s.server === server);
if (!sv) {
  console.error(`No server "${server}" in integrations.json.`);
  process.exit(1);
}
const key = keyFromEnv(sv.auth.key, { ...loadDevVars(), ...process.env });
if (!key) {
  console.error(`${sv.auth.key} is missing. Add it to .dev.vars, then run this again.`);
  process.exit(1);
}
const { updated, report } = await pinServer(raw, cfg, server, new HttpMcpToolClient(), key);
for (const r of report)
  log(
    `${r.server}.${r.tool} (our ${r.ours}): ${r.status}${r.status === "changed" ? ` ${r.before} -> ${r.after}` : ""}`,
  );
loadIntegrationsConfig(updated); // still valid before it's written
writeFileSync(path, `${JSON.stringify(updated, null, 2)}\n`);
if (report.some((r) => r.status === "missing"))
  console.error(
    "Some tools are no longer offered by the server: they keep their old pin and stay refused.",
  );
log(
  "Written. Review the diff (git diff packages/config/src/integrations.json) and commit it in a PR.",
);
