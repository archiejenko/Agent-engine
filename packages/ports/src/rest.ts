/**
 * The REST tool port (outbound overhaul Phase 1, PLAN-outbound.md §0). REST, like MCP, is only a
 * TRANSPORT behind a registry handler: models never see it. It can do exactly two things: make ONE call
 * to ONE named endpoint, and read ONE endpoint's input schema (for pinning) where the provider publishes
 * one. Every result is untrusted (guardrail 4).
 *
 * - The fake (`FakeRestToolClient`) replays recorded fixtures; every test and every dry run uses it.
 * - The real adapters are `TregClient` (treg.ts) and `NeverBounceClient` (neverbounce.ts);
 *   `RoutingRestClient` sends each server's calls to its adapter.
 *
 * Secrets: a key header is passed in `headers` (live calls only). A key that must go in the URL
 * (NeverBounce) is passed in `secret_query` and added to the URL inside the adapter only: `url` and
 * `query` never hold a secret, so anything that logs or caches a call can't leak it, and every error an
 * adapter throws has the secret removed.
 */

export interface RestCallOptions {
  timeout_ms: number;
  /** A response bigger than this is refused (not cut short). */
  max_bytes: number;
}

export interface RestCall {
  /** Our name for the server (`treg_maps`, `neverbounce`). */
  server: string;
  /** The endpoint on the server (treg endpoint id, or a path such as `single/check`). */
  tool: string;
  method: "GET" | "POST";
  /** Base URL + endpoint, never holding a secret. */
  url: string;
  query: Record<string, string>;
  body: Record<string, unknown> | null;
  /** Request headers, including an injected key header on a live call. Never logged. */
  headers: Record<string, string>;
  /** Query parameters that hold a secret (live only). Added to the URL inside the adapter. */
  secret_query?: Record<string, string>;
}

export interface RestResult {
  result: unknown;
  untrusted: true;
  /** What the provider says this call cost, in USD (treg's X-Treg-Cost-Micro), when it says. */
  cost_usd: number | null;
  /** The provider's id for this call (treg's X-Treg-Call-Id): kept to settle and audit. */
  call_id: string | null;
}

export interface RestToolClient {
  readonly name: string;
  call(c: RestCall, o: RestCallOptions): Promise<RestResult>;
  /** The live input schema of ONE endpoint, or null when it isn't offered. */
  toolSchema(server: string, tool: string, o: RestCallOptions): Promise<unknown | null>;
}

export type RestErrorReason =
  /** The provider refused the key (bad, expired, out of credit for the key). Nothing happened. */
  | "auth"
  /** Our cost cap refused the call before anything was charged (treg 402 route_max_cost). */
  | "over_cap"
  /** The provider refused before acting (bad input, unknown endpoint, rate limit). Nothing happened. */
  | "refused"
  | "too_large"
  | "timeout"
  /** Anything else: the call may or may not have happened. */
  | "http";

export class RestToolError extends Error {
  constructor(
    readonly server: string,
    readonly tool: string,
    readonly reason: RestErrorReason,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "RestToolError";
  }
  /** True when the provider certainly did nothing (safe to retry, nothing charged). */
  get nothingHappened(): boolean {
    return this.reason === "auth" || this.reason === "over_cap" || this.reason === "refused";
  }
}

export const REST_DEFAULTS: RestCallOptions = { timeout_ms: 20_000, max_bytes: 512 * 1024 };

/** The full URL for a call. With `withSecrets`, the secret query parameters too (adapters only). */
export function restUrl(c: RestCall, withSecrets = false): string {
  const u = new URL(c.url);
  for (const [k, v] of Object.entries(c.query)) u.searchParams.set(k, v);
  if (withSecrets)
    for (const [k, v] of Object.entries(c.secret_query ?? {})) u.searchParams.set(k, v);
  return u.toString();
}

/** Every secret a call carries (header values and secret query values), for scrubbing errors. */
export function callSecrets(c: RestCall, secretHeaders: string[] = []): string[] {
  const lower = new Set(secretHeaders.map((h) => h.toLowerCase()));
  return [
    ...Object.values(c.secret_query ?? {}),
    ...Object.entries(c.headers)
      .filter(([k]) => lower.has(k.toLowerCase()))
      .map(([, v]) => v),
  ].filter((s) => s.length >= 4);
}

/** Removes every secret (and its URL-encoded form) from a message. */
export function scrubText(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets)
    for (const form of new Set([s, encodeURIComponent(s)]))
      out = out.split(form).join("[redacted]");
  return out;
}

/**
 * One HTTP request with our limits: a timeout and a size cap (the body is read up to the cap; bigger is
 * refused). Returns the status, the headers and the body text. Any error has the call's secrets removed.
 */
