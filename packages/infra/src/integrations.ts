import {
  type IntegrationServer,
  type IntegrationsConfig,
  type IntegrationTool,
  loadDecisionsConfig,
  loadIntegrationsConfig,
} from "@ae/config";
import type { McpServerRef, McpToolClient } from "@ae/ports";
import type { Storage } from "@ae/storage";
import { canonicalJson, fetchKey, SourceRefused, type SourceRegistry } from "@ae/verification";
import { ToolBlockedError, type ToolRegistry } from "./tools.ts";

/**
 * Integrations (I1, brain/build-reports/integrations-plan.md §3). Every outside tool an agent can reach
 * is listed in `integrations.json` and registered HERE, through the normal tool registry, so every
 * registry guardrail applies (step allowlist, role, lane, kill switch and sandbox dry-run, rate limit,
 * keys on live calls only, recorded effects, cost events, budget reservation). Nothing is ever
 * registered from a server's own tool list.
 *
 * Per call, in order:
 * 1. arguments: an object; the caller can't set any argument our config fixes (e.g. which Actor runs);
 * 2. dry run (kill switch on, or sandbox): the fetch cache only; never the network, never a key;
 * 3. live, through the source registry: connected sources only, cached within freshness (a cache hit
 *    costs £0), response-shape drift checked; the tool registry meters the cost, not the source registry;
 * 4. before any network call: the tool must be pinned, and its live input schema must hash to the pin.
 *    A mismatch refuses the call, marks the source `schema_drift` and opens ONE decision (safe default:
 *    stay paused);
 * 5. the result is always untrusted.
 * Refusals before anything happens are ToolBlockedError (nothing happened, a retry may run).
 */

export const sha256Hex = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** The pin for a tool's input schema: SHA-256 of its canonical JSON. */
export const pinHash = (schema: unknown) => sha256Hex(canonicalJson(schema));

/** The server URL with the tool selection built from OUR list (the server offers nothing else). */
export function serverUrl(sv: IntegrationServer): string {
  if (sv.tool_selection.kind !== "query") return sv.url;
  const u = new URL(sv.url);
  const list = [...new Set(sv.tools.map((t) => t.remote_tool))].sort();
  u.searchParams.set(sv.tool_selection.param, list.join(","));
  return u.toString();
}

/** Request headers for one call. The key is added only when given (live calls). */
export function serverHeaders(sv: IntegrationServer, key: string | null): Record<string, string> {
  const h: Record<string, string> = { ...sv.extra_headers };
  if (sv.tool_selection.kind === "header")
    h[sv.tool_selection.name] = [...new Set(sv.tools.map((t) => t.remote_tool))].sort().join(",");
  if (key !== null) h[sv.auth.header] = `${sv.auth.prefix}${key}`;
  return h;
}

export interface IntegrationDeps {
  storage: Storage;
  mcp: McpToolClient;
  sources: SourceRegistry;
  config?: IntegrationsConfig;
  now?: () => number;
  synthetic?: boolean;
}

/** Live schema hashes, per isolate, so a burst of calls reads a server's tool list once. */
const schemaCache = new Map<string, { hash: string | null; at: number }>();
export const clearSchemaCache = () => schemaCache.clear();

