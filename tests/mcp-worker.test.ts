import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Integrations I1 gate: the REAL MCP adapter (official @modelcontextprotocol/client) bundled by Wrangler
 * and run inside workerd, the Workers runtime, with nodejs_compat as in production. The MCP server is
 * answered here by outboundService; nothing leaves the machine.
 */
const API = join(import.meta.dirname, "..", "apps", "api");
let mf: Miniflare;
const seen: { method: string; rpc: string | null; key: string | null }[] = [];

beforeAll(async () => {
  const out = mkdtempSync(join(tmpdir(), "ae-mcp-worker-"));
  execFileSync(
    "pnpm",
    [
      "exec",
      "wrangler",
      "deploy",
      "../../tests/fixtures/mcp-worker.ts",
      "--dry-run",
      "--outdir",
      out,
      "--name",
      "mcp-test",
      "--compatibility-date",
      "2026-08-01",
      "--compatibility-flags",
      "nodejs_compat",
    ],
    { cwd: API, stdio: "pipe" },
  );
  const script = readdirSync(out).find((f) => f.endsWith(".js"));
  if (!script) throw new Error("wrangler produced no bundle");
  mf = new Miniflare({
    modules: [
      {
        type: "ESModule",
        path: "worker.js",
        contents: readFileSync(join(out, script), "utf8").replace(
          /\/\/# sourceMappingURL=.*$/m,
          "",
        ),
      },
    ],
    compatibilityDate: "2026-08-01",
    compatibilityFlags: ["nodejs_compat"],
    outboundService: async (req: Request) => {
      const body =
        req.method === "POST"
          ? ((await req.json()) as {
              id?: number;
              method: string;
              params?: { protocolVersion?: string; arguments?: { query?: string } };
            })
          : null;
      seen.push({
        method: req.method,
        rpc: body?.method ?? null,
        key: req.headers.get("x-api-key"),
      });
      if (!body) return new Response(null, { status: 405 });
      const json = (result: unknown) =>
        Response.json(
          { jsonrpc: "2.0", id: body.id, result },
          { headers: { "mcp-session-id": "s1" } },
        );
      if (body.method === "initialize")
        return json({
          protocolVersion: body.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1" },
        });
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/list")
        return json({
          tools: [
            {
              name: "web_search_exa",
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
            },
          ],
        });
      if (body.method === "tools/call")
        return json({
          content: [{ type: "text", text: JSON.stringify({ q: body.params?.arguments?.query }) }],
        });
      return json({});
    },
  });
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
});

describe("the real MCP adapter in workerd (I1 gate)", () => {
  it("reads a tool schema and calls the tool from inside a Worker", async () => {
    const res = await mf.dispatchFetch("https://worker.test/");
    expect(res.status).toBe(200);
    const r = (await res.json()) as {
      schema: unknown;
      call: { result: unknown; untrusted: boolean };
    };
    expect(r.schema).toEqual({ type: "object", properties: { query: { type: "string" } } });
    expect(r.call).toEqual({ result: { q: "acme" }, untrusted: true });
    expect(seen.filter((s) => s.method === "POST").every((s) => s.key === "k")).toBe(true);
    expect(seen.some((s) => s.method === "GET")).toBe(false);
  });
});
