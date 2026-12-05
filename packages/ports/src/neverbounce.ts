import {
  callSecrets,
  cappedRequest,
  parseJsonOr,
  type RestCall,
  type RestCallOptions,
  type RestResult,
  type RestToolClient,
  RestToolError,
  scrubText,
} from "./rest.ts";

/**
 * NeverBounce single verification (outbound overhaul Phase 1). Read first-hand on 2026-12-05
 * (developers.neverbounce.com/reference/single-check, /docs/verifying-an-email):
 * `GET https://api.neverbounce.com/v4.2/single/check?key=<key>&email=<email>[&timeout=<s>]` answers
 * `{status: "success", result, flags, suggested_correction, execution_time[, credits_info]}`, where
 * result is valid | invalid | disposable | catchall | unknown.
 *
 * The key can only go in the URL query. It arrives in `secret_query`, is added to the URL here only, and
 * is removed from every error message, so the URL with the key never reaches a log, a cache, an effect
 * or a cost event. The documented error statuses weren't in the pages read: any status other than
 * `success` is a refusal (the check didn't complete), and one that names auth or the key is treated as
 * a key failure. To confirm on the first live call (Phase 9).
 */
export const NEVERBOUNCE_API = "https://api.neverbounce.com/v4.2";
export const NEVERBOUNCE_RESULTS = [
  "valid",
  "invalid",
  "disposable",
  "catchall",
  "unknown",
] as const;
export type NeverBounceResult = (typeof NEVERBOUNCE_RESULTS)[number];

export class NeverBounceClient implements RestToolClient {
  readonly name = "neverbounce";
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  async call(c: RestCall, o: RestCallOptions): Promise<RestResult> {
    const secrets = callSecrets(c);
    const r = await cappedRequest(c, o, secrets, this.fetcher);
    const body = parseJsonOr(r.text) as { status?: unknown; message?: unknown } | string;
    if (r.status < 200 || r.status >= 300)
      throw new RestToolError(
        c.server,
        c.tool,
        r.status === 401 || r.status === 403 ? "auth" : r.status >= 500 ? "http" : "refused",
        `neverbounce ${r.status}: ${scrubText(r.text.slice(0, 200), secrets)}`,
        r.status,
      );
    if (typeof body !== "object" || body === null)
      throw new RestToolError(c.server, c.tool, "http", "neverbounce: answer isn't JSON");
    if (body.status !== "success") {
      const status = String(body.status ?? "unknown");
      const msg = scrubText(String(body.message ?? ""), secrets).slice(0, 200);
      throw new RestToolError(
        c.server,
        c.tool,
        /auth|key/i.test(`${status} ${msg}`) ? "auth" : "refused",
        `neverbounce ${status}: ${msg}`,
        r.status,
      );
    }
    return { result: body, untrusted: true, cost_usd: null, call_id: null };
  }

  /** NeverBounce publishes no machine-readable input schema (schema_source none). */
  async toolSchema(): Promise<null> {
    return null;
  }
}