/** Marks the source `schema_drift` and opens one decision for Archie (not a second while one is open). */
async function onSchemaDrift(
  d: IntegrationDeps,
  sv: IntegrationServer,
  t: IntegrationTool,
  live: string | null,
) {
  const at = new Date((d.now ?? Date.now)()).toISOString();
  if (sv.source_id) await d.storage.vault.sources.setHealth(sv.source_id, "schema_drift");
  const ref = `schema_drift:${sv.server}:${t.remote_tool}`;
  if (await d.storage.decisions.openFor("schema_drift", ref)) return;
  const hours = loadDecisionsConfig().deadline_hours.schema_drift ?? 168;
  await d.storage.decisions.open({
    type: "schema_drift",
    source_ref: ref,
    summary:
      live === null
        ? `${sv.server} no longer offers ${t.remote_tool} (our ${t.name}). Calls are refused and the source is paused until it's checked.`
        : `${sv.server} changed the inputs of ${t.remote_tool} (our ${t.name}). Calls are refused and the source is paused until you check the change and re-pin it.`,
    money_at_stake_gbp: 0,
    money_kind: "none",
    options: [
      {
        key: "stay_paused",
        label: "Keep it paused",
        effect:
          "Nothing calls this tool. Re-pin it (pnpm integrations:pin) after checking the change.",
      },
    ],
    recommended: "stay_paused",
    safe_default: "stay_paused",
    deadline: new Date(Date.parse(at) + hours * 3_600_000).toISOString(),
    context: {
      server: sv.server,
      tool: t.remote_tool,
      ours: t.name,
      pinned: t.schema_sha256,
      live,
    },
    synthetic: d.synthetic ?? false,
  });
}

async function checkPin(
  d: IntegrationDeps,
  cfg: IntegrationsConfig,
  sv: IntegrationServer,
  t: IntegrationTool,
  ref: McpServerRef,
) {
  if (!t.schema_sha256)
    throw new ToolBlockedError(t.name, "not pinned yet: dry runs only until its schema is pinned");
  const k = `${sv.server}:${t.remote_tool}`;
  const now = (d.now ?? Date.now)();
  const hit = schemaCache.get(k);
  let live: string | null;
  if (hit && now - hit.at < cfg.defaults.schema_cache_minutes * 60_000) live = hit.hash;
  else {
    const schema = await d.mcp.toolSchema(ref, t.remote_tool, {
      timeout_ms: cfg.defaults.timeout_ms,
      max_bytes: cfg.defaults.max_bytes,
    });
    live = schema === null ? null : await pinHash(schema);
    schemaCache.set(k, { hash: live, at: now });
  }
  if (live !== t.schema_sha256) {
    await onSchemaDrift(d, sv, t, live);
    throw new ToolBlockedError(
      t.name,
      live === null
        ? `${sv.server} no longer offers ${t.remote_tool}; source paused`
        : `${sv.server} changed ${t.remote_tool}'s inputs (schema no longer matches its pin); source paused`,
    );
  }
}

/**
 * Registers every allowed integration tool. Returns the registry names. Only MCP tools exist so far;
 * a REST tool in config is refused here until its adapter is built (Smartlead, I3).
 */
