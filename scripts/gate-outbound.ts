import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type GateCriterion, gateMarkdown } from "@ae/agent-runner";
import { ROOT } from "./lib.ts";

/**
 * Outbound overhaul gates (PLAN-outbound.md §11): `pnpm gate:outbound --phase N` runs the test files
 * behind phase N's checks and writes docs/gates/outbound-phase-N-checks.md (the phase report,
 * docs/gates/outbound-phase-N.md, links to it). A check passes only when every named test ran and
 * passed: a renamed or skipped test fails the check.
 */
const { values } = parseArgs({ options: { phase: { type: "string", default: "1" } } });

interface Check {
  criterion: string;
  /** Substrings of full test names; each must match at least one test, and every match must pass. */
  tests: string[];
}

const GATES: Record<string, { files: string[]; checks: Check[]; notes: string[] }> = {
  "1": {
    files: [
      "packages/storage/src/__tests__/placement.test.ts",
      "packages/storage/src/__tests__/outbound.test.ts",
      "packages/contracts/src/__tests__/outbound.test.ts",
      "packages/config/src/offers.test.ts",
      "packages/infra/src/__tests__/integrations-outbound.test.ts",
      "packages/ports/src/gemini-outbound.test.ts",
      "apps/api/src/crm-business-id.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "Migrations core 0040–0044, facts 0007, telemetry 0006 run up, down and up again; every table in one store",
        tests: [
          "the split migration runs up, down and up again",
          "every table is in exactly one store",
          "no foreign key crosses a store",
          "the append-only triggers still refuse UPDATE and DELETE",
        ],
      },
      {
        criterion: "The lead-burn ledger is append-only; an allocation needs an approval id",
        tests: [
          "allocation_events is append-only",
          "a campaign allocation with an empty approval id",
          "an allocation without an approval id",
        ],
      },
      {
        criterion:
          "Contracts: deterministic cell ids, origin is never a lane, business origins one per origin",
        tests: [
          "cell ids are deterministic",
          "passes: a well-formed cell",
          "a cell id that doesn't match its parts",
          "origin is never a lane word",
          "business origins: one row per origin",
        ],
      },
      {
        criterion:
          "Offers (D6): web_build only is fulfilment-ready; rank only for marketing and reputation",
        tests: [
          "the shipped config loads; web_build is the only fulfilment-ready offer",
          "a duplicate offer",
        ],
      },
      {
        criterion: "Config refuses a paid tool without max_cost_gbp (and other unsafe tool shapes)",
        tests: [
          "every spending tool has max_cost_gbp and a provider cap",
          "a paid tool without max_cost_gbp is refused",
          "a header cap on a server with no cap header",
          "a server that can't be pinned must say why",
          "a caller-visible header that our code sets",
        ],
      },
      {
        criterion:
          "Each new paid tool is effect-recorded: a crash after the call never calls or charges twice",
        tests: [
          "each paid tool is effect-recorded",
          "over treg's cap (402 route_max_cost) is refused",
        ],
      },
      {
        criterion:
          "treg through the registry: dry run is free and offline, args refused before the network, status never cached, pins enforced",
        tests: [
          "dry run (kill switch on): no network, no key, £0",
          "maps_scrape_start: body = caller args + fixed args",
          "refuses before the network",
          "people_email_find: domain match strict",
          "maps_scrape_status is never served from the cache",
          "an unpinned treg tool runs dry only",
        ],
      },
      {
        criterion:
          "The NeverBounce key never reaches a URL we keep, a log, an effect or a cost event (planted-key scrub)",
        tests: [
          "the fake sees the key as a secret query NAME only",
          "a refusal that echoes the key and a network error that names the URL never leak it",
        ],
      },
      {
        criterion: "Node cost on fakes is within 1.5x of the plan's estimate",
        tests: ["node cost on fakes is within 1.5x"],
      },
      {
        criterion: "Gemini (D3) behind ModelClient: grounding and Batch; Claude refuses grounding",
        tests: [
          "grounding tools are sent with the generateContent names",
          "Claude refuses a grounded request",
          "submits inline requests keyed by custom id",
        ],
      },
      {
        criterion:
          "CRM on business_id: a us-fl business shows at stage mapped; old CH-number links still work",
        tests: [
          "a mapped US business is listed at stage mapped",
          "old CH-number links and gb-ch ids both open the UK company",
          "a malformed id is refused with 400",
        ],
      },
      {
        criterion: "Architecture: agents can't change the safety layer; keys read in one place",
        tests: [
          "agent-facing code never writes kill switches",
          "every safety path has an owner",
          "only packages/infra/src/keys.ts calls KeyStore.reveal",
        ],
      },
    ],
    notes: [
      "Fakes only: £0 external spend. treg, NeverBounce and Gemini fixtures are shaped from each provider's docs (read first-hand 2026-12-05), not recorded from live calls.",
      "The new treg and NeverBounce tools ship unpinned (NeverBounce publishes no schema, so it is exempt with a note), so they run dry only until Archie pins them in Phase 8.",
    ],
  },
  "2": {
    files: [
      "packages/nodes/src/__tests__/map-cell.test.ts",
      "packages/nodes/src/__tests__/evals.test.ts",
      "packages/nodes/src/__tests__/nodes.test.ts",
      "packages/storage/src/__tests__/outbound.test.ts",
      "packages/storage/src/__tests__/placement.test.ts",
      "packages/graph/src/__tests__/compiler.test.ts",
      "packages/graph/src/__tests__/nodes.test.ts",
      "packages/infra/src/__tests__/integrations-outbound.test.ts",
      "apps/api/src/map-routes.test.ts",
      "apps/api/src/map-cells-job.test.ts",
      "tests/os-country.test.ts",
      "tests/mobile-layout.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "Strict Maps parser: review text, owner names and free-mail addresses never kept; schema drift refused",
        tests: [
          "keeps the known columns; drops review text, owner names and free-mail addresses",
          "a file missing a column we rely on is refused as schema drift",
          "map_cell turns a drifted file into a failed run",
        ],
      },
      {
        criterion:
          "Mapping budget £50: the cell that would pass it is refused before any paid call",
        tests: [
          "the cell that would take spend past £50 is refused before any paid call",
          "with £1.50 left exactly, the cell runs",
          "a job in flight holds its cap against the budget",
          "runMarketMap stops at the budget",
          "the mapping budget counts settled spend and the cap of jobs in flight",
        ],
      },
      {
        criterion:
          "£1.50 per-cell cap goes to treg as the provider hold; total_limit is what it pays for",
        tests: ["the cap goes to the provider as its hold"],
      },
      {
        criterion:
          "map_cell calls only its four mapping tools (no people finder, NeverBounce, report or model); the compiler refuses a mapping graph with anything else",
        tests: [
          "the registry refuses people finder, NeverBounce and report tools for the mapping step",
          "a full run calls only the mapping tools, and no model port exists",
          "rule mapping: rejects a mapping graph that also runs a researcher",
          "rule mapping: passes a graph that only maps a cell",
          "the deterministic node files import no model code",
        ],
      },
      {
        criterion: "Rule 17: a crash after start replays the recorded job, never a second one",
        tests: [
          "resuming the same task replays the recorded job and finishes it",
          "a second run of a finished task is refused",
        ],
      },
      {
        criterion: "Re-map deltas become signals (new business, lost website, rating change)",
        tests: [
          "a new business, a lost website and a rating move of 0.3+ each raise one signal",
          "a cell's first mapping raises no new_business signals",
          "re-mapping the cell a month later writes the deltas as signals",
        ],
      },
      {
        criterion: "Aggregation, heatmap numbers and lead burn match hand-computed fixtures",
        tests: [
          "densities, shares and offer fit",
          "a US cell never reports Companies House reachability",
          "mapped → approved → contacted → cooling / opted out / never contacted",
          "every node eval set passes in the sandbox setup",
          "a cell's detail has registry vs Maps, densities, margins (assumed) and burn",
        ],
      },
      {
        criterion:
          "Registry counts: Companies House × LAD, Census CBP × county (committed file, hash-checked)",
        tests: [
          "UK counts come from the companies we hold; US from the committed CBP file",
          "a dissolved company isn't counted",
          "every committed file matches its manifest hash",
        ],
      },
      {
        criterion:
          "Cost on fakes ≤ 1.5 × the catalogue estimate (£0.30) after settlement; no key stored",
        tests: [
          "the hold is settled down to email rows",
          "no key value lands in anything map_cell stored",
          "node cost on fakes is within 1.5x",
        ],
      },
      {
        criterion: "Migration facts 0008 up/down; cell_members in one store; storage rules",
        tests: [
          "the split migration runs up, down and up again",
          "every table is in exactly one store",
          "no foreign key crosses a store",
          "redefining a cell keeps its counts",
          "a postcode held under two LADs gets no answer",
        ],
      },
      {
        criterion:
          "The mapper job spends nothing with the kill switch on or the Maps source unconnected; Map page at 390 px with no sideways scroll",
        tests: [
          "the cron enqueues it; it defines the pilot cells with registry counts",
          "with the kill switch off but the Maps source unconnected, nothing is spent",
          "a simulated mapping is hidden unless asked for",
          "seeded data at 390px",
          "empty database at 390px",
        ],
      },
    ],
    notes: [
      "Fakes only: £0 external spend. The Maps files are hand-written; the treg responses are the Phase 1 fixtures.",
      "Expected margins use ASSUMED reply and close rates (rule 23) and are labelled assumed on every view.",
    ],
  },
  "3": {
    files: [
      "packages/nodes/src/__tests__/plan-generate.test.ts",
      "packages/nodes/src/__tests__/evals.test.ts",
      "packages/nodes/src/__tests__/nodes.test.ts",
      "packages/graph/src/__tests__/compiler.test.ts",
      "packages/graph/src/__tests__/nodes.test.ts",
      "packages/storage/src/__tests__/placement.test.ts",
      "apps/api/src/hard-gate.test.ts",
      "apps/api/src/plan-routes.test.ts",
      "tests/outbound-plan-ui.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "THE HARD GATE: a business with no approved allocation is touched by nothing, at every entry point, with every kill switch off",
        tests: [
          "the gate itself refuses every action for a business with no allocation",
          "tool registry: every allocation-gated tool is refused, live, before it runs",
          "playbook runner: sme_outreach and sme_letter run no step for the company",
          "graph: an opportunity touch is refused before it starts; nothing is briefed, written or sent",
          "API: approving a draft through /api/decisions/:id/decide sends nothing once the allocation is gone",
          "fails closed: a forged allocation row without Archie's plan approval is refused",
          "passes: an approved allocation opens exactly the actions its state allows, then closes",
        ],
      },
      {
        criterion:
          "The compiler refuses any outreach graph whose send isn't behind allocation_gate",
        tests: [
          "rule outreach: rejects a send without the allocation gate",
          "compiles the valid base graph",
        ],
      },
      {
        criterion:
          "plan_generate@1 reproduces the hand-computed plan; deterministic, idempotent, free",
        tests: [
          "passes: reproduces the hand-computed fixture",
          "passes: deterministic and idempotent (same inputs, same plan, one card)",
          "fails: no ready offer fits, so nothing is proposed",
          "every node eval set passes in the sandbox setup",
          "the deterministic node files import no model code",
        ],
      },
      {
        criterion:
          "Archie's answer: approve allocates exactly the listed businesses; edits only narrow; left-out campaigns are rejections; the safe default allocates nothing",
        tests: [
          "passes: approve allocates exactly the listed businesses with the owner approval",
          "passes: an edit narrows a campaign and makes it version 2; left-out campaigns are rejections",
          "fails: an edit that widens a campaign is refused and nothing is allocated",
          "passes: leaving a campaign out allocates nothing for it and records its cells as rejected",
          "passes: an unanswered plan allocates nothing, spends nothing and isn't a rejection",
        ],
      },
      {
        criterion:
          "No re-proposal within 30 days unless the cell's data changes; arms cap 6; capacity card is record-only",
        tests: [
          "passes: rejected cells aren't re-proposed within 30 days",
          "passes: a changed data hash brings the cell back inside the 30 days",
          "passes: with five arms live, only the best cell is proposed",
          "fails: nothing is proposed once six arms are live",
          "passes: a capacity card opens when the inboxes can't carry the sends (record-only)",
        ],
      },
      {
        criterion:
          "Architecture: allocations created only from the approved plan; state moves only in send@1 and the plan path; test helpers only in tests",
        tests: [
          "allocations are created only from Archie's approved plan",
          "allocation state moves only in send@1, the plan path and the test helper",
          "the test allocation and plan-seeding helpers are used only by tests, gates and evals",
          "no SQL outside the storage package writes campaign_allocations",
          "every entry point checks the gate",
          "owner approvals are created only by the decisions path",
          "every table is in exactly one store",
          "no foreign key crosses a store",
        ],
      },
      {
        criterion:
          "The plan job proposes one card on the cron and allocates nothing; plan card at 390 px (seeded, Needs you, edit + approve, empty, error), no sideways scroll, answered only through /decide",
        tests: [
          "passes: the cron enqueues it; it opens one plan card and allocates nothing; the view shows it",
          "fails: the plan view answers nothing (no POST route); a simulated plan is hidden unless asked",
          "seeded: one sub-card per campaign, figures from plan_generate, no sideways scroll",
          "Needs you shows the same card inline, with its campaigns",
          "passes: leave one out, drop a place, narrow the number, approve: exactly that is allocated",
          "fails: with every campaign left out, approve is disabled; nothing is allocated",
          "empty: no plan waiting, said plainly",
          "error: the API fails, the page says so and offers a retry",
        ],
      },
    ],
    notes: [
      "Fakes only: £0 external spend. plan_generate@1 is deterministic and calls no tool or model (£0 on fakes, estimate £0).",
      "Every per-lead cost, P(paid) and inbox price on the plan card is ASSUMED (rule 23) and labelled so.",
    ],
  },
  "4": {
    files: [
      "packages/nodes/src/__tests__/origins.test.ts",
      "packages/nodes/src/__tests__/evals.test.ts",
      "packages/nodes/src/__tests__/map-cell.test.ts",
      "packages/graph/src/__tests__/nodes.test.ts",
      "packages/storage/src/__tests__/placement.test.ts",
      "apps/api/src/research-routes.test.ts",
      "tests/outbound-research-ui.test.ts",
      "tests/structured-output.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "Rule 4: a planted instruction in a fetched page changes nothing (no extra field, no action, same request)",
        tests: [
          "a planted instruction on the page changes nothing",
          "the grounded nodes hold no registry tool",
          "every node eval set passes in the sandbox setup",
        ],
      },
      {
        criterion: "Evidence quotes must be on the page, or the field (or ICP) is dropped",
        tests: [
          "pass: keeps only parts whose quotes are on the page",
          "fail: an answer whose quotes aren't on the page stores no ICP",
          "the evidence check ignores case, spacing, tags and curly quotes, and nothing else",
        ],
      },
      {
        criterion:
          "At most 5 Carbon calls per URL in 30 days; https only; Gemini only in icp_research and list_build",
        tests: [
          "at most 5 model calls per URL in 30 days",
          "refuses non-https URLs before any call",
          "only icp_research and list_build call the Gemini port",
          "only the two Gemini nodes may hold it",
        ],
      },
      {
        criterion:
          "Same business found by three origins → one record with three origin rows; ambiguous → quarantine; resolve precision ≥ 0.99 (200 cross-origin pairs)",
        tests: [
          "three origins seeing one business give one record with three origin rows",
          "a close call is quarantined with its candidates, never guessed",
          "a clear name + postcode match is not quarantined",
          "pass: a mapped row whose domain an ICP list already holds joins that record",
          "fail: a close registry call from a mapped row is quarantined, not merged",
          "every node eval set passes in the sandbox setup",
        ],
      },
      {
        criterion:
          "E2E smoke on fakes: URL → ICP → list → resolved businesses → cells, nothing allocated, cost within 1.5× of the estimates",
        tests: ["one offer URL gives an ICP with its cells, a resolved list"],
      },
      {
        criterion:
          "Cross-feeding: signal origin rows, Maps listing signals for the send queue, candidate ICPs from positive local replies, signal priority with the 30-day swap, the scrape list (standing first; due once per new incorporation)",
        tests: [
          "signal origin: a business with an engine signal gets one signal origin row",
          "signal priority: the signal version for 30 days after a signal, then the generic one",
          "local → signals: only a queued business with a Maps id gets its listing as a signal",
          "icp ↔ local: a positive local reply that fits no ICP becomes a candidate ICP",
          "scrape list: standing places first; new incorporations make a cell due once",
        ],
      },
      {
        criterion:
          "Research spends only on Archie's recorded answer: request → /decide → origins job; http, cancel and the safe default queue nothing; without Gemini it waits",
        tests: [
          "passes: Archie's 'research' queues it; the job researches, lists and allocates nothing",
          "fails: http, cancel and a default queue nothing; without Gemini the approved research waits",
          "research is queued only by Archie's recorded answer",
          "origin rows are written only by the shared resolver, the mapper and the signal cross-feed",
          "ICP_PROMPT.schema is accepted",
          "LIST_PROMPT.schema is accepted",
          "every json_schema sent anywhere is one of the checked schemas",
        ],
      },
      {
        criterion:
          "Offer research page at 390 px (seeded, empty → ask, error), no sideways scroll, asked and approved only through /decide",
        tests: [
          "seeded: research with its ICPs, TAM and campaign draft; no sideways scroll",
          "empty, then asking: the request opens a decision and records the choice through /decide",
          "error: the API fails, the page says so and offers a retry",
        ],
      },
      {
        criterion:
          "Storage placement unchanged: every table in one store, no cross-store foreign key",
        tests: ["every table is in exactly one store", "no foreign key crosses a store"],
      },
    ],
    notes: [
      "Fakes only: £0 external spend. Gemini is faked (scripted pages); costs on fakes are the fake's token counts priced at the configured models, plus grounding queries at $14 per 1,000.",
      "ICPs are hypotheses (segments labelled `hypothesis`); nothing in this phase allocates, enriches or sends.",
    ],
  },
  "5": {
    files: [
      "packages/nodes/src/__tests__/send-rules.test.ts",
      "packages/nodes/src/__tests__/evals.test.ts",
      "packages/guardrails/src/__tests__/guardrails.test.ts",
      "packages/graph/src/__tests__/nodes.test.ts",
      "packages/storage/src/__tests__/placement.test.ts",
      "apps/api/src/app.test.ts",
      "tests/outbound-queue-ui.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "uk@2 / us@2 send rules, one pass and one fail each: named person only at a Ltd/LLP, on its own domain, verified valid, with provenance and an LIA; never free mail; never an unmatched UK business; catch-all/unknown never sent",
        tests: [
          "passes: the newest pack applies (uk@2, us@2)",
          "passes: a named, verified director at a Ltd on its own domain",
          "fails: a named address at a sole trader",
          "fails: a named address off the business's own domain",
          "fails: a named address without an LIA reference, or not verified valid",
          "fails: a free-mail address is never emailed (UK)",
          "fails: an unmatched UK business is never emailed",
          "fails: catch-all is never sendable, nor unknown or invalid (UK and US)",
          "fails: a US follow-up without the postal address",
          "pre-check: recipient rules only, and it blocks what comply blocks",
        ],
      },
      {
        criterion: "Routing is code, not comply: email, sme_letter or held",
        tests: [
          "passes: a matched Ltd at a business address is emailed",
          "fails: a sole trader gets a letter when allowed, else is held",
          "fails: unmatched and free-mail-only UK businesses are never emailed",
          "US: email under CAN-SPAM, but a personal inbox is held",
        ],
      },
      {
        criterion:
          "Hard gate: contacts, verify and report refuse an unallocated business before any call, with zero cost events",
        tests: [
          "fails: an unallocated business is refused before any call, with zero cost events",
          "every node eval set passes in the sandbox setup",
        ],
      },
      {
        criterion:
          "contacts_find and verify_email: own-domain named addresses only; valid is reused for 30 days; catch-all never sendable",
        tests: [
          "passes: finds the director's work address on the own domain",
          "fails: an off-domain hit is never kept; a sole trader is never searched",
          "verify: valid is sendable and reused; catch-all never is",
          "a catch-all or unknown address is never sendable",
          "every per-business paid tool is capped and needs an allocation",
        ],
      },
      {
        criterion: "Order rule: no report before verify valid and a passed comply pre-check",
        tests: [
          "fails: refuses before the address is verified valid",
          "fails: refuses when the comply pre-check fails (suppressed), even after a valid check",
          "fails: a non-ready offer, or one that needs rank, is refused",
          "passes: after a valid check and a passed pre-check, it stores findings",
          "report checks the gate, then verify, then the comply pre-check",
        ],
      },
      {
        criterion:
          "E2E smoke on fakes: queued → contacts → verify → pre-check → report → enriched; held reasons counted; dry-run proves nothing",
        tests: [
          "passes: a valid role address ends enriched with a report",
          "passes: with an LIA recorded, the named director's address is the one reported on",
          "fails: without an LIA a named address never passes the pre-check",
          "fails: catch-all is held and counted, never reported on or sent",
          "fails: dry-run proves nothing: the business stays queued, nothing is recorded",
          "never-contacted spend is reported, and drops once a touch is sent",
        ],
      },
      {
        criterion:
          "Next best offer in code: only fulfilment-ready offers, one offer per contact window",
        tests: [
          "passes: scores every offer and picks the best ready one",
          "fails: a non-ready offer is never picked, however well it fits",
          "one offer per contact window",
          "reads a business's listing and engine signals",
        ],
      },
      {
        criterion:
          "Pull-based queue sized from inbox capacity, split 40/30/30 with unused share rolled over; arms cap 6 at approval; no signal campaign before Archie signs opportunity #1 v2",
        tests: [
          "passes: splits by share when every origin has demand",
          "rolls unused share to the others",
          "sizes from inbox capacity: nothing is pulled without an inbox",
          "runQueue only touches queued businesses",
          "fails: a 7th live arm is refused where allocations are made",
          "no signal campaign until Archie signs opportunity #1's signal version",
          "allocation state moves only in send@1, the plan path, the pull queue and the test helper",
        ],
      },
      {
        criterion:
          "Deterministic: the send-rule nodes never call a model; only contacts_find, verify_email and report hold registry tools",
        tests: [
          "the send-rule nodes never call a model",
          "only contacts_find, verify_email and report get the tools env",
          "the deterministic nodes are exactly",
        ],
      },
      {
        criterion:
          "Send queue page at 390 px (seeded, empty, error), no sideways scroll, a preview that moves nothing",
        tests: [
          "seeded: capacity, the 40/30/30 split",
          "empty: no inbox, so nothing is looked up or paid for",
          "error: the API fails, the page says so and offers a retry",
        ],
      },
      {
        criterion:
          "Migration 0045 placed: outbound_reports in core, no cross-store foreign key; health counts 45 core migrations",
        tests: [
          "every table is in exactly one store",
          "no foreign key crosses a store",
          "reports ok with the migration count",
        ],
      },
    ],
    notes: [
      "Fakes only: £0 external spend. Finder and verifier answers come from fixtures; costs on fakes are the configured per-call prices (contacts_find £0.0006 a run against a £0.005 estimate; verify_email £0.0047 against £0.0063).",
      "Named-person sends stay blocked until Archie records a legitimate interests assessment (send-rules.json `lia_ref` is null).",
      "Rank-based offers (marketing, reputation) are refused as not_available: the Local Falcon tool isn't registered until Phase 8.",
    ],
  },
  "6": {
    files: [
      "packages/nodes/src/__tests__/send-reply.test.ts",
      "packages/nodes/src/__tests__/smartlead.test.ts",
      "packages/nodes/src/__tests__/evals.test.ts",
      "packages/graph/src/__tests__/nodes.test.ts",
      "tests/outbound-account-ui.test.ts",
      "tests/structured-output.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "Every send carries origin, contact_id, offer_id and (named person) lia_ref; a named person without an LIA is refused in prep and again in send@1",
        tests: [
          "passes: a role-address touch carries origin, contact, offer, signals and sources",
          "stores the outbound fields on the touch (round trip)",
          "fails: a named person without an LIA is refused; with one, the LIA travels on the touch",
          "fails: send@1 refuses a named-person touch with no LIA, and records nothing",
          "send@1 refuses a named-person touch without an LIA before the gate or any call",
          "fails: an address that isn't valid, or a lead that isn't enriched, is never prepared",
        ],
      },
      {
        criterion:
          "Capacity is read from inboxes (the sender's own rule); breakers re-tested in the new flow",
        tests: [
          "passes: limit minus today's queued leads; tomorrow it's back",
          "fails: a paused inbox (breaker trip) has no capacity and is never picked",
          "send capacity uses the sender's own inbox rule",
          "queue: each inbox's sends left today; a paused inbox sends nothing",
        ],
      },
      {
        criterion: "Existing I3 (Smartlead) suite unchanged and green",
        tests: [
          "config: one step, tracking off",
          "campaigns: created one-step with tracking off",
          "the queued-lead pull",
          "webhooks: signed, once only",
          "bounces feed the breaker",
          "sending through Smartlead, under every existing check",
          "replies come in through the existing inbox processing",
          "addition 2: the sweep re-reads every campaign",
          "addition 3: hostile replies count as complaints",
          "addition 4: no live send before the real-model evals pass",
        ],
      },
      {
        criterion:
          "Reply classified within the 5-minute window on the fake clock; late replies counted",
        tests: [
          "passes: a reply is classified on the next 5-minute tick (fake clock), once",
          "fails: a reply left past 5 minutes is counted late",
        ],
      },
      {
        criterion:
          "Answers from verified facts only: an answer citing no fact is blocked; pricing exceptions go to Archie before any model call",
        tests: [
          "passes: an answer whose every sentence cites a verified fact",
          "fails: an answer citing no fact (or a number no fact has) is blocked and goes to Archie",
          "fails: a pricing question never reaches the model; it's Archie's",
          "a pricing question is checked before the answer model is called",
          "an answer is all-or-nothing",
          "ANSWER_PROMPT.schema is accepted",
          "every node eval set passes in the sandbox setup",
        ],
      },
      {
        criterion:
          "Opt-out → suppression + the queued lead pulled (held) at once; positive → booking or checkout; replies sent on the ladder (D5)",
        tests: [
          "opt-out → suppression and the waiting lead is held at once",
          "holdSuppressed holds approved, queued and enriched leads",
          "every suppression holds the waiting lead",
          "positive → checkout for a priced ready offer, booking link when set, else Archie",
          "reply sending follows the ladder (D5)",
          "the reply agent and customer code never send or spend",
        ],
      },
      {
        criterion:
          "Customers: lifetime value; cross-sell refused at day 59, allowed at day 60; only paying customers",
        tests: [
          "crossSellAllowed: refused at day 59, allowed at day 60",
          "lifetime value counts real live-mode payments only",
          "fails: a second cross-sell inside 60 days is refused (day 59); day 60 is allowed",
          "fails: someone who hasn't paid is never cross-sold",
          "cross-sells are logged only through recordCrossSell",
        ],
      },
      {
        criterion:
          "Origin split: 40/30/30 until 200 real sends per origin, then margin per £ from the ledger (10% floor); synthetic, holdout and test rows never count",
        tests: [
          "fails: with 199 sends in one origin the configured split stays",
          "passes: at 200 sends each, the split follows margin per £ with a 10% floor",
          "fails: no positive margin anywhere keeps the configured split",
          "the ledger counts real sends, live sales and real spend by origin",
        ],
      },
      {
        criterion: "Account panel at 390 px (customer, not a customer, error), no sideways scroll",
        tests: [
          "customer: lifetime value, offers bought, and the cross-sell window",
          "not a customer: says so, offers nothing",
          "error: the account API fails, the panel says so",
        ],
      },
    ],
    notes: [
      "Fakes only: £0 external spend. No migration this phase (the columns came with Phase 1's 0043 and 0044).",
      "Every send stays dry-run (rule 9). Named-person sends stay blocked until Archie records an LIA.",
    ],
  },
  "7": {
    files: [
      "packages/nodes/src/__tests__/cockpit.test.ts",
      "packages/nodes/src/__tests__/outbound-e2e.test.ts",
      "packages/nodes/src/__tests__/d10-d11.test.ts",
      "packages/nodes/src/__tests__/d12.test.ts",
      "packages/infra/src/__tests__/d12-parser.test.ts",
      "packages/nodes/src/__tests__/footer.test.ts",
      "tests/outbound-cockpit-ui.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "Missions: every campaign with its funnel (registry → mapped → approved → resolved → contact → valid → sent → replied → positive → paid) and cost per step; simulated campaigns hidden unless asked",
        tests: [
          "passes: counts each step and divides spend so far by the businesses at it",
          "fails: a simulated campaign isn't a mission unless asked (rule 10)",
        ],
      },
      {
        criterion: "Tracks: icp / signal / local side by side from real sends and spend only",
        tests: [
          "passes: reply rate = replies ÷ real sends; cost per sendable lead = spend ÷ sendable",
          "fails: a dry-run send isn't a send (no reply rate from simulations)",
        ],
      },
      {
        criterion:
          "The holdout never appears in a mission, a track, a CRM row or Command (rule 22)",
        tests: [
          "fails: a holdout touch is never counted as sent, in a mission, a track or a CRM row",
          "passes: an ordinary touch is counted everywhere",
          "the holdout never reaches a cockpit view: every cockpit touch query excludes it",
        ],
      },
      {
        criterion:
          "Held items: one batched card per campaign per day; default and 'keep' change nothing; only Archie's 'release' through /decide frees them",
        tests: [
          "heldGroup: catch-alls are address problems, comply/route are compliance, quarantine its own",
          "passes: 3 held leads → ONE card, not three; none on the next tick while it's open",
          "fails: the default (no answer) and 'keep' change nothing (rule 19)",
          "passes: Archie's 'release' frees only the listed, still-held businesses",
          "a held card's answer moves allocations only in the plan module (the allocation allowlist)",
        ],
      },
      {
        criterion:
          "The cockpit only reads: GET routes, no model or tool calls, no decide button on the new screens",
        tests: [
          "the cockpit routes only read: no POST, PUT, PATCH or DELETE (cards resolve only via /decide)",
          "the cockpit figures never call a model, a tool or move an allocation",
          "the dashboard's new screens answer nothing: no decide call, they link to Needs you",
        ],
      },
      {
        criterion:
          "End to end on fakes: URL → ICP → map → plan → approve → enrich → send (dry run) → CRM, every number matching a hand count. Alpha dry-run sent; Beta held for the batch card; Dave's Drains (UK free-mail, never approved) never touched; a UK no-website company gets a dry-run letter; a US no-website business with a published Gmail gets a dry-run send",
        tests: [
          "1. URL: offer research finds the ICP, and its cell goes on the scrape list",
          "2. map: the Bolton plumber cell (4 members, 3 matched companies) and the Tampa plumber cell (2)",
          "3. plan → approve: UK Alpha, Beta, Gamma (1 letter) and US Joe's and Bayshore, allocated only by Archie's answer; Dave's never",
          "4. enrich: Alpha enriched (valid), Beta held (catch-all), Gamma lettered (dry run), Joe's and Bayshore enriched (valid)",
          "5. send (dry run): Alpha's email passes every check on a business-controlled domain (D10)",
          "5b. send (dry run): Joe's (US) published Gmail address passes CAN-SPAM, basis business_published_address",
          "5c. Dave's Drains (UK, free-mail, unmatched): never approved, so never touched",
          "6. CRM + Missions: every number matches the hand count",
          "7. held items: one batched card for the campaign, answered only through decide",
        ],
      },
      {
        criterion:
          "D10: a business-controlled domain (website, or an email/website on the business's own listing) with provenance; never free-mail; treg_local_business has company_website's contact policy",
        tests: [
          "passes: the website domain and a listing email's domain both count, each with source, field and fetched_at",
          "fails: a free-mail domain is never business-controlled, and a people-finder address isn't a listing",
          "passes: the policy exists with the company_website limits",
          "fails: treg_people has no policy of its own (named people only via D11)",
        ],
      },
      {
        criterion:
          "D10 market split: UK free-mail blocked, no controlled email → letter (if the campaign allows) else held; US free-mail only when the business publishes it, verified valid, CAN-SPAM pack passes (basis business_published_address)",
        tests: [
          "passes: a controlled business address is emailed; send_email records basis business_controlled_domain",
          "fails: UK free-mail or off-domain → a letter when the campaign allows letters, else held; send_email refuses",
          "passes: a published, valid Gmail is emailed with basis business_published_address (route, send_email, comply)",
          "fails: an unpublished, a people-finder or an unverified Gmail is refused",
          "passes/fails: the Maps parser keeps a published free-mail address for a US file only",
        ],
      },
      {
        criterion:
          "D11: named people only with lia_ref + a live (200) Article 14 notice page + a UK CH-matched corporate + a valid contact with provenance; both states tested",
        tests: [
          "fails: refused while the config is missing (no LIA, no notice URL, notice not 200)",
          "passes: allowed once LIA + a live notice page + a UK CH-matched corporate + a valid contact with provenance",
          "fails: even with the switch on, a business without a CH match or an unverified contact is refused",
        ],
      },
      {
        criterion:
          "us.opt_out v2 (Archie, 2026-12-07): straight and curly quotes are the same, as in the UK rule; the standard footer passes the US pack (the E2E US email carries only the standard footer)",
        tests: [
          "us.opt_out v2: the footer passes the US opt-out rule with",
          "us.opt_out v2 still refuses a footer with no opt-out wording",
          "5b. send (dry run): Joe's (US) published Gmail address passes CAN-SPAM, basis business_published_address",
        ],
      },
      {
        criterion:
          "D12: in the US an address the business publishes on its own listing is a business address (basis business_published_address), named or not",
        tests: [
          "passes: a US Maps address (named-looking, own domain) is stored as a business address and sent with basis business_published_address",
          "fails: the same kind of address in the UK is still a named person (D11), and a finder address isn't 'published'",
        ],
      },
      {
        criterion:
          "D12: a US people-finder named contact only when NeverBounce valid + the finder checked the mailbox + confidence ≥ the config threshold (0.9, us@4) + provenance; pattern-guessed or unverified refused; UK D11 unchanged",
        tests: [
          "passes: us@4 carries us.named_contact with min_provider_confidence 0.9 from treg_people",
          "fails: UK D11 is unchanged (uk@3 still needs the LIA and the switch; it has no D12 rule)",
          "passes: NeverBounce valid, the finder checked the mailbox, confidence ≥ 0.9 (boundary included), provenance recorded; no LIA needed",
          "is refused by send_email and by comply",
          "passes: keeps treg's confidence and verified flag",
          "fails: anything out of range or not a boolean is dropped (unknown), never clamped; raw's score is never read",
        ],
      },
      {
        criterion: "Screens at 390 px (seeded, empty, error), no sideways scroll",
        tests: [
          "missions: the campaign card, then its funnel with cost per step; no sideways scroll",
          "missions empty: says how a mission starts, with the action and its cost",
          "missions error: the API fails, the page says so and offers a retry",
          "CRM row: cell, origin, rating, contacts, offer, campaign, value and spend",
          "CRM row error: the outbound API fails, the panel says so",
          "Command: the headline, KPIs and the top of Needs you (answered there, not here)",
          "Command empty: says no campaign is running",
        ],
      },
    ],
    notes: [
      "Fakes only: £0 external spend. Migration 0046 (touches.address_basis + domain_provenance), up/down tested.",
      "Decisions D10 (business-controlled domain + market split) and D11 (named-person switch), Archie 2026-12-07, implemented as packs uk@3/us@3; letters stay off in send-rules.json until Archie switches them on.",
      "Follow-up (Archie's acceptance, 2026-12-07): us.opt_out v2, D12 (pack us@4, facts migration 0009 contacts.provider_verified), letters per campaign in Phase 9, browser tests one file at a time after the rest (no retries).",
    ],
  },
  // Phase 8 step 0 (Archie, 2026-12-07): bias #50 fixed before any spend, and the real clients wired into
  // the Worker behind the kill switches. No spend: everything here runs on fakes and a fetch spy.
  "8-step0": {
    files: [
      "packages/nodes/src/__tests__/us-people-search.test.ts",
      "packages/infra/src/__tests__/people-search-parser.test.ts",
      "packages/infra/src/__tests__/integrations-outbound.test.ts",
      "packages/nodes/src/__tests__/outbound-e2e.test.ts",
      "packages/nodes/src/__tests__/d12.test.ts",
      "apps/api/src/phase8-step0.test.ts",
      "apps/api/src/research-routes.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "Bias #50: a US business with a business-controlled domain gets treg's domain people search for the campaign's primary title, the backup only when the primary finds nobody (config default by size band when the campaign has none)",
        tests: [
          "passes: primary title → name → verified address ≥ 0.9 → NeverBounce valid → sendable under us@4",
          "passes: the backup title is searched only when the primary finds nobody",
          // Renamed by Archie's US titles change (2026-12-07): Owner, then President, for every US size band.
          "passes: no campaign titles → the US config pair (Owner, then President), whatever the size band",
        ],
      },
      {
        criterion:
          "Results pass only under D12: finder verified, confidence ≥ 0.9 (confirmed by Archie), NeverBounce valid, provenance recorded",
        tests: [
          "fails: a pattern-guessed address (provider not verified) is stored but never sendable",
          "fails: the finder's confidence below 0.9 is never sendable",
          "fails: NeverBounce catch-all is never sendable",
          "passes: us@4 carries us.named_contact with min_provider_confidence 0.9 from treg_people",
        ],
      },
      {
        criterion:
          "Never another company, never free-mail or social, never the UK, never without an allocation",
        tests: [
          "fails: a listed person at another company is never looked up; an off-domain address is never kept",
          "fails: no business-controlled domain (free-mail or social only) → no search at all",
          "fails: a UK business never runs the US search",
          "fails: without an allocation nothing is searched (the hard gate)",
        ],
      },
      {
        criterion:
          "Cap: each call carries the existing contacts_find max_cost_gbp (£0.04) as X-Treg-Route-Max-Cost; at most two searches and one find per business; never paid twice",
        tests: [
          "cap: each call carries the existing contacts_find cap; at most two searches and one find per business",
          "passes: the shipped config loads; every spending tool has max_cost_gbp and a provider cap",
        ],
      },
      {
        criterion:
          "The parser keeps a name, a title and the employer domain only: listed emails, phones, LinkedIn URLs and raw are dropped",
        tests: [
          "passes: keeps the name, title and employer domain, nothing else",
          "passes: a miss is an empty list",
          "fails: a row with only a first name, or no name, is dropped; a non-list is format drift",
        ],
      },
      {
        criterion:
          "End to end: a US business publishing an address on its own domain gets its owner found by title and a dry-run send under us@4",
        tests: [
          "4. enrich: Alpha enriched (valid), Beta held (catch-all), Gamma lettered (dry run), Joe's and Bayshore enriched (valid)",
          "5d. send (dry run): Bayshore's owner (US named contact on its own domain) passes us@4 under D12",
          "6. CRM + Missions: every number matches the hand count",
        ],
      },
      {
        criterion:
          "Phase 8 step 0: real treg, NeverBounce and Gemini clients wired into the Worker; with keys saved and kill switches on, ZERO external calls (fetch spied)",
        tests: [
          "passes: building the clients makes no call and reads no key",
          "passes: keys saved, kill switches on: contacts_find and verify are dry runs; nothing goes out",
          "passes: the scheduled jobs (map_cells, enrich_queue, origins) spend nothing and call nothing",
          "passes: a playbook's own switch stops research even with the global switch off",
          "control: with the kill switch off, the same lookup reaches the (spied) network, key injected by the registry",
          "passes: Archie's 'research' queues it; the job researches, lists and allocates nothing",
        ],
      },
    ],
    notes: [
      "No spend and no live call: fakes and a fetch spy only. No migration (PlanCampaign.title_targets is optional JSON inside the plan card).",
      "New tool people_search (treg.people.search) is unpinned in config, as every treg tool is until Archie's pinning run: dry runs only until then.",
      "Gemini research (origins job) now sits behind the kill switches (global, icp_research, list_build), like mapping and enrichment.",
    ],
  },
  // Phase 8 preflight, approved with changes (Archie, 2026-12-07): A. 33 cells, £49.50, UK cells wait for
  // Companies House data; B. market_map S2 for Phase 8 only; C. US titles Owner/President; the US cost
  // figure for Gate A. No spend: fakes, the browser at 390 px, and recorded cost events only.
  "8-preflight": {
    files: [
      "packages/nodes/src/__tests__/phase8-preflight.test.ts",
      "packages/storage/src/__tests__/placement.test.ts",
      "packages/nodes/src/__tests__/us-people-search.test.ts",
      "apps/api/src/map-cells-job.test.ts",
      "apps/api/src/map-preflight-route.test.ts",
      "apps/api/src/phase8-step0.test.ts",
      "packages/nodes/src/__tests__/map-cell.test.ts",
      "packages/nodes/src/__tests__/outbound-e2e.test.ts",
      "tests/outbound-preflight-ui.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "A. The approved run: the 33 standing cells in priority order (UK: 7 trades × Manchester, Stockport, Bolton; US: 6 trades × Hillsborough, Pinellas) and the £49.50 mapping budget",
        tests: [
          "passes: the standing list is the 33 approved cells in priority order, each a configured cell",
          "passes: with the setup list done, every required check passes",
        ],
      },
      {
        criterion:
          "A. Preflight: mapping spends nothing unless every required check passes (key saved, source connected, Maps tools pinned, global and market_map switches off, the own switches of all six other spending playbooks ON, budget and cell count as approved)",
        tests: [
          "fails: each missing setup item blocks the preflight on its own",
          "fails: the Maps source not connected blocks the preflight",
          "passes: all six other spending playbooks must be stopped (Archie, 2026-12-08): only market_map may run",
          "fails: any one of the six switched off fails the preflight on its own, and nothing maps",
          "fails: Phase 8 preflight — switches off and source connected, but key unsaved and tools unpinned: nothing is spent",
          "passes: a fresh deployment shows the 33 cells, UK ones waiting for CH data, and fails closed",
        ],
      },
      {
        criterion:
          "A. UK cells don't run until we hold Companies House companies for their borough (count > 0) and show 'waiting for CH data'; US cells may run first",
        tests: [
          "passes: with no CH companies, every UK cell shows 'waiting for CH data' and US cells are ready",
          "passes: a borough with at least one CH company makes its UK cells ready; others keep waiting",
          "fails: runMarketMap skips held UK cells before filling its slots, so US cells run first",
          "fails: map_cell itself refuses a UK cell with no CH companies (defence in depth), spending nothing",
          "passes: with CH data for Manchester, its standing cells join the queue; other boroughs keep waiting",
        ],
      },
      {
        criterion:
          "B. market_map's daily cap goes to S2 (£20) for Phase 8 only, by Archie's recorded 'raise'; back to S0 (£5) when Phase 8's end is recorded (30-day backstop); the £20 global daily cap is unchanged",
        tests: [
          "passes: the card opens once, changes nothing until Archie decides, and keeps S0 by default",
          "passes: the temporary-tier card opens on the first tick even with the kill switch on, and changes nothing",
          "fails: nobody raises the tier without Archie's recorded approval, temporary or not",
          "passes: raised by Archie, the cap is £25; recording Phase 8's end puts it back to £5 on the next read",
          "passes: the backstop reverts it after 30 days even if Phase 8's end is never recorded",
          "passes: no tier card once Phase 8 has ended, and other playbooks' tiers are untouched",
          "passes: recording the end makes the preflight inactive and reverts a temporary tier",
          "fails: without the exact confirmation phrase nothing is recorded",
          "passes: once Phase 8's end is recorded, the preflight no longer gates the job and no tier card opens",
        ],
      },
      {
        criterion:
          "C. US title targets: Owner (primary), President (backup); Managing Director never searched for in the US; UK pairs unchanged",
        tests: [
          "passes: no campaign titles → the US config pair (Owner, then President), whatever the size band",
          "fails: Managing Director is never searched for in the US; the UK size-band pairs are unchanged (Archie, 2026-12-07)",
          "passes: the backup title is searched only when the primary finds nobody",
        ],
      },
      {
        criterion:
          "Cap per US business: £0.04 a call, at most 3 calls / £0.12; Gate A reports the actual average cost per US business from the cost ledger",
        tests: [
          "cap: each call carries the existing contacts_find cap; at most two searches and one find per business",
          "Gate A figure: the actual average cost per US business comes from the cost ledger, within 3 calls / £0.12",
          "fails: dry-run, synthetic, UK and other nodes' costs never count; a business over the cap is named",
        ],
      },
      {
        criterion:
          "Map page at 390 px: the preflight panel with its checks and the 33 cells, and an End Phase 8 button behind a typed confirmation; no sideways scroll; gone after Phase 8 ends",
        tests: [
          "passes: a fresh deployment shows failing checks, 21 UK cells waiting for CH data and 12 US cells ready",
          "passes: once Phase 8's end is recorded the panel is gone and the budget line still shows £49.50",
          "passes: End Phase 8 needs the typed phrase; then it records the end, the tier goes back to S0 and the panel goes",
        ],
      },
      {
        criterion:
          "End Phase 8 also turns market_map's own kill switch ON in the same action (one batch); after it, zero map calls and no spend even with budget left, until Archie switches it back on (Archie, 2026-12-09)",
        tests: [
          "control: before ending, the same mapping run does reach the (fake) Maps provider",
          "fails: after End Phase 8, zero map calls and no spend, even with budget left",
          "fails: after End Phase 8 the scheduled job makes zero map calls, even with budget left and everything else set",
          "fails: with the global switch on, map_cell makes no call at all (not even the free validate)",
          "passes: ending again keeps the switch ON (and switches it back on if someone turned it off)",
        ],
      },
      {
        criterion:
          "End Phase 8 cancels any in-flight mapping job (recorded as cancelled, partial results kept, cap counted as spent); switching market_map back on never resumes it, and the Phase 8 config maps nothing more: new mapping only from a newly approved plan (Archie, 2026-12-09). Migration core 0047 up/down keeps every row",
        tests: [
          "passes: a job still running at End Phase 8 is cancelled, its records kept, and never resumed",
          "fails: even a cancelled run alone (Phase 8 not ended, switches off) is never resumed",
          "fails: after End Phase 8 the scheduled job makes zero map calls, even with budget left and everything else set",
          "passes: the rebuild keeps every row as it was, and 'cancelled' is allowed afterwards",
          "fails: before 0047 the table refuses 'cancelled'; the down file turns cancelled runs into failed ones",
          "passes: recording the end makes the preflight inactive and reverts a temporary tier",
        ],
      },
    ],
    notes: [
      "No spend and no live call. The CH check counts entities (facts) per LAD; the tier expiry and the phase end are controls rows. One migration (core 0047, 2026-12-09): market_cell_runs.status gains 'cancelled' (table rebuilt through a copy, every row kept; up/down tested, rehearse:prod run).",
      "Production today (read-only check before this change): facts holds 0 Companies House companies, so all 21 UK cells will show 'waiting for CH data' and the 12 US cells map first.",
      "At S0 (£5 a day) mapping fits 3 cells a day at £1.50 each; at S2 (£20) 13 a day. The job maps at most 5 cells a tick either way.",
    ],
  },
  // Go-live gaps (Archie, 2026-12-12): overlap guardrails between the first load and mapping, the treg
  // source row with a Connect control, and Secrets Store bindings the deploy checks. No spend: fakes,
  // Miniflare D1, the browser at 390 px.
  "go-live": {
    files: [
      "tests/first-load.test.ts",
      "packages/nodes/src/__tests__/phase8-preflight.test.ts",
      "apps/api/src/map-cells-job.test.ts",
      "apps/api/src/sources-routes.test.ts",
      "packages/storage/src/__tests__/placement.test.ts",
      "apps/api/src/app.test.ts",
      "tests/cockpit-static.test.ts",
      "tests/sources-ui.test.ts",
      "apps/api/src/secrets-store-check.test.ts",
      "apps/api/src/wrangler-config.test.ts",
      "tests/architecture.test.ts",
    ],
    checks: [
      {
        criterion:
          "1. prod:first-load refuses, at the start and before every chunk, unless the global switch AND market_map's own switch are both ON (fails closed)",
        tests: [
          "fails: refuses with the global switch off, with market_map's switch off, or with both off",
          "passes: both ON goes; a missing global row follows kill_switch_default_on (fails closed without it)",
          "fails: fails closed when it can't read the switches",
          "fails: either switch turned off mid-load stops it before the next chunk; resumes once ON again",
          "refuses: queue running, target not empty, migrations behind; says go when all is right",
        ],
      },
      {
        criterion:
          "1. A lock row is written in core when the load starts and cleared only once it is verified; while it exists the mapping job, runMarketMap and map_cell refuse with zero calls and zero writes, even with every switch off",
        tests: [
          "passes: the lock is written to core at the start and cleared after verification",
          "passes: the lock key is the one prod:first-load writes",
          "fails: with every switch off and the preflight passing, runMarketMap makes zero calls and zero writes",
          "fails: map_cell itself refuses during a load (defence in depth): no call, no run, no write",
          "fails: during a first load the scheduled job writes nothing at all, even with every switch off",
          "passes: once the load is verified and the lock cleared, the same run maps again",
        ],
      },
      {
        criterion:
          "2. Migration facts 0010 seeds the treg_local_business source row, NOT connected, exactly as sources.json (registry hash); up/down tested; a first load never carries the sources table",
        tests: [
          "facts 0010_treg_source_row.sql",
          "passes: a fresh database has the row, NOT connected, in the paid_own_use lane",
          "passes: a row a sync already wrote (even connected) is kept as it is; the down file removes it",
          "passes: it is sources.json's entry exactly, with the registry's own config hash",
          "passes: the sources table (configuration, seeded by migration) is never carried by a load",
          "reports ok with the migration count",
        ],
      },
      {
        criterion:
          "2. Controls → Sources: Connect/Disconnect with the source id typed back, a reviewed non-approval write on the rule 18 list; the Map preflight's 'source connected' check reads it; 390 px",
        tests: [
          "passes: lists the row as not connected; the preflight's source check fails closed",
          "fails: a missing or wrong typed confirmation changes nothing",
          "fails: an unknown or malformed source is refused",
          "passes: connect with the id typed back; the preflight reads it; disconnect turns it off again",
          "passes: connecting approves no spend: with everything else unset the preflight still fails",
          "no dashboard file posts an approval anywhere else: there is no allow-list",
          "passes: Connect needs the id typed back, then the source and the preflight check turn green",
          "fails: Cancel sends nothing and leaves the source as it was",
        ],
      },
      {
        criterion:
          "3. Secrets Store bindings for TREG_API_TOKEN, NEVERBOUNCE_API_KEY and GEMINI_API_KEY with CF_ACCOUNT_ID and SECRETS_STORE_ID as placeholders; pnpm cf:deploy refuses while any is a placeholder",
        tests: [
          "passes: binds exactly the three pilot keys, each under its own secret name",
          "fails: as committed (placeholders), the deploy refuses and names each one",
          "passes: with both IDs filled in everywhere, nothing is refused",
          "fails: one binding left on the placeholder, a different store, a bad ID or a renamed secret",
          "passes: pnpm cf:deploy runs the check before anything else (so the Deploy workflow does too)",
          "pins an id on every D1 database, so the deploy never has to create one",
        ],
      },
    ],
    notes: [
      "No spend, no live call, no deploy. One migration: facts 0010 (data only: one sources row, connected = 0; up/down tested; rehearse:prod run).",
      "The lock lives in core `controls` (key first_load:in_progress). A load that stops part-way keeps it, so mapping stays off until a rerun finishes and verifies; the runbook says how to clear it by hand only if Archie abandons a load.",
      "As committed, `pnpm cf:deploy` refuses: CF_ACCOUNT_ID and SECRETS_STORE_ID are placeholders for Archie to fill in (outbound-go-live.md A3).",
    ],
  },
};

