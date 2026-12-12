import { NodeContract, nodeRef } from "@ae/contracts";

/**
 * The catalogue of v4 core nodes (PLAN.md §3). Costs are the plan's estimates at models.json prices,
 * with the 50% Batch API discount where the node's model work is batched (§10). The compiler refuses a
 * graph that names a node missing from here; the eval runner runs `evals/<eval_set>/` for each.
 */
const f = (
  name: string,
  type: "string" | "number" | "boolean" | "json" | "list",
  description: string,
  untrusted = false,
) => ({ name, type, description, untrusted });

const RAW: unknown[] = [
  {
    node_id: "detect_signal",
    version: 1,
    description: "Computes a signal's value for a segment from verified facts at a point in time.",
    inputs: [
      f("signal_id", "string", "signal definition id"),
      f("entities", "list", "business ids in the segment"),
      f("as_of", "string", "point in time"),
    ],
    outputs: [f("signals", "list", "value + fact ids per entity")],
    uses_llm: false,
    llm_reason: null,
    urgency: "none",
    external: false,
    expected_cost_gbp: 0,
    failure_modes: ["bad_input", "below_min_confidence", "source_paused"],
    eval_set: "detect_signal",
  },
  {
    node_id: "resolve_entity",
    version: 1,
    description: "Matches a raw reference to one business deterministically, or quarantines it.",
    inputs: [
      f("raw_ref", "json", "name, address, domain, external ids"),
      f("market", "string", "UK|US"),
    ],
    outputs: [
      f("business_id", "string", "matched business, or empty"),
      f("method", "string", "how it matched"),
      f("status", "string", "matched | quarantined | new"),
    ],
    uses_llm: false,
    llm_reason: null,
    urgency: "none",
    external: false,
    expected_cost_gbp: 0,
    failure_modes: ["bad_input", "no_candidate", "ambiguous_quarantined"],
    eval_set: "resolve_entity",
  },
  {
    node_id: "resolve_adjudicate",
    version: 1,
    description:
      "Picks between quarantined candidates (≤5% of resolves), from structured candidate data only.",
    inputs: [f("candidates", "list", "structured candidate businesses")],
    outputs: [f("business_id", "string", "the chosen business, or empty for none")],
    uses_llm: true,
    llm_reason:
      "Two or more candidates within the score margin and no shared hard id: a judgement.",
    urgency: "batch",
    external: false,
    expected_cost_gbp: 0.003,
    failure_modes: ["bad_input", "model_error", "no_confident_match"],
    eval_set: "resolve_entity",
  },
  {
    node_id: "enrich",
    version: 1,
    description:
      "Fetches wanted fields through the source registry and writes claims in each source's own lane.",
    inputs: [f("business_id", "string", "business"), f("fields", "list", "wanted fields")],
    outputs: [f("claims", "list", "claim ids written, with their lanes")],
    uses_llm: true,
    llm_reason: "Only the website extractor (website_extract v2, evidence-span rule).",
    urgency: "batch",
    external: false,
    expected_cost_gbp: 0.015,
    failure_modes: [
      "bad_input",
      "source_down",
      "schema_drift",
      "value_not_in_evidence",
      "source_not_in_pack",
    ],
    eval_set: "enrich",
  },
  {
    node_id: "brief",
    version: 1,
    description:
      "Writes a short brief from verified facts; any sentence without a fact id is dropped.",
    inputs: [f("business_id", "string", "business"), f("fact_ids", "list", "verified fact ids")],
    outputs: [f("brief", "json", "sentences, each citing fact ids")],
    uses_llm: true,
    llm_reason: "Synthesising several facts into readable context is writing.",
    urgency: "batch",
    external: false,
    expected_cost_gbp: 0.019,
    failure_modes: ["bad_input", "no_usable_facts", "model_error", "all_sentences_dropped"],
    eval_set: "brief",
  },
  {
    node_id: "verify",
    version: 1,
    description:
      "Skeptical second pass: every claim in a text must match a cited fact, confirmed by code.",
    inputs: [
      f("text", "string", "outbound or brief text"),
      f("fact_ids", "list", "facts it may use"),
    ],
    outputs: [
      f("passed", "boolean", "all claims supported"),
      f("rejected", "list", "unsupported claims"),
    ],
    uses_llm: true,
    llm_reason: "Splitting text into claims; code then confirms each against its fact.",
    urgency: "batch",
    external: false,
    expected_cost_gbp: 0.007,
    failure_modes: ["bad_input", "unsupported_claim", "verifier_error"],
    eval_set: "verify",
  },
  {
    node_id: "write_message",
    version: 1,
    description:
      "Drafts one message from a brief, an offer and a channel template, citing fact ids.",
    inputs: [
      f("brief", "json", "the brief"),
      f("offer", "string", "the route's offer line"),
      f("template", "string", "channel template"),
      f("arm", "string", "experiment arm"),
    ],
    outputs: [f("draft", "json", "subject, body, fact ids")],
    uses_llm: true,
    llm_reason:
      "Writing. System prompt and template are prompt-cached; arms vary only the offer line.",
    urgency: "batch",
    external: false,
    expected_cost_gbp: 0.0055,
    failure_modes: ["bad_input", "copy_rules_failed", "model_error"],
    eval_set: "write_message",
  },
  {
    node_id: "comply",
    version: 1,
    description:
      "Applies the market pack's rules to a draft and recipient: allow or block, with reasons.",
    inputs: [f("draft", "json", "the draft"), f("recipient", "json", "contact and business")],
    outputs: [f("allow", "boolean", "allowed"), f("blocked_by", "list", "rule ids")],
    uses_llm: false,
    llm_reason: null,
    urgency: "none",
    external: false,
    expected_cost_gbp: 0,
    failure_modes: ["bad_input", "blocked", "unknown_recipient_type"],
    eval_set: "comply",
  },
  {
    node_id: "send",
    version: 1,
    description:
      "Sends one allowed draft through the registry's send_email (operator only, recorded first, never repeated).",
    inputs: [f("draft", "json", "allowed draft"), f("touch", "json", "touch and inbox")],
    outputs: [
      f("touch_id", "string", "the touch"),
      f("sent", "boolean", "sent (false in dry run)"),
    ],
    uses_llm: false,
    llm_reason: null,
    urgency: "none",
    external: true,
    expected_cost_gbp: 0.001,
    failure_modes: [
      "bad_input",
      "suppressed_at_send",
      "outcome_unknown",
      "breaker_tripped",
      "blocked",
      "named_without_lia",
    ],
    eval_set: "send",
  },
  {
    node_id: "handle_reply",
    version: 1,
    description:
      "Classifies an inbound reply by rules first, the model only when no rule matched; routes it.",
    inputs: [f("message", "json", "inbound message", true)],
    outputs: [f("class", "string", "reply class"), f("route", "string", "what happens next")],
    uses_llm: true,
    llm_reason: "Only when no rule matched (~30%); the model sees the message as untrusted data.",
    urgency: "realtime",
    external: false,
    expected_cost_gbp: 0.004,
    failure_modes: ["bad_input", "low_confidence", "model_error"],
    eval_set: "handle_reply",
  },
  {
    node_id: "answer_reply",
    version: 1,
    description:
      "Answers a question in a reply from the business's verified facts only (every sentence cites a fact), or hands it to Archie; pricing questions never reach the model.",
    inputs: [
      f("business_id", "string", "the business"),
      f("question", "json", "subject and body of the reply", true),
      f("as_of", "string", "point in time for the facts"),
    ],
    outputs: [
      f("action", "string", "answer | to_archie"),
      f("sentences", "json", "cited sentences (answer only)"),
    ],
    uses_llm: true,
    llm_reason:
      "Wording an answer from verified facts; code drops it unless every sentence cites a fact. Real-time: a person is waiting.",
    urgency: "realtime",
    external: false,
    expected_cost_gbp: 0.01,
    failure_modes: ["model_error"],
    eval_set: "answer_reply",
  },
  {
    node_id: "measure",
    version: 1,
    description: "Stage metrics for an opportunity over a window, synthetic and holdout excluded.",
    inputs: [f("opportunity_id", "string", "opportunity"), f("window", "json", "from and to")],
    outputs: [
      f("metrics", "json", "sends, replies, positive, paid, CAC, margin with 95% intervals"),
    ],
    uses_llm: false,
    llm_reason: null,
    urgency: "none",
    external: false,
    expected_cost_gbp: 0,
    failure_modes: ["bad_input", "no_data"],
    eval_set: "measure",
  },
  {
    // Outbound Phase 2 (PLAN-outbound.md §3). Pays a provider (treg → MapsData) through the tool
    // registry's budget and effect record, but sends nothing: not `external` in the send sense.
    node_id: "map_cell",
    version: 1,
    description:
      "Maps one Market Map cell (region × Maps category): one paid scrape, parsed strictly, placed, resolved and counted.",
    inputs: [f("cell_id", "string", "market cell id, e.g. UK:E08000001:plumber")],
    outputs: [
      f("measurement", "json", "rows, with-email, densities, match rate, offer fit, cost"),
      f("stats", "json", "kept, closed, out of area, unplaced, matched, contacts", true),
    ],
    uses_llm: false,
    llm_reason: null,
    urgency: "none",
    external: false,
    expected_cost_gbp: 0.3,
    failure_modes: ["bad_input", "over_budget", "schema_drift", "source_down"],
    eval_set: "map_cell",
    tools: [
      "maps_scrape_validate",
      "maps_scrape_start",
      "maps_scrape_status",
      "maps_scrape_results",
    ],
  },
  {
    // Outbound Phase 3 (PLAN-outbound.md §9). Proposes; never allocates. Allocation happens only when
    // Archie approves the plan card through /api/decisions/:id/decide.
    node_id: "plan_generate",
    version: 1,
    description:
      "Ranks mapped cells × ready offers by expected margin and proposes campaigns as one plan card; allocates nothing.",
    inputs: [f("now", "string", "plan time (ISO)")],
    outputs: [
      f("plan", "json", "campaigns with cells, allocation, costs, expected ranges, stage gate"),
      f("decision", "json", "the outbound_plan card, safe default reject", true),
    ],
    uses_llm: false,
    llm_reason: null,
    urgency: "none",
    external: false,
    expected_cost_gbp: 0,
    failure_modes: ["bad_input", "no_data"],
    eval_set: "plan_generate",
  },
  {
    // Outbound Phase 4 (PLAN-outbound.md §4.2; Gemini, decision D3). Reads one offer page through Google's
    // URL context; stores ICP hypotheses. No registry tool: it can't act.
    node_id: "icp_research",
    version: 1,
    description:
      "Reads one offer URL (URL context + Search grounding) and proposes up to 10 ICPs with page quotes, TAM and a campaign draft.",
    inputs: [f("url", "string", "the offer page (https)")],
    outputs: [
      f("offer", "json", "summary, proof and pricing, each with quotes found on the page", true),
      f("icps", "json", "hypothesis segments with TAM and a campaign draft", true),
    ],
    uses_llm: true,
    llm_reason:
      "Reading an offer page and naming its buyers is judgement; quotes not on the page are dropped by code.",
    urgency: "realtime",
    external: false,
    expected_cost_gbp: 0.25,
    failure_modes: ["bad_input", "over_budget", "source_down", "model_error"],
    eval_set: "icp_research",
  },
  {
    // Outbound Phase 4 (PLAN-outbound.md §4.2; Gemini Flash, decision D3). Names candidates only;
    // resolution is deterministic and nothing is allocated.
    node_id: "list_build",
    version: 1,
    description:
      "Names up to 25 businesses that fit one ICP (Search + Maps grounding); each is resolved by rules and recorded with origin icp.",
    inputs: [f("segment_id", "string", "an ICP (hypothesis segment)")],
    outputs: [
      f("resolved", "json", "business ids, how each was matched, quarantined close calls", true),
    ],
    uses_llm: true,
    llm_reason:
      "Finding named businesses for a profile needs search; matching them is done by rules.",
    urgency: "batch",
    external: false,
    expected_cost_gbp: 0.006,
    failure_modes: ["bad_input", "model_error"],
    eval_set: "list_build",
  },
  {
    // Outbound Phase 5 (PLAN-outbound.md §6, §8). Paid per business: the registry checks the allocation.
    node_id: "contacts_find",
    version: 1,
    description:
      "Finds who to write to: Companies House directors → treg's people finder on the business's own domain → the listed business email; routes UK non-corporate or unmatched businesses to a letter or held.",
    inputs: [
      f("business_id", "string", "an allocated business"),
      f("opportunity_id", "string", "its campaign"),
    ],
    outputs: [
      f("route", "string", "email | sme_letter | held"),
      f("chosen", "json", "the address to verify, or null", true),
    ],
    uses_llm: false,
    llm_reason: null,
    urgency: "none",
    external: false,
    expected_cost_gbp: 0.005,
    failure_modes: ["bad_input", "not_allocated"],
    eval_set: "contacts_find",
    tools: ["people_email_find"],
  },
  {
    node_id: "verify_email",
    version: 1,
    description:
      "Checks one address with NeverBounce. Only valid is sendable; catch-all and unknown are held and counted.",
    inputs: [
      f("business_id", "string", "an allocated business"),
      f("opportunity_id", "string", "its campaign"),
      f("contact_id", "string", "the address to check"),
    ],
    outputs: [
      f("result", "string", "valid | invalid | disposable | catchall | unknown", true),
      f("sendable", "boolean", "true only for valid"),
    ],
    uses_llm: false,
    llm_reason: null,
    urgency: "none",
    external: false,
    expected_cost_gbp: 0.0063,
    failure_modes: ["bad_input", "not_allocated"],
    eval_set: "verify_email",
    tools: ["verify_email"],
  },
  {
    // Runs only after verify + the comply pre-check (both re-read from storage inside the node).
    node_id: "report",
    version: 1,
    description:
      "What we found about one business for its offer, from held data and its own home page; refuses before a valid address and a passed comply pre-check.",
    inputs: [
      f("business_id", "string", "an allocated business"),
      f("opportunity_id", "string", "its campaign"),
      f("offer_id", "string", "a fulfilment-ready offer"),
      f("contact_id", "string", "a verified-valid address"),
    ],
    outputs: [f("findings", "json", "keyed findings with their sources")],
    uses_llm: false,
    llm_reason: null,
    urgency: "none",
    external: false,
    expected_cost_gbp: 0.012,
    failure_modes: [
      "bad_input",
      "not_allocated",
      "not_verified",
      "comply_precheck",
      "offer_not_ready",
      "not_available",
    ],
    eval_set: "report",
  },
  {
    node_id: "next_best_offer",
    version: 1,
    description:
      "Scores every offer from a business's signals and picks the best fulfilment-ready one; one offer per contact window.",
    inputs: [f("business_id", "string", "a business")],
    outputs: [
      f("scores", "json", "each offer's score, readiness and triggers"),
      f("pick", "string", "the offer to send, or null", true),
    ],
    uses_llm: false,
    llm_reason: null,
    urgency: "none",
    external: false,
    expected_cost_gbp: 0,
    failure_modes: ["bad_input"],
    eval_set: "next_best_offer",
  },
];

export const NODE_CATALOGUE: NodeContract[] = RAW.map((r) => NodeContract.parse(r));

export const nodeByRef = (ref: string) => NODE_CATALOGUE.find((c) => nodeRef(c) === ref) ?? null;

/** The deterministic nodes: they never receive a model port (PLAN.md §10, Phase 3 gate). */
export const DETERMINISTIC_NODES = NODE_CATALOGUE.filter((c) => !c.uses_llm).map((c) => c.node_id);