export function registerIntegrationTools(registry: ToolRegistry, d: IntegrationDeps): string[] {
  const cfg = d.config ?? loadIntegrationsConfig();
  const names: string[] = [];
  for (const sv of cfg.servers)
    for (const t of sv.tools) {
      if (sv.transport !== "mcp")
        throw new Error(`${sv.server}: ${sv.transport} tools have no adapter yet (${t.name})`);
      const sourceId = sv.source_id as string; // config check: tools need a source
      registry.register(
        {
          name: t.name,
          description: t.description,
          allowed_lanes: t.allowed_lanes,
          external: t.external,
          serves_customer: false,
          allowed_roles: t.allowed_roles,
          rate_limit_per_min: t.rate_limit_per_min,
          cost_gbp_per_call: t.cost_gbp_per_call,
          keys: [sv.auth.key],
          spends: t.spends,
          ...(t.max_cost_gbp !== undefined ? { max_cost_gbp: t.max_cost_gbp } : {}),
        },
        async (rawArgs, env) => {
          if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs))
            throw new ToolBlockedError(t.name, "arguments must be an object");
          const callerArgs = rawArgs as Record<string, unknown>;
          for (const k of Object.keys(t.fixed_args ?? {}))
            if (k in callerArgs)
              throw new ToolBlockedError(t.name, `argument ${k} is fixed by config`);
          const args = { ...callerArgs, ...(t.fixed_args ?? {}) };
          const request = { tool: t.remote_tool, args };

          // Dry run: the cache only. No network, no key, no cost.
          if (env.dryRun) {
            const cached = await d.storage.vault.fetches.get(await fetchKey(sourceId, request));
            const nowIso = new Date((d.now ?? Date.now)()).toISOString();
            const fresh =
              cached?.status === "ok" && cached.expires_at > nowIso && cached.body !== null;
            return {
              result: fresh
                ? { dry_run: true, cached: true, body: cached?.body }
                : {
                    dry_run: true,
                    cached: false,
                    would_call: `${sv.server}.${t.remote_tool}`,
                    args,
                  },
              untrusted: true,
              cost_gbp: 0,
            };
          }

          const key = env.keys?.[sv.auth.key];
          if (!key) throw new ToolBlockedError(t.name, `no ${sv.auth.key} for a live call`);
          const ref: McpServerRef = {
            server: sv.server,
            url: serverUrl(sv),
            headers: serverHeaders(sv, key),
          };
          try {
            const got = await d.sources.fetch(
              sourceId,
              request,
              { metered_by_caller: true },
              async () => {
                // Only a real network call checks the pin (a cache hit needs no server).
                await checkPin(d, cfg, sv, t, ref);
                const r = await d.mcp.callTool(ref, t.remote_tool, args, {
                  timeout_ms: cfg.defaults.timeout_ms,
                  max_bytes: cfg.defaults.max_bytes,
                });
                return { body: r.result };
              },
            );
            return {
              result: { cached: got.cached, fetched_at: got.fetched_at, body: got.body },
              untrusted: true,
              // A cache hit costs nothing; a live call costs the listed price.
              ...(got.cached ? { cost_gbp: 0 } : {}),
            };
          } catch (e) {
            if (e instanceof SourceRefused) throw new ToolBlockedError(t.name, e.message);
            throw e;
          }
        },
      );
      names.push(t.name);
    }
  return names;
}

export interface PinReport {
  server: string;
  tool: string;
  ours: string;
  before: string | null;
  after: string | null;
  status: "unchanged" | "pinned" | "changed" | "missing";
}

/**
 * The pinning run (`pnpm integrations:pin <server>`, run by Archie with his keys). Reads each allowed
 * tool's live input schema and returns the config with new pins, plus a report. It never writes a pin
 * for a tool the server no longer offers. The caller writes the file; Archie reviews the diff in a PR,
 * so a first pin is always a reviewed change, never trust-on-first-use inside the engine.
 */
export async function pinServer(
  raw: {
    servers: { server: string; tools: { remote_tool: string; schema_sha256: string | null }[] }[];
  },
  cfg: IntegrationsConfig,
  server: string,
  mcp: McpToolClient,
  key: string,
): Promise<{ updated: typeof raw; report: PinReport[] }> {
  const sv = cfg.servers.find((s) => s.server === server);
  if (!sv) throw new Error(`no server ${server} in integrations.json`);
  const ref: McpServerRef = { server, url: serverUrl(sv), headers: serverHeaders(sv, key) };
  const updated = structuredClone(raw);
  const target = updated.servers.find((s) => s.server === server);
  const report: PinReport[] = [];
  for (const t of sv.tools) {
    const schema = await mcp.toolSchema(ref, t.remote_tool, {
      timeout_ms: cfg.defaults.timeout_ms,
      max_bytes: cfg.defaults.max_bytes,
    });
    const after = schema === null ? null : await pinHash(schema);
    const before = t.schema_sha256;
    const status: PinReport["status"] =
      after === null
        ? "missing"
        : before === null
          ? "pinned"
          : before === after
            ? "unchanged"
            : "changed";
    const row = target?.tools.find((x) => x.remote_tool === t.remote_tool);
    if (row && after !== null) row.schema_sha256 = after;
    report.push({ server, tool: t.remote_tool, ours: t.name, before, after, status });
  }
  return { updated, report };
}
