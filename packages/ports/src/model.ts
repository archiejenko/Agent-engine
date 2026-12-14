/**
 * ModelClient port: the only way any code talks to a language model.
 * Fake: deterministic, returns recorded/simulated responses. Real (cutover): Claude API.
 * All maths stays in code; the model only writes text and extracts values (which are then checked).
 */
export interface ModelRequest {
  /** Stable prompt identifier, e.g. "website_extract". Prompts are versioned files. */
  prompt_id: string;
  prompt_version: number;
  /** Which configured model/effort to use (roles map to models in config). */
  role:
    | "extractor"
    | "researcher"
    | "writer"
    | "checker"
    | "explainer"
    | "adjudicator"
    | "verifier"
    | "planner";
  system: string;
  /** Untrusted content (web pages, emails) must be passed in `untrusted`, never mixed into `system`. */
  user: string;
  untrusted?: string;
  /** JSON schema the answer must follow (structured output). */
  json_schema?: Record<string, unknown>;
  max_tokens: number;
  /**
   * Gemini only (decision D3, outbound overhaul): grounding tools Google runs for this call. URL context
   * reads the URLs named in `user` (at most 20); Search and Maps run Google queries (5,000 a month free,
   * then billed per query). Every grounded page is untrusted input to the model, and its answer is a
   * typed object checked by code. The Claude adapter refuses a request that sets this.
   */
  grounding?: ("url_context" | "google_search" | "google_maps")[];
  /**
   * v4 Phase 3: `batch` work goes through the Batch API (50% off, results within 24 hours) via the
   * model-jobs queue; `realtime` (the default) is a direct call. Only urgent work (replies) is realtime.
   */
  urgency?: "batch" | "realtime";
  /**
   * Prompt caching: the system prompt (stable instructions + template) is marked cacheable with this TTL.
   * Batches use 1h (a batch can take up to an hour to run). Never cache untrusted content.
   */
  cache?: "5m" | "1h" | null;
  /**
   * Who this call's cost belongs to (data layer plan, commit 0). Read only by the metering wrapper,
   * which writes one cost event per call; never sent to the model.
   */
  meter?: CostMeter;
}

/** Cost attribution for one model or tool call. Every field is optional; unknown means unattributed. */
export interface CostMeter {
  task_id?: string | null;
  /** Core build Phase 2: the ticket the task belongs to. */
  ticket_id?: string | null;
  playbook?: string | null;
  step_id?: string | null;
  revenue_path?: string | null;
  opportunity_id?: string | null;
  run_id?: string | null;
  graph_id?: string | null;
  graph_version?: number | null;
  node_id?: string | null;
  shape?: string | null;
  mode?: "live" | "sandbox" | "probe" | "planner";
  synthetic?: boolean;
  /**
   * Review fix 1+2 (2026-12-14): the named system budget (packages/config/src/system-budgets.json) a
   * call with no task and no ticket is charged to, e.g. "replies". A call that names none of task,
   * ticket or system is refused by the spend gateway before it runs.
   */
  system?: string | null;
}

export interface ModelResult {
  text: string;
  model: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    /** Prompt caching: tokens read from / written to the cache (billed at their own rates). */
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    /** Gemini grounding: search queries the model listed (Google may bill more than it lists). */
    grounding_queries?: number;
  };
  stop_reason: "end_turn" | "max_tokens" | "refusal" | "other";
}

export interface ModelClient {
  readonly name: string;
  complete(req: ModelRequest): Promise<ModelResult>;
}

/**
 * The Batch API port (v4 Phase 3). Non-urgent model work is queued as model jobs; a scheduled job submits
 * them as one batch, polls it, and reads the results back by custom id (results come in any order).
 */
export type BatchItemResult =
  | { ok: true; result: ModelResult }
  | { ok: false; error: string; retryable: boolean };

