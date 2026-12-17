import {
  type IntegrationArg,
  type IntegrationServer,
  type IntegrationsConfig,
  type IntegrationTool,
  loadDecisionsConfig,
  loadIntegrationsConfig,
  loadModelsConfig,
} from "@ae/config";
import {
  type McpServerRef,
  type McpToolClient,
  type RestCall,
  type RestToolClient,
  RestToolError,
} from "@ae/ports";
import type { Storage } from "@ae/storage";
import { canonicalJson, fetchKey, SourceRefused, type SourceRegistry } from "@ae/verification";
import { parseResponse, ResponseFormatError } from "./integration-parsers.ts";
import { KeyFailedError, scrub } from "./keys.ts";
import { effectKeyFor, ToolBlockedError, type ToolRegistry } from "./tools.ts";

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

/**
 * Request headers for one call. The key is added only when given (live calls), and only for a server
 * that takes it in a header; a query-parameter key (NeverBounce) never goes in a header.
 */
export function serverHeaders(sv: IntegrationServer, key: string | null): Record<string, string> {
  const h: Record<string, string> = { ...sv.extra_headers };
  if (sv.tool_selection.kind === "header")
    h[sv.tool_selection.name] = [...new Set(sv.tools.map((t) => t.remote_tool))].sort().join(",");
  if (key !== null && "header" in sv.auth) h[sv.auth.header] = `${sv.auth.prefix}${key}`;
  return h;
}

/** Where a server's input schemas are read for pinning (config default: MCP servers read their own). */
export const schemaSourceOf = (sv: IntegrationServer) =>
  sv.schema_source ?? (sv.transport === "mcp" ? "mcp" : "none");

/** A REST tool's arguments as query-string values (only text, numbers and true/false are allowed). */
function toQuery(t: IntegrationTool, args: Record<string, unknown>): Record<string, string> {
  const q: Record<string, string> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") q[k] = String(v);
    else throw new ToolBlockedError(t.name, `argument ${k} can't go in a query string`);
  }
  return q;
}

/**
 * Our cap in GBP as the provider's per-run cap in USD, rounded DOWN to the cent, so the provider's cap
 * can never let a run cost more than we reserved. (Rate from models.json `usd_to_gbp`: £ per $1.)
 */
export function maxChargeUsd(maxGbp: number, usdToGbp: number): number {
  const usd = maxGbp / usdToGbp;
  return Math.floor(Math.round(usd * 1e6) / 1e4) / 100;
}

