import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.ts";
import { safeErrorLine } from "./safe-error.ts";

describe("review fix 10: the error handler logs a scrubbed line, never the error object", () => {
  afterEach(() => vi.restoreAllMocks());
  it("keys, bearer tokens, long hex, emails, query strings and token paths are removed", () => {
    const err = new Error(
      "call failed: Authorization: Bearer abcdefghijklmnop123456 key sk-ant-api03-ABCDEFGHIJKLMNOP for owner@example.com sig 0123456789abcdef0123456789abcdef",
    );
    const line = safeErrorLine(
      err,
      "POST",
      "https://x.example/claim/offer/AbCdEfGhIjKlMnOpQrStUvWxYz012345?t=secret",
    );
    expect(line).not.toMatch(
      /abcdefghijklmnop123456|sk-ant|owner@example\.com|0123456789abcdef0123|secret|AbCdEfGh/,
    );
    expect(line).toMatch(/^POST \/claim\/offer\/\[token\] failed: Error: call failed/);
    expect(line.length).toBeLessThan(600);
  });
  it("the app's onError logs only that line (a string), never the Error object", async () => {
    const logged: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      logged.push(a);
    });
    const app = createApp({
      runtime: "node",
      storage: () => {
        throw new Error("db down, token sk-live-ABCDEFGHIJKLMNOPQRSTU");
      },
    } as never);
    const r = await app.request("/api/health");
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: "internal_error" });
    expect(logged.length).toBeGreaterThan(0);
    for (const args of logged) for (const a of args) expect(typeof a).toBe("string");
    expect(JSON.stringify(logged)).not.toMatch(/sk-live-ABCDEFGH/);
  });
});
