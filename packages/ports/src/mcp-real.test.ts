import { describe, expect, it } from "vitest";
import { McpToolError } from "./mcp.ts";
import { HttpMcpToolClient } from "./mcp-real.ts";

/**
 * The real adapter (official @modelcontextprotocol/client) against an in-process fake MCP server that
 * speaks streamable HTTP with JSON responses. No network: the fake is the adapter's fetch.
 */
function fakeServer(o: { bigResult?: boolean; toolError?: boolean } = {}) {
  const seen: { method: string; rpc: string | null; headers: Record<string, string> }[] = [];
  const f = (async (_input: Request | string | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    seen.push({ method, rpc: body?.method ?? null, headers });
    if (method !== "POST") return new Response(null, { status: 200 });
    const json = (result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
        status: 200,
        headers: { "content-type": "application/json", "mcp-session-id": "sess-1" },
      });
    switch (body.method) {
      case "initialize":
        return json({
          protocolVersion: body.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1" },
        });
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "tools/list":
        return json({
          tools: [
            {
              name: "web_search_exa",
              description: "server's own words (never shown to anyone)",
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
            },
          ],
        });
      case "tools/call":
        if (o.toolError) return json({ isError: true, content: [{ type: "text", text: "nope" }] });
        return json({
          content: [
            {
              type: "text",
              text: o.bigResult
                ? "x".repeat(4096)
                : JSON.stringify({
                    results: [{ url: "https://acme.example/" }],
                    q: body.params.arguments.query,
                  }),
            },
          ],
        });
      default:
        return json({});
    }
  }) as typeof fetch;
  return { f, seen };
}

const ref = {
  server: "exa",
  url: "https://mcp.example.test/mcp?tools=web_search_exa",
  headers: { "x-api-key": "k-123" },
};
const opts = { timeout_ms: 5000, max_bytes: 2048 };

describe("HttpMcpToolClient (real adapter, fake server)", () => {
  it("calls one tool and returns its JSON, sending our headers and never opening a GET stream", async () => {
    const { f, seen } = fakeServer();
    const r = await new HttpMcpToolClient(f).callTool(
      ref,
      "web_search_exa",
      { query: "acme" },
      opts,
    );
    expect(r.untrusted).toBe(true);
    expect(r.result).toEqual({ results: [{ url: "https://acme.example/" }], q: "acme" });
    const posts = seen.filter((s) => s.method === "POST");
    expect(posts.map((s) => s.rpc)).toEqual(
      expect.arrayContaining(["initialize", "notifications/initialized", "tools/call"]),
    );
    expect(posts.every((s) => s.headers["x-api-key"] === "k-123")).toBe(true);
    expect(seen.some((s) => s.method === "GET")).toBe(false); // answered locally with 405
    expect(seen.some((s) => s.rpc === "tools/list")).toBe(false); // a call never lists tools
  });

  it("reads one tool's input schema", async () => {
    const { f } = fakeServer();
    const c = new HttpMcpToolClient(f);
    expect(await c.toolSchema(ref, "web_search_exa", opts)).toEqual({
      type: "object",
      properties: { query: { type: "string" } },
    });
    expect(await c.toolSchema(ref, "agent_run", opts)).toBeNull();
  });

  it("refuses a response over the size cap, and turns a tool error into McpToolError", async () => {
    await expect(
      new HttpMcpToolClient(fakeServer({ bigResult: true }).f).callTool(
        ref,
        "web_search_exa",
        { query: "a" },
        opts,
      ),
    ).rejects.toThrow(McpToolError);
    await expect(
      new HttpMcpToolClient(fakeServer({ toolError: true }).f).callTool(
        ref,
        "web_search_exa",
        { query: "a" },
        opts,
      ),
    ).rejects.toThrow(/failed: nope/);
  });
});