const gate = GATES[values.phase as string];
if (!gate) throw new Error(`no outbound gate for phase ${values.phase}`);

const out = join(mkdtempSync(join(tmpdir(), "ae-gate-out-")), "results.json");
try {
  execFileSync(
    "pnpm",
    ["exec", "vitest", "run", ...gate.files, "--reporter=json", `--outputFile=${out}`],
    { cwd: ROOT, stdio: "pipe" },
  );
} catch {
  // Failures are reported per check below.
}
const json = JSON.parse(readFileSync(out, "utf8")) as {
  testResults: { assertionResults: { fullName: string; status: string }[] }[];
};
const results = json.testResults.flatMap((f) => f.assertionResults);

const criteria: GateCriterion[] = gate.checks.map((c) => {
  const lines: string[] = [];
  let ok = true;
  for (const t of c.tests) {
    const hits = results.filter((r) => r.fullName.includes(t));
    const passed = hits.filter((h) => h.status === "passed").length;
    if (hits.length === 0 || passed !== hits.length) ok = false;
    lines.push(`"${t}": ${passed}/${hits.length} passed`);
  }
  return { criterion: c.criterion, status: ok ? "passed" : "failed", evidence: lines.join("; ") };
});

const md = gateMarkdown(`outbound-phase-${values.phase}`, criteria, gate.notes);
writeFileSync(resolve(ROOT, `docs/gates/outbound-phase-${values.phase}-checks.md`), md);
console.log(md);
if (criteria.some((c) => c.status === "failed")) process.exit(1);