export async function cappedRequest(
  c: RestCall,
  o: RestCallOptions,
  secrets: string[],
  fetcher: typeof fetch = fetch,
): Promise<{ status: number; headers: Headers; text: string }> {
  const init: RequestInit = {
    method: c.method,
    headers: {
      accept: "application/json",
      ...(c.body ? { "content-type": "application/json" } : {}),
      ...c.headers,
    },
    ...(c.body ? { body: JSON.stringify(c.body) } : {}),
    signal: AbortSignal.timeout(o.timeout_ms),
  };
  let res: Response;
  try {
    res = await fetcher(restUrl(c, true), init);
  } catch (e) {
    const timedOut = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError";
    throw new RestToolError(
      c.server,
      c.tool,
      timedOut ? "timeout" : "http",
      `${c.server}.${c.tool}: ${timedOut ? "timed out" : scrubText(String((e as Error).message), secrets)}`,
    );
  }
  const declared = Number(res.headers.get("content-length") ?? "0");
  const tooLarge = () =>
    new RestToolError(
      c.server,
      c.tool,
      "too_large",
      `${c.server}: response over ${o.max_bytes} bytes`,
    );
  if (declared > o.max_bytes) throw tooLarge();
  if (!res.body) return { status: res.status, headers: res.headers, text: "" };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > o.max_bytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const ch of chunks) {
    body.set(ch, at);
    at += ch.byteLength;
  }
  return { status: res.status, headers: res.headers, text: new TextDecoder().decode(body) };
}

export const parseJsonOr = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};

/** Sends each server's calls to its adapter (production wiring). */
export class RoutingRestClient implements RestToolClient {
  readonly name = "rest-router";
  constructor(private readonly byServer: Record<string, RestToolClient>) {}
  private pick(server: string, tool: string) {
    const c = this.byServer[server];
    if (!c) throw new RestToolError(server, tool, "refused", `no REST adapter for ${server}`);
    return c;
  }
  call(c: RestCall, o: RestCallOptions) {
    return this.pick(c.server, c.tool).call(c, o);
  }
  toolSchema(server: string, tool: string, o: RestCallOptions) {
    return this.pick(server, tool).toolSchema(server, tool, o);
  }
}

export interface FakeRestTool {
  /** The endpoint's input schema as the provider publishes it (null: none, e.g. NeverBounce). */
  inputSchema: unknown;
  /** A recorded result, or a function of the call (query + body). */
  result:
    | unknown
    | ((args: { query: Record<string, string>; body: Record<string, unknown> | null }) => unknown);
  /** What the provider reports this call cost (USD), e.g. treg's X-Treg-Cost-Micro / 1e6. */
  cost_usd?: number | null;
  /** Throw this instead of answering (a refusal, a timeout, an over-cap 402). */
  error?: RestErrorReason;
  bytes?: number;
}

/**
 * Recorded fixtures: server → endpoint → schema + result. Records every call (header NAMES only, and
 * whether a secret query was present, never its value); never touches the network.
 */
export class FakeRestToolClient implements RestToolClient {
  readonly name = "fake-rest";
  calls: {
    server: string;
    tool: string;
    method: string;
    url: string;
    query: Record<string, string>;
    body: Record<string, unknown> | null;
    headers: string[];
    header_values: Record<string, string>;
    secret_query: string[];
  }[] = [];
  schemaReads = 0;
  constructor(
    public fixtures: Record<string, Record<string, FakeRestTool>> = {},
    /** Header names whose VALUES the fake may keep (non-secret: caps, idempotency keys, options). */
    private readonly visibleHeaders: string[] = [
      "X-Treg-Route-Max-Cost",
      "Idempotency-Key",
      "X-Treg-Route-Domain-Match",
      "X-Treg-Route-Strict-Filters",
      "X-Treg-Route-Waterfall",
      "X-Treg-Meta",
    ],
  ) {}

  async call(c: RestCall, o: RestCallOptions): Promise<RestResult> {
    const visible = new Set(this.visibleHeaders.map((h) => h.toLowerCase()));
    this.calls.push({
      server: c.server,
      tool: c.tool,
      method: c.method,
      url: restUrl(c, false),
      query: { ...c.query },
      body: c.body ? structuredClone(c.body) : null,
      headers: Object.keys(c.headers).sort(),
      header_values: Object.fromEntries(
        Object.entries(c.headers).filter(([k]) => visible.has(k.toLowerCase())),
      ),
      secret_query: Object.keys(c.secret_query ?? {}).sort(),
    });
    const t = this.fixtures[c.server]?.[c.tool];
    if (!t)
      throw new RestToolError(c.server, c.tool, "refused", `${c.server} has no endpoint ${c.tool}`);
    if ((t.bytes ?? 0) > o.max_bytes)
      throw new RestToolError(
        c.server,
        c.tool,
        "too_large",
        `${c.server}: response over ${o.max_bytes} bytes`,
      );
    if (t.error)
      throw new RestToolError(c.server, c.tool, t.error, `${c.server}.${c.tool}: ${t.error}`);
    const result =
      typeof t.result === "function"
        ? (
            t.result as (a: {
              query: Record<string, string>;
              body: Record<string, unknown> | null;
            }) => unknown
          )({ query: c.query, body: c.body })
        : t.result;
    return {
      result: structuredClone(result),
      untrusted: true,
      cost_usd: t.cost_usd ?? null,
      call_id: `fake-call-${this.calls.length}`,
    };
  }

  async toolSchema(server: string, tool: string) {
    this.schemaReads++;
    return structuredClone(this.fixtures[server]?.[tool]?.inputSchema ?? null);
  }
}
