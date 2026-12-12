// A minimal Worker that runs the REAL MCP adapter inside workerd (integrations I1 gate). The MCP server
// it calls is answered by the test's outboundService; nothing leaves the machine.
import { HttpMcpToolClient } from "@ae/ports/mcp-real";

export default {
  async fetch(): Promise<Response> {
    const c = new HttpMcpToolClient();
    const ref = {
      server: "exa",
      url: "https://mcp.test/mcp?tools=web_search_exa",
      headers: { "x-api-key": "k" },
    };
    const opts = { timeout_ms: 5000, max_bytes: 65536 };
    const schema = await c.toolSchema(ref, "web_search_exa", opts);
    const call = await c.callTool(ref, "web_search_exa", { query: "acme" }, opts);
    return Response.json({ schema, call });
  },
};
