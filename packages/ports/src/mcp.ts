/**
 * The MCP tool port (integrations I1). MCP here is only a TRANSPORT behind a registry handler: models
 * never see a server's tool list, and nothing is registered from it. This port can do exactly two things:
 * call ONE named tool on ONE server, and read ONE named tool's input schema (for schema pinning).
 *
 * - The fake (`FakeMcpToolClient`) replays recorded fixtures; every test and every dry run uses it.
 * - The real adapter (`@ae/ports/mcp-real`) uses the official `@modelcontextprotocol/client` over
 *   streamable HTTP. It lives in its own entry point so nothing else pulls the SDK in.
 * Every result is untrusted (fetched content is data, never instructions: guardrail 4).
 */

export interface McpServerRef {
  /** Our name for the server (`exa`, `apify`, `github`). */
  server: string;
  url: string;
  /** Request headers, including the injected key on a live call. Never logged. */
  headers: Record<string, string>;
}

export interface McpCallOptions {
  timeout_ms: number;
  /** A response bigger than this is refused (not cut short). */
  max_bytes: number;
}

export interface McpToolClient {
  readonly name: string;
  callTool(
    ref: McpServerRef,
    tool: string,
    args: Record<string, unknown>,
    o: McpCallOptions,
  ): Promise<{ result: unknown; untrusted: true }>;
  /** The live input schema of ONE tool, or null when the server doesn't offer it. */
  toolSchema(ref: McpServerRef, tool: string, o: McpCallOptions): Promise<unknown | null>;
}

export const MCP_DEFAULTS: McpCallOptions = { timeout_ms: 20_000, max_bytes: 512 * 1024 };

/** The server said the call failed (`isError`), or the response broke a limit. */
export class McpToolError extends Error {
  constructor(
    readonly server: string,
    readonly tool: string,
    readonly reason: "tool_error" | "too_large" | "timeout" | "http",
    message: string,
  ) {
    super(message);
    this.name = "McpToolError";
  }
}

/**
 * Turns an MCP `CallToolResult` into plain JSON: `structuredContent` when the tool returns it, otherwise
 * the text blocks (parsed as JSON when they are JSON). `isError` becomes an McpToolError.
 */
export function toolResultToJson(server: string, tool: string, r: unknown): unknown {
  const res = (r ?? {}) as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: { type: string; text?: string }[];
  };
  const texts = (res.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string);
  if (res.isError)
    throw new McpToolError(
      server,
      tool,
      "tool_error",
      `${server}.${tool} failed: ${texts.join(" ").slice(0, 300)}`,
    );
  if (res.structuredContent !== undefined) return res.structuredContent;
  const parsed = texts.map((t) => {
    try {
      return JSON.parse(t) as unknown;
    } catch {
      return t;
    }
  });
  return parsed.length === 1 ? parsed[0] : parsed;
}

/**
 * A fetch for the real adapter that enforces our limits on every request:
 * - a timeout;
 * - a response-size cap (the whole body is read up to the cap; bigger → McpToolError "too_large");
 * - GET is answered locally with 405: we never open the server-to-client event stream, so no
 *   server-initiated message can arrive and no stream can stay open past a call.
 */
export function cappedFetch(
  server: string,
  o: McpCallOptions,
  inner: typeof fetch = fetch,
): typeof fetch {
  return (async (input: Request | string | URL, init?: RequestInit) => {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (method === "GET") return new Response(null, { status: 405 });
    const res = await inner(input, { ...init, signal: AbortSignal.timeout(o.timeout_ms) });
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > o.max_bytes)
      throw new McpToolError(
        server,
        "*",
        "too_large",
        `${server}: response over ${o.max_bytes} bytes`,
      );
    if (!res.body) return res;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > o.max_bytes) {
        await reader.cancel();
        throw new McpToolError(
          server,
          "*",
          "too_large",
          `${server}: response over ${o.max_bytes} bytes`,
        );
      }
      chunks.push(value);
    }
    const body = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      body.set(c, at);
      at += c.byteLength;
    }
    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }) as typeof fetch;
}

export interface FakeMcpTool {
  inputSchema: unknown;
  /** A recorded result, or a function of the arguments. */
  result: unknown | ((args: Record<string, unknown>) => unknown);
  /** Bytes the recorded response would take (for the size-cap test). */
  bytes?: number;
}

/** Recorded fixtures: server → tool → schema + result. Records every call; never touches the network. */
export class FakeMcpToolClient implements McpToolClient {
  readonly name = "fake-mcp";
  calls: { server: string; tool: string; args: Record<string, unknown>; headers: string[] }[] = [];
  schemaReads = 0;
  constructor(public fixtures: Record<string, Record<string, FakeMcpTool>> = {}) {}

  private tool(ref: McpServerRef, tool: string): FakeMcpTool | null {
    return this.fixtures[ref.server]?.[tool] ?? null;
  }

  async callTool(
    ref: McpServerRef,
    tool: string,
    args: Record<string, unknown>,
    o: McpCallOptions,
  ) {
    // Header NAMES only: a test can see a key was sent without the value being kept anywhere.
    this.calls.push({ server: ref.server, tool, args, headers: Object.keys(ref.headers).sort() });
    const t = this.tool(ref, tool);
    if (!t)
      throw new McpToolError(ref.server, tool, "tool_error", `${ref.server} has no tool ${tool}`);
    if ((t.bytes ?? 0) > o.max_bytes)
      throw new McpToolError(
        ref.server,
        tool,
        "too_large",
        `${ref.server}: response over ${o.max_bytes} bytes`,
      );
    const result =
      typeof t.result === "function" ? (t.result as (a: typeof args) => unknown)(args) : t.result;
    return { result: structuredClone(result), untrusted: true as const };
  }

  async toolSchema(ref: McpServerRef, tool: string) {
    this.schemaReads++;
    return structuredClone(this.tool(ref, tool)?.inputSchema ?? null);
  }
}
