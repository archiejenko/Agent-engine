import { type KeyRing, keyedModel } from "@ae/infra";
import {
  HttpWebFetcher,
  type ModelClient,
  NeverBounceClient,
  RoutingRestClient,
  TregClient,
  type WebFetcher,
} from "@ae/ports";
import { GeminiModelClient } from "@ae/ports/gemini";

/**
 * Outbound Phase 8 step 0 (Archie, 2026-12-07): the REAL treg, NeverBounce and Gemini clients, built for
 * the Worker (runtime-worker.ts). Building them makes no network call. They stay behind the existing
 * gates, which are not touched here:
 * - treg and NeverBounce are only ever called by the tool registry, which runs a tool live only when it
 *   is pinned, its source is connected, the business holds an approved allocation and the kill switches
 *   allow it; otherwise the call is a dry run and the client is never reached. Keys are injected by the
 *   registry on live calls only (rule 20), so no key is read here.
 * - Gemini is only asked for by the `origins` job, after it has checked the kill switches (global,
 *   icp_research, list_build). Its key is read when the client is asked for, not at start-up.
 * - The page fetcher is used by research (behind the same switches) and by enrichment (behind
 *   lead_enrich's switch).
 * `fetcher` exists so a test can prove that, with keys saved and the kill switches on, nothing goes out.
 */
export interface OutboundClients {
  rest: RoutingRestClient;
  /** A Gemini client for `model`, or null when GEMINI_API_KEY isn't saved. */
  gemini: (model: string) => Promise<ModelClient | null>;
  web: WebFetcher;
}

export function outboundClients(ring: KeyRing, fetcher: typeof fetch = fetch): OutboundClients {
  const treg = new TregClient(fetcher);
  return {
    rest: new RoutingRestClient({
      treg_maps: treg,
      treg_people: treg,
      neverbounce: new NeverBounceClient(fetcher),
    }),
    gemini: async (model) => {
      let key: string | null = null;
      try {
        key = (await ring.forTool(["GEMINI_API_KEY"])).keys.GEMINI_API_KEY ?? null;
      } catch {
        key = null;
      }
      return key
        ? keyedModel(
            new GeminiModelClient({ apiKey: key, model, fetch: fetcher }),
            ring,
            key,
            "GEMINI_API_KEY",
          )
        : null;
    },
    web: new HttpWebFetcher({
      userAgent: "EJTECH-verification-bot/1.0 (+https://ejtech.co.uk/bot)",
      fetch: fetcher,
    }),
  };
}
