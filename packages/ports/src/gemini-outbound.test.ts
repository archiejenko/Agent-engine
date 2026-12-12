import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { messageParams } from "./anthropic.ts";
import { GEMINI_API, GeminiBatchModel, geminiRequestBody, geminiResult } from "./gemini.ts";
import type { ModelRequest } from "./model.ts";

/**
 * Outbound overhaul Phase 1 (decision D3): Gemini for icp_research and list_build only, behind the
 * ModelClient port. Grounding tools go to Google; Claude refuses them. Fixtures are shaped from Google's
 * docs (packages/ports/fixtures/gemini/), never live.
 */
const FIX = join(import.meta.dirname, "../fixtures/gemini");
const fx = (f: string) =>
  (JSON.parse(readFileSync(join(FIX, f), "utf8")) as { body: Record<string, unknown> }).body;

const req = (o: Partial<ModelRequest> = {}): ModelRequest => ({
  prompt_id: "icp_research",
  prompt_version: 1,
  role: "researcher",
  system: "Summarise the offer at the URL. Quote evidence.",
  user: "URL: https://offer.example/",
  max_tokens: 8000,
  ...o,
});

describe("Gemini grounding (icp_research, list_build)", () => {
  it("passes: grounding tools are sent with the generateContent names, once each", () => {
    const body = geminiRequestBody(
      req({ grounding: ["url_context", "google_search", "url_context"] }),
    );
    expect(body.tools).toEqual([{ url_context: {} }, { google_search: {} }]);
    expect(geminiRequestBody(req()).tools).toBeUndefined(); // off unless asked
  });

  it("the grounding query count comes back in usage (Google may bill more than it lists)", () => {
    const r = geminiResult(
      "gemini-4-carbon",
      fx("generate-grounded.json") as Parameters<typeof geminiResult>[1],
    );
    expect(r.usage).toEqual({ input_tokens: 24000, output_tokens: 8000, grounding_queries: 2 });
    expect(r.stop_reason).toBe("end_turn");
  });

  it("fails: Claude refuses a grounded request (grounding is Gemini only)", () => {
    expect(() =>
      messageParams(req({ grounding: ["google_search"] }), {
        model: "claude-sonnet-5-5",
        effort: "low",
      } as never),
    ).toThrow(/Gemini only/);
  });
});

describe("Gemini batch adapter (list_build in batches, half price)", () => {
  it("submits inline requests keyed by custom id, polls, and reads results back by key", async () => {
    const sent: { url: string; method: string; body: unknown; key: string | null }[] = [];
    let state: "submitted" | "done" = "submitted";
    const f = (async (url: string, init: RequestInit) => {
      sent.push({
        url: String(url),
        method: init.method ?? "GET",
        body: init.body ? JSON.parse(String(init.body)) : null,
        key: new Headers(init.headers).get("x-goog-api-key"),
      });
      if ((init.method ?? "GET") === "POST")
        return new Response(JSON.stringify(fx("batch-submit.json")));
      return new Response(
        JSON.stringify(
          state === "done"
            ? fx("batch-done.json")
            : { name: "batches/fixture123", metadata: { state: "BATCH_STATE_RUNNING" } },
        ),
      );
    }) as unknown as typeof fetch;
    const b = new GeminiBatchModel({
      apiKey: "planted-gemini-key",
      model: "gemini-3.8-flash",
      fetch: f,
    });
    const id = await b.submit([
      { custom_id: "lb-1", request: req({ prompt_id: "list_build", grounding: ["google_maps"] }) },
      { custom_id: "lb-2", request: req({ prompt_id: "list_build" }) },
    ]);
    expect(id).toBe("batches/fixture123");
    expect(sent[0]?.url).toBe(`${GEMINI_API}/models/gemini-3.8-flash:batchGenerateContent`);
    const first = sent[0];
    if (!first) throw new Error("nothing sent");
    const reqs = (first.body as { batch: { input_config: { requests: { requests: unknown[] } } } })
      .batch.input_config.requests.requests as {
      request: { tools?: unknown };
      metadata: unknown;
    }[];
    expect(reqs.map((r) => r.metadata)).toEqual([{ key: "lb-1" }, { key: "lb-2" }]);
    expect(reqs[0]?.request.tools).toEqual([{ google_maps: {} }]);
    // The key travels in the header only, never the URL.
    expect(sent.every((s) => s.key === "planted-gemini-key" && !s.url.includes("planted"))).toBe(
      true,
    );
    expect(await b.status(id)).toBe("in_progress");
    state = "done";
    expect(await b.status(id)).toBe("ended");
    const out = await b.results(id);
    expect(out.get("lb-1")).toMatchObject({ ok: true, result: { text: '{"companies":[]}' } });
    expect(out.get("lb-2")).toMatchObject({ ok: false, error: "quota" });
  });

  it("fails: an answer without a batch name is refused", async () => {
    const f = (async () => new Response(JSON.stringify({}))) as unknown as typeof fetch;
    const b = new GeminiBatchModel({ apiKey: "k", model: "gemini-3.8-flash", fetch: f });
    await expect(b.submit([{ custom_id: "a", request: req() }])).rejects.toThrow(/no batch name/);
  });
});