const getPath = (o: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>(
      (cur, k) =>
        cur && typeof cur === "object" ? (cur as Record<string, unknown>)[k] : undefined,
      o,
    );

function setPath(o: Record<string, unknown>, path: string, value: unknown) {
  const keys = path.split(".");
  let cur = o;
  for (const k of keys.slice(0, -1)) {
    const next = cur[k];
    if (!next || typeof next !== "object" || Array.isArray(next)) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[keys[keys.length - 1] as string] = value;
}

export interface IntegrationDeps {
  storage: Storage;
  mcp: McpToolClient;
  /**
   * REST transport (treg, NeverBounce). Without it, REST tools still register and still run dry (from
   * the fetch cache), but every live call is refused: nothing is reached without an adapter.
   */
  rest?: RestToolClient;
  sources: SourceRegistry;
  config?: IntegrationsConfig;
  now?: () => number;
  synthetic?: boolean;
  /** £ per $1 (defaults to models.json `usd_to_gbp`). */
  usdToGbp?: number;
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
  /** Set when the RESPONSE (not the inputs) stopped matching what our parser reads. */
  formatProblem?: string,
) {
  const at = new Date((d.now ?? Date.now)()).toISOString();
  if (sv.source_id) await d.storage.vault.sources.setHealth(sv.source_id, "schema_drift");
  const ref = `schema_drift:${sv.server}:${t.remote_tool}`;
  if (await d.storage.decisions.openFor("schema_drift", ref)) return;
  const hours = loadDecisionsConfig().deadline_hours.schema_drift ?? 168;
  await d.storage.decisions.open({
    type: "schema_drift",
    source_ref: ref,
    summary: formatProblem
      ? `${sv.server} changed the format of what ${t.remote_tool} returns (our ${t.name}): ${formatProblem}. Calls are refused and the source is paused until the parser is checked.`
      : live === null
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
      ...(formatProblem ? { format_problem: formatProblem } : {}),
    },
    synthetic: d.synthetic ?? false,
  });
}

/**
 * The caller's arguments against the tool's declared `args` (integrations I2). Returns why the call is
 * refused, or null. Unknown arguments are refused: a caller can't raise a call's cost or ask for
 * something our config doesn't allow, whatever the server would accept.
 */
export function argProblem(t: IntegrationTool, a: Record<string, unknown>): string | null {
  for (const k of Object.keys(a)) if (!(k in t.args)) return `argument ${k} isn't allowed`;
  const refused = (v: string, pats: string[]) => pats.find((p) => new RegExp(p, "i").test(v));
  for (const [k, spec] of Object.entries(t.args) as [string, IntegrationArg][]) {
    const v = a[k];
    if (v === undefined || v === null) {
      if (spec.required) return `argument ${k} is required`;
      continue;
    }
    switch (spec.type) {
      case "string": {
        if (typeof v !== "string" || v.trim() === "") return `${k} must be text`;
        if (v.length > spec.max_length) return `${k} is longer than ${spec.max_length} characters`;
        if (refused(v, spec.refuse_patterns)) return `${k} asks for something we don't search for`;
        if (spec.enum && !spec.enum.includes(v))
          return `${k} must be one of ${spec.enum.join(", ")}`;
        break;
      }
      case "integer": {
        if (typeof v !== "number" || !Number.isInteger(v)) return `${k} must be a whole number`;
        if (v < spec.min || v > spec.max) return `${k} must be between ${spec.min} and ${spec.max}`;
        break;
      }
      case "string_array": {
        if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== "string"))
          return `${k} must be a list of text`;
        if (v.length > spec.max_items) return `${k} takes at most ${spec.max_items}`;
        for (const x of v as string[]) {
          if (x.length > spec.item_max_length) return `${k}: an item is too long`;
          if (spec.item_pattern && !new RegExp(spec.item_pattern, "i").test(x))
            return `${k}: ${x} isn't allowed`;
          if (refused(x, spec.refuse_patterns))
            return `${k}: ${x} asks for something we don't fetch`;
        }
        break;
      }
      case "object": {
        if (typeof v !== "object" || Array.isArray(v)) return `${k} must be an object`;
        if (Object.keys(v as object).length > spec.max_keys) return `${k} has too many keys`;
        break;
      }
      case "object_array": {
        if (!Array.isArray(v) || v.length === 0) return `${k} must be a list`;
        if (v.length > spec.max_items) return `${k} takes at most ${spec.max_items}`;
        const want = Object.keys(spec.item_keys).sort();
        for (const it of v as unknown[]) {
          if (!it || typeof it !== "object" || Array.isArray(it))
            return `${k}: an item isn't an object`;
          const got = Object.keys(it as object).sort();
          if (got.join(",") !== want.join(","))
            return `${k}: each item needs exactly ${want.join(", ")}`;
          for (const [ik, max] of Object.entries(spec.item_keys)) {
            const x = (it as Record<string, unknown>)[ik];
            if (typeof x !== "string" || x.trim() === "") return `${k}.${ik} must be text`;
            if (x.length > max) return `${k}.${ik} is longer than ${max} characters`;
          }
        }
        break;
      }
    }
  }
  return null;
}

