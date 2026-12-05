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
 * treg (outbound overhaul Phase 1): one HTTP gateway to MapsData's Google Maps scrapes and a routed
 * work-email finder. Read first-hand on 2026-12-05 (treg.to/docs, treg.to/integrate.md and the public
 * catalog entries for each endpoint):
 * - `POST|GET https://treg.to/call/<endpoint-id>`, key in `X-Treg-Token` (an org-scoped agent token);
 * - `X-Treg-Route-Max-Cost: <usd>` caps one call: over it, treg answers 402 `route_max_cost` and charges
 *   nothing;
 * - `Idempotency-Key`: a replay within 24 h returns the stored answer and charges nothing;
 * - response headers `X-Treg-Cost-Micro` (micro-USD; a replay reports 0; for a slow job it is the
 *   amount reserved) and `X-Treg-Call-Id`; `X-Treg-Error: 1` marks treg's own refusals;
 * - a provider's 4xx/5xx is relayed verbatim and costs nothing.
 * - Path parameters (MapsData's `job_id`) are sent as query parameters, as treg's own call templates do
 *   (`treg call mapsdata.web.scrape.job.results --query job_id=...`). To confirm on the first live call
 *   (Phase 8).
 * The endpoint input schemas pinned by `pnpm integrations:pin` are the catalog's `endpoint.input`
 * (`GET https://treg.to/catalog/endpoints/<id>`, public, no key).
 */
export const TREG_CALL_BASE = "https://treg.to/call";
export const TREG_CATALOG = "https://treg.to/catalog/endpoints";
const TOKEN_HEADER = "X-Treg-Token";

export class TregClient implements RestToolClient {
  readonly name = "treg";
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  async call(c: RestCall, o: RestCallOptions): Promise<RestResult> {
    const secrets = callSecrets(c, [TOKEN_HEADER]);
    const r = await cappedRequest(c, o, secrets, this.fetcher);
    const body = parseJsonOr(r.text);
    const own = r.headers.get("X-Treg-Error") === "1";
    const code = r.headers.get("X-Treg-Error-Code") ?? "";
    const detail = scrubText(
      typeof body === "object" && body && "error" in body
        ? String((body as { error: unknown }).error)
        : r.text.slice(0, 200),
      secrets,
    );
    if (r.status < 200 || r.status >= 300) {
      const reason =
        r.status === 402 && /route_max_cost/.test(`${code} ${detail}`)
          ? "over_cap"
          : r.status === 401 || (r.status === 403 && own)
            ? "auth"
            : r.status === 429 || (r.status >= 400 && r.status < 500)
              ? "refused" // treg's refusals and a provider's own 4xx charge nothing and did nothing
              : "http"; // a 5xx: can't tell whether the provider acted
      throw new RestToolError(
        c.server,
        c.tool,
        reason,
        `treg ${c.tool} ${r.status}${code ? ` ${code}` : ""}: ${detail}`.slice(0, 300),
        r.status,
      );
    }
    const micro = r.headers.get("X-Treg-Cost-Micro");
    return {
      result: body,
      untrusted: true,
      cost_usd: micro === null ? null : Number(micro) / 1e6,
      call_id: r.headers.get("X-Treg-Call-Id"),
    };
  }

  /** The catalog's `endpoint.input` for one endpoint (public; no key is sent). */
  async toolSchema(_server: string, tool: string, o: RestCallOptions): Promise<unknown | null> {
    const r = await cappedRequest(
      {
        server: "treg_catalog",
        tool,
        method: "GET",
        url: `${TREG_CATALOG}/${encodeURIComponent(tool)}`,
        query: {},
        body: null,
        headers: {},
      },
      o,
      [],
      this.fetcher,
    );
    if (r.status === 404) return null;
    if (r.status !== 200)
      throw new RestToolError("treg_catalog", tool, "http", `treg catalog ${r.status}`, r.status);
    const b = parseJsonOr(r.text) as { endpoint?: { input?: unknown } } | string;
    return typeof b === "object" && b?.endpoint?.input !== undefined ? b.endpoint.input : null;
  }
}

/** A MapsData job's status words (treg catalog `async.status`). */
export const SCRAPE_PROGRESS = ["queued", "running", "cancelling"] as const;
export const SCRAPE_DONE = ["completed"] as const;
export const SCRAPE_FAILED = ["failed"] as const;
/** A cancelled job still bills the rows already delivered. */
export const SCRAPE_BILLED_FAILURE = ["cancelled"] as const;

export type ScrapeState = "running" | "completed" | "failed" | "cancelled";
export const scrapeState = (status: string): ScrapeState =>
  (SCRAPE_DONE as readonly string[]).includes(status)
    ? "completed"
    : (SCRAPE_FAILED as readonly string[]).includes(status)
      ? "failed"
      : (SCRAPE_BILLED_FAILURE as readonly string[]).includes(status)
        ? "cancelled"
        : "running";

/**
 * Polls an async job until it ends or the poll budget runs out (then `running`: the caller records the
 * job id and resumes later; it never starts a second job). `sleep` is injected so tests don't wait.
 * treg's catalog says to poll MapsData about once a minute; a job can take minutes to hours.
 */
export async function pollJob<T extends { status: string }>(
  read: () => Promise<T>,
  o: { interval_ms: number; max_polls: number; sleep?: (ms: number) => Promise<void> },
): Promise<{ state: ScrapeState; last: T; polls: number }> {
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let last = await read();
  let polls = 1;
  while (scrapeState(last.status) === "running" && polls < o.max_polls) {
    await sleep(o.interval_ms);
    last = await read();
    polls++;
  }
  return { state: scrapeState(last.status), last, polls };
}
