import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  cappedFetch,
  type McpCallOptions,
  type McpServerRef,
  type McpToolClient,
  McpToolError,
  toolResultToJson,
} from "./mcp.ts";

/**
 * The REAL MCP adapter (integrations I1): the official `@modelcontextprotocol/client` 2.3.1 over
 * streamable HTTP, one connection per call (connect → one request → close). Chosen over the Agents
 * SDK's `addMcpServer`, which needs a Durable Object and exposes every tool a server offers
 * (brain/build-reports/integrations-plan.md §1.1). Not run live in the build session: no keys there.
 *
 * Every request goes through `cappedFetch` (timeout, size cap, no server-to-client stream). Headers carry
 * the injected key; they're passed only to the transport and never logged or returned.
 */
export class HttpMcpToolClient implements McpToolClient {
  readonly name = "mcp-http";
  constructor(private readonly inner: typeof fetch = fetch) {}

  private async session<T>(
    ref: McpServerRef,
    o: McpCallOptions,
    fn: (c: Client) => Promise<T>,
  ): Promise<T> {
    const transport = new StreamableHTTPClientTransport(new URL(ref.url), {
      requestInit: { headers: ref.headers },
      fetch: cappedFetch(ref.server, o, this.inner),
    });
    const client = new Client({ name: "engine-mcp-client", version: "1.0.0" });
    try {
      await client.connect(transport, { timeout: o.timeout_ms });
      return await fn(client);
    } catch (e) {
      if (e instanceof McpToolError) throw e;
      const msg = (e as Error).message ?? String(e);
      throw new McpToolError(
        ref.server,
        "*",
        /timeout|timed out|abort/i.test(msg) ? "timeout" : "http",
        `${ref.server}: ${msg.slice(0, 300)}`,
      );
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  async callTool(
    ref: McpServerRef,
    tool: string,
    args: Record<string, unknown>,
    o: McpCallOptions,
  ) {
    const raw = await this.session(ref, o, (c) =>
      c.callTool({ name: tool, arguments: args }, { timeout: o.timeout_ms }),
    );
    return { result: toolResultToJson(ref.server, tool, raw), untrusted: true as const };
  }

  async toolSchema(ref: McpServerRef, tool: string, o: McpCallOptions) {
    const list = await this.session(ref, o, (c) => c.listTools());
    return list.tools.find((t) => t.name === tool)?.inputSchema ?? null;
  }
}