async function checkPin(
  d: IntegrationDeps,
  cfg: IntegrationsConfig,
  sv: IntegrationServer,
  t: IntegrationTool,
  ref: McpServerRef,
) {
  // A provider with no machine-readable schema (NeverBounce) can't be pinned: its strict response
  // parser is the drift guard instead (the config loader requires a note saying so).
  if (schemaSourceOf(sv) === "none") return;
  if (!t.schema_sha256)
    throw new ToolBlockedError(t.name, "not pinned yet: dry runs only until its schema is pinned");
  const k = `${sv.server}:${t.remote_tool}`;
  const now = (d.now ?? Date.now)();
  const hit = schemaCache.get(k);
  let live: string | null;
  if (hit && now - hit.at < cfg.defaults.schema_cache_minutes * 60_000) live = hit.hash;
  else {
    const o = { timeout_ms: cfg.defaults.timeout_ms, max_bytes: cfg.defaults.max_bytes };
    const schema =
      sv.transport === "rest"
        ? await (d.rest as RestToolClient).toolSchema(sv.server, t.remote_tool, o)
        : await d.mcp.toolSchema(ref, t.remote_tool, o);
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
 * Registers every allowed integration tool, MCP and REST alike, through the one tool registry. Returns
 * the registry names. Per tool:
 * - the provider is held to `max_cost_gbp` too: as an argument (`max_charge_arg`), as a header
 *   (`cap_header`, treg's X-Treg-Route-Max-Cost), or by a fixed price;
 * - a REST call carries an idempotency key derived from the registry's effect key, so a retry the
 *   provider receives twice is a replay, never a second charge (rule 17 at the provider too);
 * - a REST refusal where nothing happened (bad key, over our cap, a 4xx) is a ToolBlockedError (or a
 *   KeyFailedError), so the registry releases the reservation; anything else may have happened and
 *   is kept as spent at the maximum.
 */
export function registerIntegrationTools(registry: ToolRegistry, d: IntegrationDeps): string[] {
  const cfg = d.config ?? loadIntegrationsConfig();
  const usdToGbp = d.usdToGbp ?? loadModelsConfig().usd_to_gbp;
  const names: string[] = [];
  for (const sv of cfg.servers)
    for (const t of sv.tools) {
      const sourceId = sv.source_id as string; // config check: tools need a source
      const cap = t.provider_cap ?? (t.max_charge_arg ? "arg" : undefined);
      // The provider's own cap for a variable-cost tool, in USD rounded down to the cent.
      const capUsd =
        t.max_cost_gbp !== undefined && (cap === "arg" || cap === "header")
          ? maxChargeUsd(t.max_cost_gbp, usdToGbp)
          : null;
      if (capUsd !== null && capUsd < 0.01)
        throw new Error(`${t.name}: max_cost_gbp is under one US cent; the provider can't cap it`);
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
          provider: sv.server,
          spends: t.spends,
          ...(t.max_cost_gbp !== undefined ? { max_cost_gbp: t.max_cost_gbp } : {}),
          ...(t.requires_allocation ? { requires_allocation: t.requires_allocation } : {}),
          // Departments step 2: a provider call that acts on no one is a spend, priced at its listed cost
          // (a free status or results call is a £0 spend, which proceeds at a £0 threshold). One that acts
          // externally stays untyped (publish_external, fail closed).
          ...(!t.external ? { action: "spend" as const } : {}),
        },
        async (rawArgs, env) => {
          if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs))
            throw new ToolBlockedError(t.name, "arguments must be an object");
          const callerArgs = rawArgs as Record<string, unknown>;
          for (const k of Object.keys(t.fixed_args ?? {}))
            if (k in callerArgs)
              throw new ToolBlockedError(t.name, `argument ${k} is fixed by config`);
          if (t.max_charge_arg && getPath(callerArgs, t.max_charge_arg) !== undefined)
            throw new ToolBlockedError(t.name, `argument ${t.max_charge_arg} is set by config`);
          const problem = argProblem(t, callerArgs);
          if (problem) throw new ToolBlockedError(t.name, problem);
          const args: Record<string, unknown> = {
            ...structuredClone(callerArgs),
            ...structuredClone(t.fixed_args ?? {}),
          };
          if (cap === "arg" && t.max_charge_arg && capUsd !== null)
            setPath(args, t.max_charge_arg, capUsd);
          const request = { tool: t.remote_tool, args };

          // Dry run: the cache only. No network, no key, no cost.
          if (env.dryRun) {
            const cached = await d.storage.vault.fetches.get(await fetchKey(sourceId, request));
            const nowIso = new Date((d.now ?? Date.now)()).toISOString();
            const fresh =
              t.cache !== "never" &&
              cached?.status === "ok" &&
              cached.expires_at > nowIso &&
              cached.body !== null;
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
          if (sv.transport === "rest" && !d.rest)
            throw new ToolBlockedError(t.name, `no REST adapter for ${sv.server}`);
          const ref: McpServerRef = {
            server: sv.server,
            url: serverUrl(sv),
            headers: serverHeaders(sv, key),
          };
          const o = { timeout_ms: cfg.defaults.timeout_ms, max_bytes: cfg.defaults.max_bytes };
          // What the provider said this call cost (REST: treg's X-Treg-Cost-Micro), and its call id.
          let providerUsd: number | null = null;
          let callId: string | null = null;

          const callProvider = async (): Promise<unknown> => {
            if (sv.transport === "mcp")
              return (await d.mcp.callTool(ref, t.remote_tool, args, o)).result;
            const headers: Record<string, string> = { ...ref.headers, ...(t.fixed_headers ?? {}) };
            if (cap === "header" && sv.cap_header && capUsd !== null)
              headers[sv.cap_header] = capUsd.toFixed(2);
            if (sv.idempotency_header)
              // The same call (task, tool, arguments) always sends the same key: a retry is a replay.
              headers[sv.idempotency_header] = (
                await sha256Hex(await effectKeyFor(env.task.task_id, t.name, rawArgs, false))
              ).slice(0, 40);
            const call: RestCall = {
              server: sv.server,
              tool: t.remote_tool,
              method: t.http?.method ?? "POST",
              url: `${sv.url}/${t.remote_tool}`,
              query: t.http?.args_in === "query" ? toQuery(t, args) : {},
              body: t.http?.args_in === "query" ? null : args,
              headers,
              ...("query_param" in sv.auth ? { secret_query: { [sv.auth.query_param]: key } } : {}),
            };
            try {
              const r = await (d.rest as RestToolClient).call(call, o);
              providerUsd = r.cost_usd;
              callId = r.call_id;
              return r.result;
            } catch (e) {
              if (!(e instanceof RestToolError)) throw e;
              const msg = scrub(e.message, [key]) as string;
              if (e.reason === "auth") throw new KeyFailedError(sv.auth.key, msg);
              if (e.nothingHappened) throw new ToolBlockedError(t.name, msg);
              throw new Error(msg);
            }
          };

          try {
            const got = await d.sources.fetch(
              sourceId,
              request,
              { metered_by_caller: true, fresh: t.cache === "never" },
              async () => {
                // Only a real network call checks the pin (a cache hit needs no server).
                await checkPin(d, cfg, sv, t, ref);
                const raw = await callProvider();
                // Read the response into typed JSON (personal fields dropped) BEFORE it's cached. A
                // format our parser can't read pauses the source, like a schema change.
                // The key is scrubbed HERE too, before the body is cached: a server that echoes our key
                // back must never get it into source_fetches (the registry scrubs only what it returns).
                try {
                  const body = scrub(parseResponse(t.response, raw), [key]);
                  // A parsed response's shape is guaranteed by our strict parser (it refuses anything
                  // it can't read, above), and optional fields or an empty list legitimately vary. So
                  // the source registry's one-fingerprint-per-source drift check gets a fixed value
                  // for parsed tools (one per server: its tools share a source); raw JSON keeps the
                  // registry's own shape check.
                  return t.response === "json"
                    ? { body }
                    : {
                        body,
                        schema_hash: await sha256Hex(`parsed:${sv.server}:integration-parsers@1`),
                      };
                } catch (e) {
                  if (!(e instanceof ResponseFormatError)) throw e;
                  await onSchemaDrift(d, sv, t, null, e.message);
                  throw new Error(
                    `${sv.server} changed what ${t.remote_tool} returns (${e.message}); source paused`,
                  );
                }
              },
            );
            const reported =
              providerUsd !== null ? Math.round(providerUsd * usdToGbp * 1e6) / 1e6 : null;
            return {
              result: {
                cached: got.cached,
                fetched_at: got.fetched_at,
                body: got.body,
                ...(callId ? { call_id: callId } : {}),
              },
              untrusted: true,
              // A cache hit costs nothing; a live call costs what the provider reported (converted
              // to GBP), else the listed price (the registry uses the maximum for a variable tool).
              ...(got.cached ? { cost_gbp: 0 } : reported !== null ? { cost_gbp: reported } : {}),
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