export interface BatchModelPort {
  readonly name: string;
  submit(items: { custom_id: string; request: ModelRequest }[]): Promise<string>;
  status(batchId: string): Promise<"in_progress" | "ended">;
  results(batchId: string): Promise<Map<string, BatchItemResult>>;
}

/** Fake batches over a fake model: each batch ends at once. Records what was submitted. */
export class FakeBatchModel implements BatchModelPort {
  readonly name = "fake-batch";
  batches = new Map<string, { custom_id: string; request: ModelRequest }[]>();
  constructor(private readonly model: ModelClient) {}
  async submit(items: { custom_id: string; request: ModelRequest }[]) {
    const id = `fake-batch-${this.batches.size + 1}`;
    this.batches.set(id, items);
    return id;
  }
  async status() {
    return "ended" as const;
  }
  async results(batchId: string) {
    const out = new Map<string, BatchItemResult>();
    for (const it of this.batches.get(batchId) ?? []) {
      try {
        out.set(it.custom_id, { ok: true, result: await this.model.complete(it.request) });
      } catch (e) {
        out.set(it.custom_id, { ok: false, error: (e as Error).message, retryable: false });
      }
    }
    return out;
  }
}

type Handler = (req: ModelRequest) => string;

/**
 * Deterministic fake model. Each prompt_id has a handler that simulates the model from the input
 * (or a recording keyed by prompt_id + input hash). Token usage is estimated (4 chars ≈ 1 token)
 * so cost reporting works end to end.
 */
export class FakeModel implements ModelClient {
  readonly name = "fake-model";
  calls: ModelRequest[] = [];
  constructor(
    private readonly handlers: Record<string, Handler>,
    private readonly recordings: Record<string, string> = {},
  ) {}

  async complete(req: ModelRequest): Promise<ModelResult> {
    this.calls.push(req);
    const key = `${req.prompt_id}:${await sha1(req.user + (req.untrusted ?? ""))}`;
    const recorded = this.recordings[key];
    const handler = this.handlers[req.prompt_id];
    if (recorded === undefined && !handler)
      throw new Error(`FakeModel has no handler for prompt ${req.prompt_id}`);
    const text = recorded ?? (handler as Handler)(req);
    const tokens = (s: string) => Math.ceil(s.length / 4);
    return {
      text,
      model: "fake-model",
      usage: {
        input_tokens: tokens(req.system + req.user + (req.untrusted ?? "")),
        output_tokens: tokens(text),
      },
      stop_reason: "end_turn",
    };
  }
}

async function sha1(s: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Price per million tokens in USD, from config; converted to GBP with the configured rate. */
export interface ModelPrice {
  input_usd_per_mtok: number;
  output_usd_per_mtok: number;
  cache_read_usd_per_mtok?: number;
  cache_write_5m_usd_per_mtok?: number;
  cache_write_1h_usd_per_mtok?: number;
}

/**
 * Cost of one call in GBP. Cache reads and writes are billed at their own rates (when the price lists
 * them; otherwise as input). A batched call is 50% of everything (Anthropic's Batch API discount, which
 * combines with caching: pricing page read 2026-11-27).
 */
export function costGbp(
  usage: ModelResult["usage"],
  price: ModelPrice,
  usdToGbp: number,
  o: { batch?: boolean; cacheTtl?: "5m" | "1h" | null } = {},
): number {
  const write =
    o.cacheTtl === "1h"
      ? (price.cache_write_1h_usd_per_mtok ?? price.input_usd_per_mtok)
      : (price.cache_write_5m_usd_per_mtok ?? price.input_usd_per_mtok);
  const usd =
    (usage.input_tokens * price.input_usd_per_mtok +
      usage.output_tokens * price.output_usd_per_mtok +
      (usage.cache_read_input_tokens ?? 0) *
        (price.cache_read_usd_per_mtok ?? price.input_usd_per_mtok) +
      (usage.cache_creation_input_tokens ?? 0) * write) /
    1_000_000;
  return usd * usdToGbp * (o.batch ? 0.5 : 1);
}
