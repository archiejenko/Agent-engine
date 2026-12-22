# Decision log

Newest first. Each entry: what we decided, why, and who approved it.

## 2026-11-16 — v2 plan approved (Archie)

Plan: `brain/build-reports/v2-plan.md`. Answers:

- **D1 Freeze:** lifted **for v2 Milestone A only**, in dry-run (it adds measurement and checkout, not
  lead-quality or copy tuning). Archie runs cutover Stages 1–5 in parallel. Milestone B stays frozen
  until real outcomes exist. Stop at the Milestone A report.
- **D2 Revenue paths** (status-and-vision numbering): 3 monitoring alerts, 4 human company report,
  5 Agent House lead gen, 6 M&A target briefs — build nothing new on them; built monitoring and human
  check stay. x402 (path 2) not frozen, not in v2 scope. Archie adds the status-and-vision doc to brain/.
- **D3 Runtime:** production on Workers (Cron Trigger, Queues, Workflows, Durable Objects); Node kept
  for local dev and the bulk Companies House import; a Durable Object holds the change feed, with
  polling as the fallback. `CLAUDE.md` updated.
- **D4 Holdout:** holdout drafts are blind in Review; lift measured on assignment (intent to treat);
  rejected holdout drafts reported separately.
- **D5:** v2 reports in `brain/build-reports/`; earlier reports stay in `docs/`.
- **D6:** customer sites on the placeholder `sites.ejtech.example`; live will be a subdomain of
  ejtech.co.uk that is never used for sending.
- **D7:** business-function taxonomy added to `brain/taxonomy.md` (16 functions, 3 tiers).

## 2026-11-10 — Last pre-cutover fixes, then feature freeze

- Leads in cooldown: the approve button is disabled and the card says "Contacted [date], cooldown until
  [date]" (or what's still pending), from the same cooldown check the runner uses.
- Blocked duplicates: one `contact_blocked` alert per day, updated in place ("N duplicates blocked
  today"); the same company and reason isn't counted twice in a day. Letters lists the items.
- Overview "Today" panel (`/api/today`): drafts waiting, letters awaiting batch approval (+ waiting for
  the next batch), open conflicts, open alerts, and 7-day revenue / cost / margin from task totals.
- **Feature freeze** (Archie, 2026-11-10): no more feature work until the real-drafts stage of the live
  cutover is done (Stage 5 in docs/live-cutover.md; Archie called it "step 3 (real drafts)"). Only fixes needed for the cutover itself.

## 2026-11-10 — Fixes from the screenshot review

- **Trading disclosures everywhere** (registered name, "Registered in England and Wales", company number,
  registered office) from `infra.json` → `sender.legal`, via one `tradingDisclosure()` line used by
  every email footer, the paid report, alert payloads, letters, demo pages and the small public pages.
  A test renders every outbound template (the letter by decoding its PDF text) and fails if any part
  is missing. The real number and office aren't known yet, so they're **placeholders**; real sends
  refuse to run while they are, and Letters says "Don't print yet".
- **Copy rules, checked in code** (`infra.json` → `outreach.copy_rules`): one factual observation per
  message; company name at most twice; "I noticed" at most once; never lead with director, officer or
  ownership changes (those facts are no longer offered to the writer at all); structure = the
  observation as the first sentence → at least one sentence on why it matters → an offer (demo, ideas,
  short call). "Why it matters" itself can't be judged in code: the prompt asks for it, the checker
  only enforces that a sentence sits between observation and offer. Writer prompts are now v2.
- **One contact per company per 90 days** (`outreach.contact_cooldown_days`), across email and letters
  and every module: blocked if emailed or sent a letter in the window, a letter is pending in any
  batch, or a draft is already in progress. Follow-ups in the same email thread are exempt. Checked at
  intake, at send and when a letter is prepared; a batch never holds two letters to one company.
  Blocks are listed on Letters (and as alerts).
- **Print and postage per letter** (placeholders £0.12 + £0.87) are added to the task's cost when you
  approve a batch, so margins are real. They're left out of the automatic daily spend caps
  (`caps.exclude_steps`): you approved them, and counting them would pause the queue after every
  normal weekly batch.
- **Demo homepage service cards come from the company's SIC division** (`sic-sectors.json`, 17 sectors
  + default). The copy describes what each section of *their* site would show; it never claims
  anything about the company.
- **Drift**: a source isn't judged until it has 3 complete runs; failed, still-running and partial runs
  (a resumed or limited Companies House pull, flagged on the run) are ignored; resuming a source also
  closes its drift alert, so Alerts and Paused sources always agree.
- **x402_discovery is read-only**: removed from `playbook_for_module`; the API refuses to approve its
  leads; the Leads tab says why. Leads show "Approve → email" or "Approve → letter" from the same routing
  rule the runner uses.
- **Dashboard**: shared stylesheet; nav wraps; tables become labelled cards under 600px; a Playwright
  test (`tests/mobile-layout.test.ts`, now in CI) checks every page at 390px and 1440px, seeded and
  empty, for zero sideways scroll, with a negative control. Review has tabs and 20 per page; field
  labels and readable lists; empty states; Controls has one "Sending" banner and each playbook's own
  switch.

## 2026-11-09 — sme_letter: demo banner, expiry, letter opt-out

- **Demo banner** (fixed to the top of the screen): "Sample prepared by EJTECH Ltd, not affiliated with
  <registered company name>". The full registered name is used so there's no doubt which company.
- **No third-party logos or imagery**: the template has none, a test fails if any image, SVG, CSS
  `url()` or outside link appears, and the page is served with a Content-Security-Policy that blocks
  every outside resource (`default-src 'none'`), so it stays that way even if the template changes.
- **Demo pages expire 30 days after their batch is approved** (`letters.demo_expiry_days`): the page
  then answers 410 "This sample has expired." The letter's QR caption says how long the demo stays up.
- **One-line opt-out on every letter**: "Don't want letters from me? Email <from address> quoting
  <code>, or visit <demo host>/stop/<code>". The code is "L" + 6 unambiguous characters, unique per
  letter. The short URL shows a confirm button and records the opt-out on POST, so link previews can't
  opt anyone out by accident (alternative: one-click GET). An email quoting the code (any wording) is
  picked up by inbox processing. Both add `entity:<company number>` to the shared suppression list (the
  email route also adds the sender's address). Opting out works even while the kill switch is on.
- The line's wording lives in `infra.json` → `sender.letter_opt_out_text`; config refuses it if it
  drops the email, the code or the URL.

## 2026-11-09 — Changes before cutover (Archie's three changes)

- **x402 now uses the official flow**: `@x402/hono` `paymentMiddleware` + `x402ResourceServer` +
  `ExactEvmScheme` (all 2.30.0), replacing our own gate. Verify → our handler → settle only if the
  handler answered < 400 is the library's behaviour, so a failed premium re-check is still never
  charged. Our code keeps: the pre-check (bad number 400, unknown company 404 and free), logging and the
  ledger (on the way out), the kill-switch guard around the facilitator, and the fake facilitator.
- **The fake facilitator now checks what a real one does for EIP-3009**: signature (fake), recipient,
  amount, network/asset, validity window (`validAfter` ≤ now < `validBefore`, no longer than
  `maxTimeoutSeconds`) and nonce replay. Tests cover each.
- **EIP-712 domain is now explicit config** (`products.json` → `x402.eip712`), and a test checks it
  against the library's USDC table. Reason: Base Sepolia USDC is named "USDC" but Base mainnet USDC is
  "USD Coin"; a mainnet switch that changed only network and asset would produce signatures the
  facilitator rejects.
- **On Cloudflare the middleware is built per request** with the facilitator's `/supported` answer
  cached as a value. Reason: the library syncs with the facilitator once and shares that promise across
  requests, which Workers don't allow (the request hung; found by the Worker bundle test). Alternative:
  `syncFacilitatorOnStart: false` plus our own sync (more custom code). Also: the Worker now needs
  `nodejs_compat` (the middleware uses `Buffer`).
- **Site-level website facts hold for 90 days, then go stale** (`hold_until_expiry` in the field
  registry): website found, URL, copyright year, last modified, HTTPS, mobile-ready, contact email. Before,
  a 45-day half-life pulled a single website source (0.75) below the 0.7 floor within about 5 days. The
  floor and crawl frequency are unchanged, as asked. There's no separate "tech stack" field: HTTPS and
  mobile-ready are the tech facts we collect. Job postings keep their 30-day decay.
- **`sme_letter` (L0)** for approved leads with no emailable address (no verified contact email, or a
  company type that needs prior consent). Routing is config (`infra.json` → `letters.fallback_for`).
  Truth check identical to email. The demo homepage is a deterministic template using only verified
  facts (name, town, trading since), not model-written: no invented services, reviews or phone numbers.
  Alternative: model-written sector copy (needs its own checker). Letter: A4, "The Directors" in the
  envelope window position, QR drawn as vector squares (prints sharply), sender identity and opt-out
  added by code.
- **Print batches**: letters wait at a gate; once every 7 days the waiting letters become one batch;
  approving it decides every letter's gate (you can leave some out). Demo pages are served only for
  approved letters **and** only while external actions are allowed for `sme_letter`, so the kill switch
  also takes every demo offline. Alternative: publish demos at prepare time (rejected: nothing public
  before you approve).
- **Letter opt-outs use the shared suppression list** (`entity:<company number>`; API
  `POST /api/letters/opt-out/:company`). Suppressed companies get no letter task.
- **Accountant-address bias is flagged, not blocked**: care-of, accountancy/formation wording, or ≥ 5
  companies sharing the registered office. You decide per letter.
- **Claude adapter**: server-side refusal `fallbacks` are sent only to models that support them (Opus
  5.5, Sonnet 5.5). Haiku 5.5 has none, so without this the Haiku extraction comparison would have
  failed on its first call.
- **Cutover order is now time to cash** (`docs/live-cutover.md`), with the Haiku 5.5 (extraction) and
  Sonnet 5.5 (drafting) comparisons as a config switch in `models.json`. Phone outreach stays out of
  scope; if added it must screen against CTPS/TPS first.

## 2026-11-08 — Phase 5 decisions (review at the end)

- **⚠ Prices (yours to set): monitoring £19/month per customer (+ £0.50 cost budget per alert), human
  company check £9** (`products.json`).
- **⚠ Monitoring is a one-month Stripe Checkout payment in v1, and watches don't expire yet.** Real
  recurring billing should use Stripe Subscriptions (`mode=subscription`, then `invoice.paid` /
  `customer.subscription.deleted` to keep or switch off watches). Not built on guessed event shapes —
  it's on the live-cutover list. Alternative: build it now against the documented API.
- **Outreach starts at L1** (each email approved by you, then sent). `human_report`, `watch_alert` and
  `monitoring_subscription` run at **L3** (automatic) because they deliver something a customer has
  already paid for; they still obey the kill switch, spend caps and lanes.
- **Autonomy is earned, never automatic**: the Controls page shows each playbook's last 50 tasks
  (≥ 20 needed; success ≥ 90%, approved without edits ≥ 80%, zero breaches) and only *suggests*
  promotion; you click it. Any guardrail breach demotes the playbook one level immediately.
- **Who we email**: only a role-based address (info@, hello@, enquiries@, contact@, sales@, office@)
  found on the company's own website, on the company's own domain, for limited companies / LLPs /
  PLCs only (sole traders and partnerships need prior consent → blocked). The contact address is used
  at any verified confidence (it's routing, not a claim); statements in the email still need ≥ 0.5.
  Alternative: require ≥ 0.5 for the address too (fewer, safer sends).
- **Follow-ups**: up to two follow-ups, 5 days apart, if there's no reply (max 3 emails per company
  without a reply, 1 recipient per send), each needing its own approval at L1. Any reply stops follow-ups; an opt-out reply ("no thanks", "remove me", …) adds the address
  *and* its domain to the global suppression list.
- **The paid report email is transactional** (the customer asked for it), so outreach rules
  (suppression, company-type) don't apply to it; the kill switch still does.
- **Stripe webhooks are idempotent on the event id and the Checkout Session id** (Stripe retries).
- **No card checkout while delivery is switched off**: on Cloudflare, checkout returns 503
  `service_paused` while the kill switch is on for that product, so nobody pays for something we
  can't deliver. Locally (fake Stripe) checkout always works.
- **Playbooks are bundled into the Worker** (`pnpm gen:playbooks` → `playbooks.generated.ts`, a test
  fails if it's stale) because Workers can't read files.
- **Phase 5 gate picks reachable leads**: the top-scoring leads are often companies with *no*
  website (the strongest need), which correctly can't be emailed. The gate approves the top leads
  with a verified contact address plus one without, to show the "no recipient" block. For live use
  this means: **no-website leads need another channel (phone/post) — consider a separate playbook.**

## 2026-11-08 — Phase 4 decisions (review at the end)

- **⚠ Launch prices (yours to set): $0.05 cached, $0.25 premium** in USDC (`products.json`). Picked as
  low enough for agents to call freely and well above our marginal cost (~£0.0002 / ~£0.001 per call).
- **Our own small x402 v2 payment gate** over a facilitator port (shapes from `@x402/core` 2.30 types;
  headers PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE), instead of `@x402/hono`'s
  middleware. Reason: we verify → do the work → settle only on success (a failed premium re-check or
  missing data is never charged), plus our own logging and kill-switch guard. The real facilitator is
  the official `HTTPFacilitatorClient`. Alternative: the library middleware (re-evaluate at cutover).
- **Testnet first**: Base Sepolia (`eip155:84532`) with its USDC contract; mainnet (`eip155:8453`) is a
  config change after the testnet gate.
- **The live Worker only enables x402 with a REAL facilitator** (env `X402_FACILITATOR_URL` +
  `X402_PAY_TO`), and refuses payments while the kill switch is on. The fake facilitator (which accepts
  a known fake signature) is localhost-only.
- **x402 is public; the dashboard is behind Access.** Cloudflare Access on workers.dev covers the whole
  hostname, so the paid endpoint must be served on its own hostname without Access (suggest
  `check.oast-ai.com` → same Worker, route `/x402/*` only).
- **Unknown companies are free** (404 before any payment challenge).
- **Premium = live re-check from Companies House before answering**; if it fails → 503, not charged.
- **x402 request log → fact** `x402_checks_30d` (source `x402_requests`, our own log) → signal
  `x402_interest` → module `x402_discovery` (approved leads go to `sme_outreach`, pilot rules apply).
- **Blind verifier**: deterministic daily sample (hash of company/field/day), base 2%, adapting per
  source+field (more disagreement → up to 50%; none → down to 1%); re-derives from Companies House with
  only the company number and field name; disagreements → re-verification request + alert.
- **Streaming API consumer runs in the Node agent runner** (long-lived connection; Workers can't hold
  one). Events for companies in our anchor registry → re-verification requests; timepoint saved and
  resumed.

## 2026-11-08 — Phase 3 decisions (review at the end)

- **Modules start in "pilot", go "live" only with a backtest of the current note version at ≥ 3× lift.**
  Lift needs outcomes and outcomes need outreach, so pilot allows up to 50 approved leads a week
  (`infra.json` → `modules.pilot_weekly_limit`). Promotion is `promoteModule` (refuses below 3×).
  Alternative: block all outreach until a backtest exists (impossible without outcomes).
- **Your verification settles a fact.** A "human" claim's cluster always wins and the fact is verified
  (not a conflict); other sources become conflicting evidence. Resolving a conflict adds the company to
  the golden set (reason "conflict").
- **Calibration** is measured on the fact we'd have served without your claim, in confidence bands, plus
  a Brier score. Accuracy is per source+field: each source's latest claim vs your value.
- **Drift** compares each day's fetches per source+field with a 7-day baseline (volume ×0.5/×3, empty
  values +20 points, match rate −10 points, average ±50%; all config). A breach pauses that
  source+field: its facts become `quarantined` until you resume it (dashboard → Metrics).
- **Weight suggestions** need ≥ 20 closed leads and ≥ 5 positives; they're revenue-weighted (deal value)
  and blended 50/50 with the current weights (shrinkage), rounded to sum to 1. Written into the note as a
  PENDING block; only `pnpm weights accept <id>` changes the front matter (and bumps the version).
- **Nightly re-verification** priority = value (explicit request 3 > live lead 2 > other 1) × staleness ×
  uncertainty, within 2,000 API calls a night (config).
- **Backtests use today's universe membership** (known bias: companies that left the universe since
  as_of are missing) — logged in known biases.
- **Synthetic gate copies**: the Phase 3 gate writes its suggested change to a copy of the note in
  `docs/gates/phase3-outputs/`, never to `brain/frameworks/`.

## 2026-11-08 — Phase 2 decisions (review at the end)

- **⚠ Confidence floor 0.7 vs single-source website facts.** A tier-3 website fact starts at 0.75 and
  decays below 0.7 within ~5 days of fetching; tier-1 officer facts (half-life 15 days) fall below 0.7
  after ~7 days. With the 0.7 floor in `lead_gen_sme_web`, signals go neutral unless the module runs
  right after a refresh. **Kept your 0.7**; modules run on the day of the data refresh. Alternatives:
  lower the floor to 0.5, or per-signal floors (`min_input_confidence` already exists on signals).
- **Every model role uses `claude-opus-5-5`** (the Claude API guidance's default; it forbids silently
  downgrading for cost). Effort per role is set in `models.json` (low for extraction/research/
  explanations, medium for writing, high for checking). Alternative to consider at cutover: Haiku 5.5
  or Sonnet 5.5 for bulk website extraction (~40× / 2× cheaper) — your call.
- **Server-side refusal fallbacks on** (`fallbacks: "default"`) in the real Claude adapter, as the
  guidance recommends. Turn off in `packages/ports/src/anthropic.ts` if you prefer.
- **Playbook steps are orchestrated in code, with one model call per role step** (Claude Messages API
  behind `ModelClient`), rather than giving each role an autonomous Claude Agent SDK loop. The tool
  registry, checks and costs stay fully under our control and testable. The Agent SDK is reserved for
  roles that genuinely need open-ended tool use (none at L0). Alternative: Agent SDK `query()` per role.
- **The truth checker is deterministic code**, not a model: claims must cite brief facts, contain the
  fact's key value, appear in the body, and no unsupported number/date may appear. Sender identity and
  opt-out are added by code, never the model. Alternative: an extra model-based checker (can be added).
- **Expected value v1**: P(win) = base_win_rate × score ÷ 0.5 (capped), × deal value, both in the
  framework note (2%, £1,500 placeholders). Phase 3 calibrates from outcomes.
- **Unknown signals score neutral (0.5)** for every signal, not just staff size (your staff_unknown rule
  generalised). "No website found" scores as the oldest possible website.
- **Website anchoring**: a site's facts attach only if it shows this company's number, or its title
  matches the name (≥ 0.6 similarity), or its trading postcode matches; a site showing another
  company's number goes to quarantine.
- **The dashboard API records decisions; the agent runner applies them** (Workers can't run
  playbooks). Locally both run in one process, so decisions apply immediately.
- **Approved leads map to playbooks in config** (`infra.json` → `playbook_for_module`).

## 2026-11-08 — Keyless build of Phases 2–5 (Archie's change of plan)

- **Build Phases 2–5 without stopping at gates**; each phase still ends with a synthetic gate report.
  Every external system sits behind an interface ("port") with a fake; real adapters plug in at
  cutover (`docs/live-cutover.md`). The global kill switch defaults to ON (external actions off).
- **Period-dated facts don't decay** (Archie's change). Headcount, accounts category and accounts
  made-up date describe a fixed accounting period: confidence stays at the source's reliability, and
  the fact goes `stale` after its shelf life (640 days from the period end), when a newer period's
  figure is due. Alternative considered: decay from period end (made headcount confidence 0.3–0.6).
  *Interpretation note:* the full wording of this request wasn't visible in the session; this is how
  it was implemented, from the one-line summary.
- **Header-driven rate limiter** (Archie's change). Each response's `X-Ratelimit-Remain` /
  `X-Ratelimit-Reset` drive the pacing: when the remaining quota reaches the reserve (15% of the
  limit) we pause until the reset; a 429 pauses until the reset (not exponential backoff) and doesn't
  use up retries (capped at 20 pauses per request). The token bucket stays as a ceiling if headers are
  missing. Alternative: token bucket only (ignores the server's own view of the quota).
- **Companies House Streaming API in Phase 4** (Archie's change): see `docs/PLAN-phases-2-5.md`.

## 2026-11-07 — Phase 1 build decisions (for Archie's review at the gate)

- **Point-in-time answers are rebuilt from claims**, not looked up from stored fact versions. Each
  claim keeps when it was published and when we fetched it, so "what was known on date X" (and its
  confidence then) is recomputed exactly; rolled-back runs drop out automatically. Stored fact
  versions remain the audit trail of what we recorded, and when.
- **`observed_at` = when the source said it was true** (original brief); `published_at` = when it was
  knowable (Archie's rule). Facts carry `valid_from` (earliest published) and `first_observed_at`
  (renamed from `effective_from`, which mixed the two).
- **Registers keep asserting their current state.** Companies House is "continuous": a value stays
  fresh until superseded or until our last fetch, so a historical state wasn't "decaying" at the time.
- **Copies of one upstream count once and the freshest copy wins** (CH API vs CH bulk file), so a
  month-old bulk value never "conflicts" with today's API value.
- **Deterministic claim IDs**: the same source saying the same thing at the same published time gets the
  same ID; a re-fetch records an observation, not a duplicate. Ingestion is idempotent.
- **History as snapshots** (officers, PSC, charges: 6 years; filings: 3 years) — one claim per
  publication date, so backtests can see past states. Window sizes are config.
- **When a publication date can't be proved, use the fetch time** (conservative; counted per field).
- **Headcount shelf life 640 days, half-life 365 days**, measured from the accounts period end. The
  next figure arrives up to ~21 months after a period ends, so 400 days marked current figures stale.
  Consequence: headcount confidence is honest but low (≈ 0.3–0.6). Phase 2's size signal should use its
  own `min_input_confidence`; calibrate in Phase 3.
- **Conflict margin 0.15**: a disagreement is a `conflict` (review queue) unless the winning cluster's
  independent reliability beats the next by at least 0.15. Config: `verification.json`.
- **Unknown-staff companies scored neutral** is recorded in config (`unknown_policy: include_flagged`);
  the neutral scoring itself is Phase 2's signal code.
- **Phase 1 runs on synthetic data until the key is added.** A seeded generator produces bulk, ONS and
  accounts files plus fake API responses with a known right answer (`pnpm rehearse`).

## 2026-11-07 — Phase 0 build decisions

- **Worker compatibility date pinned to 2026-08-01** (not "today"). The local Cloudflare runtime used
  in tests supports dates up to August 2026; pinning means tests and production run identical
  runtime behaviour. Bump deliberately, with a test run, when needed.
- **Markdown is not touched by the formatter (Biome).** `brain/` notes are edited in Obsidian; a
  linter rewriting them would create noise and could disturb front matter.
- **SIC exclusion rule:** a company is excluded only if *all* of its SIC codes are on the exclusion
  list. A trading company that also lists a holding-company code (64209) stays in.
- **Access is checked twice:** at Cloudflare's edge (one-click Access on the workers.dev URL) and
  inside the Worker (JWT validation, fails closed if not configured). Preview/version URLs are
  disabled until Access covers them too.
- **Claims are append-only at the database level** (triggers refuse UPDATE/DELETE), not just by
  convention.
- **`effective_from` added to verified facts** alongside `valid_from`: `valid_from` = earliest
  supporting `published_at` (when knowable, used for point-in-time), `effective_from` = earliest
  `observed_at` (when it became true).

## 2026-11-07 — Phase 0–1 plan approved by Archie

- Biome, TypeScript 5.9, plain SQL migrations (no ORM), Cloudflare Containers for the agent runner,
  Companies House bulk file + ONS postcode lookup for the universe, accounts data (iXBRL) for staff
  numbers.
- Universe: active, non-dormant, 10 Greater Manchester boroughs, 5–100 staff. Exclude SIC 64209,
  68209, 74990, 99999. Keep 68310, 68320. Exclusions live in config.
- Unknown staff numbers: included, flagged `staff_unknown`, neutral on the size signal.
- Size signal: staff band where known, `accounts_category` as fallback.
- PSC (ownership) pulled in Phase 1.
- Registered office used for location in Phase 1 (logged as a known bias).
- Point-in-time: mode (a) "reconstructed" by default, using `published_at` (filing received /
  published) as the knowable date; mode (b) "strict" also available; every backtest states its mode.
- Deploy an empty health-check API behind Cloudflare Access at the end of Phase 0.

## 2026-11-16 — v2 Phase 1 build decisions

- **A company-level opt-out covers every channel.** "No more letters" (by post, email or the short URL)
  now also stops email at intake. Why: one global suppression list; the v2 gate caught a holdout email to
  a company that had opted out of letters.
- **Accountant / formation-agent registered offices are skipped at intake** (config
  `measurement.skip_flagged_registered_offices`, on), not only flagged in the print batch. Why: we hold
  no trading address, so the letter rarely reaches the directors; the plan audit listed this as missing.
- **Holdout gets the same compliance checks but not the EV gate**, or it wouldn't be random (D4).
- **Blind review hides the task reference, idempotency key and arm** while a draft awaits approval.
- **Letter "sent" is recorded when the print batch is approved**, flagged dry run while the sme_letter
  kill switch is on.
- **Review time** = visible dashboard time since the previous decision, charged to the next decision;
  a print batch's time is split across its letters.
- **P(paid) is one estimate per playbook** (Beta-binomial on priors) until real outcomes support more.

## 2026-11-16 — v2 Phase 2 build decisions

- **One job handler for Workers and Node** (`handleJob`); the local queue copies Cloudflare's retry and
  dead-letter rules (3 retries, then dead letter + alert).
- **External actions are recorded before they run** (`external_effects`). A retry replays the recorded
  result; an action with an unknown outcome is refused until a person marks it happened / didn't.
- **Live vs dry-run workflows**: an instance is live if external actions were allowed when it started.
  Live instances check the kill switch before every step and wait while it's on, so a paid fulfilment
  never silently turns into a simulation. Dry-run instances can't act externally, so they continue.
- **Trigger rules are config**; only the `explain` action may call the model (enforced by the config
  schema). Every event given is processed; batch size is applied when putting events on the queue.
- **Change feed source = the existing `HttpChangeStream` client** (built in an earlier phase, flagged to
  verify at cutover), wired via `streamFeedSource` when `CH_STREAM_KEY` is set. The docs couldn't be
  re-checked from this build environment (blocked); polling is the fallback meanwhile.
- **The Worker uses the fake model unless `MODEL_LIVE=1` and the `ANTHROPIC_API_KEY` secret are both
  set** (cutover switch; models unchanged).

## 2026-11-16 — v2 Phase 3 build decisions

- **Reserve → settle budgets in one Durable Object** (SQLite-backed, synchronous KV): all-or-nothing
  across task, playbook-day, global-day and explore-week scopes. Seeds from the run log so caps survive
  a fresh object. The after-the-fact cap check stays as a second line of defence.
- **Each step holds min(`step_reservation_gbp`, task budget left)**: holding a flat amount would block
  playbooks whose whole task budget is pennies.
- **Spend tiers S0–S3**: S0 = the existing per-playbook cap; raising needs a single-use owner approval
  created only by the dashboard (Access identity recorded); lowering is free.
- **L3 autonomy needs an owner approval** (rule 14).
- **Explore share** = 10% of the weekly budget (global daily cap × 7) for experiment / explore tasks.

## 2026-11-16 — v2 Phase 4 build decisions

- **Claim = setup fee + monthly subscription**, B2B only (the company on the sample page); prices and
  terms are placeholders in `products.json` pending Archie and legal review.
- **Fulfilment is a workflow** with two human waits (customer details, Archie's publish approval) using
  `waitForEvent`; the anchor task (`claim_site`) is owned by the workflow, not the queue.
- **Cancellation/refund stops fulfilment at the next step** (checked before every step; waiting steps are
  woken with a cancelled event); the site comes down.
- **Attribution**: claim payments and renewals are attributed to the outreach task behind the sample page.
- **Stripe subscription call deferred**: docs unreachable; the real call refuses to run; event mapping
  is isolated in `toSubscriptionEvent` and marked unverified.
- **Tools that refuse before acting throw ToolBlockedError** → effect recorded as "didn't happen".
- **post_reply at L0**: triage in code; the reply is untrusted input to the writer; complaints get no
  sales follow-up.

## 2026-11-17 — v3 plan approved (Archie)

- **Milestone C** (Phases 1–5) approved; build without stopping, stop at `brain/build-reports/v3-milestone-c.md`. Milestone D waits.
- **D1 Mail**: replies via Cloudflare Email Routing to a dedicated address on the sending domain (never Archie's inbox). Sending provider chosen later; when shortlisting, check its terms allow B2B cold outreach.
- **D2** `OWNER_HOURLY_GBP` = £40 placeholder, labelled an assumption.
- **D3** Pass on an idea: queued; a test auto-starts only if budget ≤ `AUTO_START_TEST_GBP`, inside the weekly explore share, within the playbook's spend tier, and the card has kill criteria and a sample size. Otherwise a budget decision.
- **D4** Keys in Cloudflare Secrets Store, written through a narrow edit-only token; values never in D1, `brain/`, logs or any agent.
- **D5** Build-request cards now. If Claude Code ever runs from GitHub: only from Archie's label or comment (never a schedule), narrow permissions, CODEOWNERS + branch protection on safety-layer files, code changes never auto-merge. CODEOWNERS and branch protection go on the manual settings list.
- **D6** Mailbox tools (list, read, draft; no send) through the tool registry; an MCP endpoint wraps them, marked unverified.
- **Page mapping** approved: verification golden set → CRM "Verify" tab. The *playbook* golden set (Milestone D, captured from Archie's decisions) belongs with the Needs-you queue.
- **Ideas sheet** `brain/ideas/seed-500.csv` (Archie adds it): shown in the Vault (Phase 4); the starting hypothesis backlog and Board tiles in Phase 6. Every score in it is an estimate, labelled assumed, never an outcome, never used to train scoring.
- **`/thanks`** (frozen human-report checkout) stays flagged and unchanged.

## 2026-11-17 — v3 Phases 4–5 build decisions

- **Vault edits are versions in D1** (`note_versions`). `brain/` in git is the base, bundled into the
  Worker at deploy. An edit made on the page shows "edited here, not yet in git" until it's committed. Agent
  notes are refused without provenance (author, time, and at least one source or ledger row).
- **Keys (rule 20)**:
  - A tool declares the keys it needs (`ToolRegistration.keys`). The registry injects them on **live
    calls only**, and scrubs every injected value from results, errors and the call log.
  - Only `packages/infra/src/keys.ts` calls `KeyStore.reveal` (static test).
  - `key_registry` holds status only, with no value column.
- **Token permission name**: Cloudflare's docs call it "Account Secrets Store Edit" (some snippets say
  "Secrets Store Write"). The plan said "Edit"; both names refer to the same permission.
- **Secrets Store list call unverified**: create (POST) and replace (PATCH) follow the docs; the list call
  that finds a secret's ID is marked unverified.
- **Model key**: `@anthropic-ai/sdk` 1.6.0 sends the key in the `authorization` header. The leak test checks
  it's in a header and never the body.
- **A refused key** (401/403) → status failing, one `key_failing` decision (safe default: keep paused).
  Only the dependants listed in `keys.json` pause; their tasks wait untouched and take no queue slot.
  Saving a new value resumes them and supersedes the decision.
- **The Worker rebuilds its app at most once a minute**, so a newly saved Stripe or Companies House key
  takes effect without a deploy.

## 2026-11-17 — Seeded ideas (`brain/ideas/seed-500.csv`)

- Archie's 500-row sheet is committed unchanged and imported as **hypotheses** (migration 0018). The
  import is idempotent on `id` and rejects the whole file on any invalid row, naming the rows.
- **Score and matrix are recomputed in code.** Score = Σ(weight% × score) / 5 (exact for these weights);
  matrix = value (mean of demand and margin) × feasibility (mean of the other four), with 4+ counting as
  high. All 500 rows agree with the file.
- **Every seeded score is an estimate (rule 23).** The `score_source` column only accepts `estimate`. Score
  changes keep a who/when/why history. Static tests keep scoring, learning, ledger and verification code,
  and all other SQL, away from the hypotheses tables.
- **A re-import** keeps Archie's decision and comments, and any stage changed by Archie or an agent. Text
  and scores follow the sheet (open question to Archie: should dashboard score edits survive a re-import?).
- **Categories → taxonomy** in `packages/config/src/idea-categories.json`: 14 mapped and 11 left unmapped
  (industries, channels or product types), listed for Archie rather than guessed.
- **Ideas feed, Board and Pass/Fail/Question** are Phase 6 (Milestone D, on hold). Idea decisions will be
  applied through `decide()`; no route sets them now.
- **Milestone D on hold.** Archie runs cutover Stages 1, 1b, 1c and 1d, then saves the Companies House and
  Anthropic keys. On Archie's word, run Stage 5 (20 real drafts) for review before Phase 6.

## 2026-11-18 — Seeded ideas: Archie's answers

- **Score edits stick.** After the first import the dashboard is the record. A re-import adds new ideas
  and updates text. It updates a score only if nobody changed it since import, so a score changed by Archie
  or an agent is kept (detected from the score history). Both values stay in the history.
- **Function and market on every idea** (migration 0019):
  - **Function** is a `brain/taxonomy.md` node, or "own product". The 14 mapped categories pass their
    node down, and Archie approved the three judgement calls. The 220 ideas in the 11 unmapped categories
    carry a per-idea function assigned from the idea text (`packages/config/src/idea-functions.json`).
    These are labelled estimate and listed in `brain/build-reports/v3-seed-ideas.md` for spot-checking.
    A function someone sets later survives re-imports.
  - **Market** is the buyer, plus the industry for the five industry categories.
  - The Vault filters by both now; idea cards and the Board will in Phase 6.
- **Spot-check (2026-11-18):** Archie changed I217 (building rules guide) and I239 (council open-data
  dashboards) to "own product" and kept the other 218 as assigned. On re-import, exactly those 2 ideas
  changed and the other 498 stayed as they were.

## 2026-11-18 — Task graph layer approved (Archie); G0 built

- Plan: `brain/build-reports/graph-plan.md`.
- **A:** convert all seven playbooks to graphs in G1, with equivalence tests; frozen ones stay frozen.
- **B:** order is G0/G1 (with Stage 5 in parallel), then G2/G3, then Phase 6, then G4/G5.
- **C:** gate reports go in `brain/build-reports/`, with evidence in `docs/gates/`.
- **Addition 1:** Archie's reject reasons go in a separate decision log (`decision_log`), which the planner
  reads when revising and in its eval. They never enter the outcome ledger.
- **Addition 2:** the price table was checked against the live pricing page on 2026-11-18; cache prices
  and Haiku's long-prompt tier were added; `price_table_version` is stamped on every cost event.
- Graph down-migrations live in `packages/storage/migrations-down/`, because Wrangler applies every `.sql`
  file in the folder it deploys.
- **Stage 5 runs on Archie's deployment.** By rule 20, no agent can read the Anthropic key, and the real
  data lives in D1. The build session provides the review summary.

## 2026-11-18 — Task graph G1

- **Compiler:** 16 rules, pure and deterministic, with structured errors and a failing fixture for every
  rule. **Interpreter:** one runtime, deterministic order, declared keys only, bounded loops.
- **Playbooks as graphs:** six are converted mechanically and proven equivalent to the old runner on eight
  scenarios. `claim_site` is converted by hand from its workflow and rejected by rules 11 and 8 (see the
  G1 report). It stays on its workflow pending Archie's decision.
- **Rule 11:** read as "an approval on every path into a send, with only deterministic checks between
  them".
- **Rule 8:** Archie's approval doesn't replace the checker for model-written text; Archie's own edits
  count as checked.
- **`sme_outreach` research** is narrowed to `verified_facts` in its graph (the code never calls
  `web_fetch`). Its SKILL.md is unchanged.
- **Found:** the old runner restarts a gateless playbook (`human_report`) from step 0 after a
  twice-failed check is approved. Not changed (frozen path); reported to Archie.

## 2026-11-18 — Task graph G2

- **`GraphRunWorkflow`** runs graphs on Cloudflare Workflows. It sits behind the `GRAPH_ENGINE_ENABLED`
  var, which is off by default, and only `sme_outreach` is switched. Role nodes run as `graph_node` jobs
  on the `JOBS` queue (with its dead-letter queue) and report back with `gd-…` events.
- **Pauses before every node:** queue pause, the playbook's kill switch, the graph budget, and the pool.
  The pool is enforced only with a real model. The global kill switch keeps its meaning: tools run dry.
- **An unanswered approval** defaults after 7 days: nothing is sent, and it's recorded as "defaulted".
- **State values are capped at 512 KiB.** Checked against Cloudflare docs on 2026-11-18: a D1 row holds
  2,000,000 bytes, and a Workflow step result holds 1 MiB.
- **The G0 "no runtime change" criterion** is restated as "no runtime change by default".
- **The old runner stays** until the flag has been on in production. Removing it now would break a
  deployment with the flag off.

## 2026-11-18 — Task graph G3

- **Sandbox mode:** fakes only (a real model is allowed, for real costs); every external tool dry and
  keyless whatever the switches say; tasks synthetic; spend recorded as `mode: "sandbox"`, never live;
  £2 per attempt and £5 per graph (probes included), from `graph-policy.json`.
- **Scenarios** come from what the happy path did: "Archie rejects" where it asks for approval, "tool
  error" on the first tool it called, and "kill switch on" for every playbook.
- **A failed role node** (a thrown tool or model error, or no report back) ends the run and the task as
  `failed` with the reason, and raises a `graph_failed` alert. Before, the run was left at "running".
- **Probes:** at most 5 nodes, read-only, with no operator, approval, wait or external tool, including
  tools a role's step lists. They run with the planner (G4).

## 2026-11-19 — v3 Phase 6 (Ideas feed, Board, research agents)

- **Signals** are strict: a value is a number, a boolean or a short lowercase code; the buyer comes from
  the closed `buyers` list; the industry must be a sector key. A sentence can't ride in a signal, so
  nothing a scout read can reach the planner as text.
- **Card economics** are computed in code. A derived figure takes the weakest label of its inputs and
  carries their assumptions. Review minutes per send are assumed at 1 until logged minutes exist.
- **A card without a seeded hypothesis is its own hypothesis record.** Its failed versions block an
  unchanged re-raise. Seeded hypotheses still get Fail plus a fingerprint.
- **Fail reasons** go to `decision_log` (subject "idea"), never the outcome ledger.
- **Pass** follows D3, plus a send-volume slot check: weekly sends ÷ the smallest sample in play.
- **Board pin and kill** are recorded through `requestAndDecide` (type "board"; safe default "unpin").
- **Post-mortems** are Vault agent notes at `brain/experiments/<id>.md`, labelled synthetic where they
  are. The Vault now accepts a "synthetic" provenance label.
- **New model role `planner`** (Opus 5.5, high effort), as with every other role.

## 2026-11-19 — Task graph G4 (planner)

- **The planner's budget cap is the suggested budget,** computed in code: 20% of expected value per
  task (P(paid) × first-year value), capped by the playbook's per-task limit.
- **Code sets each plan's identity:** graph id `plan-<card>`, version, task, opportunity and planner
  metadata. The planner's answer is `submit_graph` or `request_probe` and nothing else.
- **Every sandbox run gets a fresh database.** Probe reports are copied into the main database (mode
  "probe") for the approval card.
- **Planning and running approved plans sit behind `GRAPH_ENGINE_ENABLED`,** like all graph runs.
- **Planning runs in the Node tick** for now. A sandbox D1 database would let it run on Workers (a
  question for Archie).
- **Eval:** 20 synthetic cases in `evals/planner/cases.json`, with results per prompt version in
  `evals/planner/baseline.json`. A static test keeps planner code away from `evals/` (rule 13).
- **The graph view is our own SVG,** drawn from the compiler's layers; no graph library.

## 2026-11-19 — Task graph G5 (promotion)

- **Settling:** `promotion.settle_after_days` (14) after a run ends, its metric is read from the ledger
  (`count_replies`, `count_paid`, `draft_approved`). Only live-mode, non-synthetic, non-dry-run runs
  count. The gate's synthetic history uses a test-only switch, which no production file may use (a
  test checks this).
- **Promotion** needs ≥ 5 runs, 0 breaches and a Wilson lower bound of at least 0.6 (z 1.645). It's a
  `promotion` decision; approving writes `promoted_playbooks` at L1 and sets that name's autonomy
  control. A defaulted promotion decision never promotes.
- **A breach** drops the shape, and its promoted playbook, one level.
- **Graph runs inherit their task's synthetic flag.**
- **Subgraphs that can send are opaque to the compiler:** guardrails are re-required around them.

## 2026-11-24 — Dashboard on engine.ejtech.co.uk (Archie)

- **The Worker is served on the Custom Domain `engine.ejtech.co.uk`; `workers.dev` is off.** Archie put
  the whole ejtech.co.uk domain (`ejtech.co.uk` + `*.ejtech.co.uk`) behind one Access app that allows
  only his email. The `workers.dev` hostname sits outside that app, so it's switched off rather than
  left reachable. Supersedes "one-click Access on the workers.dev URL" (2026-11 entries above).
- **The in-Worker JWT check is unchanged:** `ACCESS_POLICY_AUD` is now the AUD of the domain-wide Access
  app. Until it and `ACCESS_TEAM_DOMAIN` are set, `/api` still fails closed.
- **The old `agent-house` Worker stays as it is.** Archie chose not to delete it.
- **Public routes** (`/x402/*`, webhooks, demo, opt-out, claim) are unreachable from outside while the
  domain-wide app covers them. When one goes live it gets its own hostname with an Access **Bypass** app
  (replaces the earlier `check.oast-ai.com` suggestion). Runbook: `docs/runbooks/deploy.md`.

## 2026-11-24 — Ranked idea matrix (Archie)

- **Archie's 41-idea matrix** (`brain/ideas/ranked-ideas.csv`, kept as they wrote it) goes into the backlog
  with **its own four scores**: fit, speed to £, demand, solo-build (1–5, max 20). They aren't forced
  into the six seeded scores, so nothing is invented (Archie's choice). Table `idea_matrix`, migration
  0024 (with its down file).
- **Score (the sum) and rank (competition ranking) are recomputed in code** and compared with the
  file; all 41 match. Ids are `R` + the sheet's List #, so re-imports update the same rows and never
  overwrite Archie's decisions or comments. Every score is labelled estimate (rule 23).
- **Importing:** locally with `pnpm ideas:import --sheet ranked`; on Cloudflare from Vault → Ideas sheet
  → Ranked ideas → Import.

## 2026-11-24 — First deploy prepared from the cloud session

- **D1 database `agent-engine` created in Western Europe (WEUR)**, nearest to Manchester, and all 24
  migrations applied. Its id is in `apps/api/wrangler.jsonc` (not secret).
- **Queues `ae-jobs` and `ae-jobs-dlq` created** by hand. `wrangler deploy` doesn't create queues;
  the earlier checklist line saying it did was wrong and is corrected.
- **The Worker publish moves to Archie's laptop** (`wrangler login`). In a cloud session the Cloudflare
  token is added to requests by the network proxy, which replaces the one-off ticket wrangler uses to
  upload the dashboard files (401 on `workers/assets/upload`). Everything else (API calls, D1) works
  with the proxy-injected token. The checklist is in `docs/runbooks/deploy.md`.

## 2026-11-26 — All spend on the cost ledger, written at call time (data layer plan, commit 0)

- **`cost_events` is now the one money truth.** Every agent-side model call goes through
  `meteredModel` (`packages/infra/src/metered-model.ts`), which writes one row the moment the call
  returns. The tool registry writes one row per completed tool call. Printing and postage for approved
  letters write a `third_party` row. Callers only label a call (`meter`); they never write cost rows.
- **Newly covered:** the claim-this-site draft, idea-card Q&A and every planner call. Before, these
  model calls were either unrecorded or recorded only by the graph runtime.
- **Spend caps, the digest and the Budgets page read `cost_events`** (`costEvents.spendSince`):
  `mode = 'live' AND dry_run = 0`, per playbook from the new `playbook` column, with `exclude_steps`
  matched on the new `step_id` column. Migration 0025 adds both columns and an index, with a down file.
  `runLog.spendSince` (the `run_log ⨝ tasks` join that would have crossed the database split) is removed.
- **What `dry_run` means:** the cost wasn't actually incurred, i.e. a simulated paid action, recorded at
  £0 with its would-be price in `unit_price_gbp`. A real model call is never `dry_run`, even while
  external actions run dry. Fake-model calls are marked `synthetic` but priced as before, so the caps
  and budget gates still bite in tests. Sandbox and planner spend is recorded under its own mode and is
  never live.
- **Bug fixed on the way:** the call that pushed a task over a cap used to lose its cost, because the
  cap check ran before the cost was recorded. It's now recorded first.
- **Not covered:** the website extractor in the bulk ingestion scripts
  (`packages/verification/src/sources/website/ingest.ts`) uses its own model in Node scripts run by
  hand. Its spend still isn't on the ledger.

## 2026-11-26 — GitHub Actions is the primary deploy path

- **New workflow `.github/workflows/deploy.yml`**, started by hand only (`workflow_dispatch`; nothing
  deploys on push). It runs the same checks as CI, then `pnpm cf:deploy`, then fails if
  `https://engine.ejtech.co.uk/api/health` answers 200 without a login (Access must stay in front).
  One deploy at a time (concurrency group). The secrets `CLOUDFLARE_API_TOKEN` and
  `CLOUDFLARE_ACCOUNT_ID` live on the GitHub environment `production`, never the repo.
- **Why:** Archie can deploy from the GitHub app on a phone, and every deploy passes the full check
  first. It uses the repo's pinned wrangler (`pnpm cf:deploy`) rather than `cloudflare/wrangler-action`,
  so the laptop and CI run exactly the same command.
- **The laptop is the fallback** (`wrangler login`). **A cloud session never deploys**: its
  proxy-injected token breaks wrangler's asset upload (see 2026-11-24). Runbook: `docs/runbooks/deploy.md`.

## 2026-11-26 — Graph run state in Durable Objects (data layer plan, step 1)

- **One `RunState` Durable Object per graph run** (named by the run id) holds that run's node runs
  (with the recorded model output) and its state values. It's a plain `DurableObject` on its own
  SQLite, not the Agents SDK. It runs the same run-store SQL (`packages/storage/src/run-store.ts`) as
  the local store, through a small adapter over `ctx.storage.sql` (`do-sql.ts`).
- **At the end of a run** (the workflow's `finish` step), the run is archived as one object,
  `runs/<run_id>/archive.json`, in the new R2 bucket `agent-engine-files`. Then the object is emptied
  with `deleteAll()`. Reading a closed run's node runs comes from the archive. A queue job delivered
  again after the run has ended is skipped, so no node runs twice and no cost is recorded twice.
- **Locally:** `data/runs.sqlite` and `data/blobs/` (`localRunState`). In tests and gates the run
  tables sit beside the test database. The run tables are named `run_node_runs` and
  `run_state_values`, so they never collide with the old `graph_*` tables. Those old tables stay in
  D1, unused, until step 2's split migration drops them.
- **Workflows keep their own state.** On Cloudflare, step results and events are no longer mirrored
  into D1 (one write per step that nothing on Cloudflare read). **`workflow_instances` stays as the
  thin index** (one row per instance; written at start, pause and end), instead of a new
  `workflow_index` table. It has the same effect without a rename. The full step and event tables
  remain for the local engine only.
- **New bindings, no IDs:** `RUN_STATE` (Durable Object migration tag v3) and `FILES` (R2). Wrangler
  creates them at Archie's next deploy. Nothing was created remotely.
- **Flag:** a run that never reaches `finish` (an instance terminated by hand) keeps its object until
  someone closes it. It's tiny, but it's billed for storage.

## 2026-11-26 — Three databases (data layer plan, step 2)

- **Core stays `agent-engine`**, with its 0001–0025 history unchanged; it moves to
  `migrations/core/`. Two new D1 databases are added:
  - `agent-engine-facts` (binding FACTS): verification, universe, measurement and the opportunity
    engine; 21 tables, with claims' append-only triggers kept word for word;
  - `agent-engine-telemetry` (binding TELEMETRY): `run_log`, `trigger_stats`, `runtime_status` and
    `dead_letters`.

  Each new database starts from a baseline copied exactly from today's schema. The other append-only
  triggers (cost_events, revenue_events, pool_events, idea_thread) stay in core, unchanged.
- **One routing driver.** Each SQL statement goes to the database of the tables it names, using the
  placement map (`placement.ts`). A statement or a batch that names two databases is refused.
  This kept all 335 queries as they were. A test scans every SQL string in the storage package; only
  one crossed (the local engine's `steps_done` count), and it's now two statements.
- **Cross-database foreign keys removed:** `opportunities.run_id → runs` (core is rebuilt without it;
  the values are kept) and `run_log.task_id → tasks` (the telemetry baseline has no foreign key).
- **Core migration `0026_split` drops the moved tables.** Remotely they're empty. Locally, opening an
  older single-file `dev.sqlite` first copies every moved table's rows into its new file, so
  ingested Companies House data and the run log survive. It also drops the unused `graph_node_runs`
  and `graph_state_values` (superseded in step 1) and the workflow step and event tables, which are
  now local-only in `dev-runtime.sqlite`.
- **Local file names:** `dev.sqlite` stays the core file (rather than being renamed `core.sqlite`),
  with `dev-facts.sqlite`, `dev-telemetry.sqlite` and `dev-runtime.sqlite` beside it. Every script that
  reads `AE_DB` keeps working.
- **`pnpm cf:deploy`** applies migrations to all three databases. The deploy token needs R2 edit too
  (`docs/runbooks/deploy.md`).

## 2026-11-26 — Large bodies to R2 through one helper (data layer plan, step 3)

- **One helper, `packages/storage/src/bodies.ts`** (Archie's request), is the only code that decides
  inline or R2. A body of 8 KiB or less stays in its row; anything larger goes to `agent-engine-files`
  (`data/blobs` locally, memory in tests), and the row keeps its key, size and SHA-256. Reads check
  size and hash and fail loudly. Only storage methods call the helper, so callers still get the plain
  body. A test fails if any code outside `packages/storage` names a `*_key` body column.
- **Always in R2:** letter PDFs (now stored as bytes, not base64; the API still hands back base64)
  and demo pages.
- **Inline or R2:** outbox and mailbox bodies, note versions, run log steps (tool calls and output
  together) and graph nodes' recorded model outputs. The run archive is self-contained.
- **Schema, plain `ADD COLUMN` only:** each body column keeps its name and `NOT NULL` and holds `''`
  when the body is in R2, beside new `_key`, `_size` and `_sha256` columns. Migrations: core
  `0027_bodies`, telemetry `0002_bodies`, each with a down file. Rows written before keep working
  inline. No table rebuilds were needed.
- **Rule 20:** the leak audit now also searches stored bodies (where the store can list them: locally
  and in tests).

## 2026-11-26 — Cheap dashboard reads (data layer plan, step 4)

- **`daily_rollups`** (core `0028`, WITHOUT ROWID). Its key is `(day, revenue_path, playbook, mode,
  synthetic, dry_run)`, with `dry_run` included at Archie's request. Each cost or revenue event writes
  its rollup upsert in the **same batch**, so a rollup always equals the sum of its events. A
  duplicate event fails the whole batch and isn't counted twice. A graph run's end adds one to `runs`.
  Existing events are backfilled.
- **Live spend is `mode = 'live' AND dry_run = 0`**: never sandbox, probe or planner money, and never a
  dry run. Synthetic rows still count toward the caps (as before), so the budget gates bite in
  simulated worlds; real-money views exclude them.
- **Spend caps, the digest and Budgets read the rollups** whenever `since` is a day boundary, which
  covers all three. Steps the caps leave out (printing and postage) are taken off from their own
  events, a small indexed read, because step isn't part of the rollup key; that keeps
  `exclude_steps` a config choice, not baked in at write time. Any other `since` sums the events.
- **Revenue in the rollups:** Stripe test-mode money is stored as `dry_run = 1` (test money isn't
  real money).
- **KV cache, 60 seconds** (KV's minimum), for Home, unit economics, Board and the CRM list only. It
  runs after Access, and its key is the path plus the sorted query. The cost tracker, caps and Budgets
  never read it.
- **D1 sessions.** A GET reads through a session that starts from Archie's bookmark (cookie: one per
  database, HttpOnly, `/api` only), so Archie always reads their own writes. Any other request uses
  `first-primary`. Turning replication on is a dashboard switch per database (runbook). For Archie,
  near the primary, it helps little; it's there for the public x402 check.

## 2026-11-26 — Access app for engine.ejtech.co.uk; Access vars filled in

- **Access app "engine"** (self-hosted, destination `engine.ejtech.co.uk` only, policy "Archie only":
  Allow, Include → Archie's email, login method Cloudflare). It does not cover `ejtech.co.uk` or `www`,
  which serve the `agent-house` Worker. The earlier runbook assumed a domain-wide app that never existed.
- **`wrangler.jsonc` vars:** `ACCESS_TEAM_DOMAIN = https://mute-rice-0c6e.cloudflareaccess.com` (full
  origin: `access.ts` builds `${teamDomain}/cdn-cgi/access/certs` and uses it as the JWT issuer) and
  `ACCESS_POLICY_AUD` = the app's AUD tag. Neither is secret.
- **Deploy check tightened.** The first deploy's check passed on a 403 that came from the Worker's own
  lock while no Access app existed. It now requires both `/` and `/api/health` to redirect to
  `*.cloudflareaccess.com` without a login.

## 2026-11-26 — Batched writes (data layer plan, step 5)

- **`storage.unit(fn)`.** Every write inside `fn` is queued, then sent as one batch per database
  (core first). If `fn` throws, nothing is written. Reads inside it see the database as it was
  before, so it's used only for write-only stretches.
- **Converted:**
  - **The end of every agent step** (`runner.execStep`): the budget settlement, the task cost and the
    task's advanced state go in one core batch, and the run log in one telemetry batch. The
    spend-cap check now runs right after that batch, so a cap hit can't throw away the step's
    records.
  - **After a tool call:** the effect's result, the task cost and the call's cost event go in one
    batch, so none can be written without the others.
  - **A graph node's writes:** its state values go in one call (one transaction) to the run's
    Durable Object (`putMany`); the run cost and the infra cost event go in one core batch.
- **Kept separate on purpose:**
  - the rule 17 effect pre-write and the budget reservation, both recorded before the call;
  - each model call's cost event, written as the call returns, so the live tracker is never behind.
- **Measured** (one sme_outreach run to its approval gate, 3 steps): core writes went from 15 to 11,
  that is from 5 per step to 3 per step plus the two status changes. Telemetry stays at one per step,
  now a batch. `apps/api/src/batching.test.ts` keeps these limits.
- **Not converted yet** (each makes a few single writes; flagged in the report): outreach send
  internals, `decide()`, `storeSignals` with its Board tile, the idea-card store, an experiment's
  end, and letters with their print batch.

## 2026-11-26 — Deploys never create resources; migrations run before publish

- **KV namespace `agent-engine-cache`** (id `87778fcc88174364b8c33372511edfcc`) created from a cloud
  session; the `CACHE` binding is pinned to it. The FACTS and TELEMETRY D1 ids (created by the deploy of
  2026-11-26) are pinned too. Why: deploy run 4 failed because wrangler tried to create the KV namespace
  and the GitHub token has no KV permission. Keeping the token unable to create resources is deliberate.
- **Guard:** `apps/api/src/wrangler-config.test.ts` fails CI if any D1/KV binding lacks an id, an R2
  binding has no bucket name, a Durable Object class has no migration, a binding names an agent-house
  resource, or the Access vars are malformed.
- **`cf:deploy` applies D1 migrations first, then `wrangler deploy`.** A failed migration now leaves the
  old code live instead of new code on an old schema. Migrations must stay additive.
- **Access check:** `/` must redirect to `*.cloudflareaccess.com`; `/api/health` may answer 3xx, 401 or
  403 (Access answers non-browser clients with 401 when Managed OAuth is on).

## 2026-11-26 — Index audit (data layer plan, step 6)

- **Method.** Every query was explained against its own database with `EXPLAIN QUERY PLAN`: the 121
  that a synthetic run and the dashboard pages actually executed, plus every fixed SQL string in
  `packages/storage`, 282 in all. Queries with a full scan went from 72 to 22; the 22 left are on
  small, bounded tables. The report is `docs/gates/data-layer-explain.md`, and
  `apps/api/src/explain.test.ts` fails if a main dashboard page fully scans a growing table.
- **Added indexes** (migrations core `0029`, facts `0002`, telemetry `0003`, each with a down file):
  - core:
    - `tasks(created_at)` and `tasks(entity_ref, created_at)`, where `entity_ref` is a new virtual
      column computed from `source_ref`; `tasks.forEntity` now does an exact lookup instead of a
      `LIKE '%:entity:N'` scan;
    - `outcomes(observed_at)`, `outcomes(opportunity_id, observed_at)`, and a partial covering
      `outcomes_arms` for the holdout counts;
    - `outbox(created_at)` and `outbox(entity_id, created_at)`;
    - `decisions(decided_at)`, `review_sessions(decided_at)`, `site_claims(updated_at)`,
      `alerts(acknowledged_at, id)`;
    - `decision_log(graph_id, at)` and `decision_log(at)`;
    - `experiments(market_key, started_at)` and `experiments(status)`;
    - `playbook_examples(playbook, step_id, id)`, `owner_approvals(created_at)`,
      `idea_cards(hypothesis_id, created_at)`, `letters(entity_id, created_at)`,
      `scout_signals(observed_at)`, `payments_ledger(rail, created_at)`;
  - facts: `runs(status)` (every claims query checks for rolled-back runs),
    `module_runs(module, created_at)`, `claim_rejections(rejected_at)`,
    `quarantined_matches(resolved_at, created_at)`;
  - telemetry: `dead_letters(resolved_at, received_at)`.
- **Dropped only indexes that are provably redundant:** `cost_events_at`, because
  `cost_events_spend` starts with the same column, and `claim_observations_claim`, because the table's
  key starts with `claim_id`. 23 other indexes weren't used in the sample. They're kept, because a
  sample can't prove a path never runs; for example, `verified_fact_versions_pit` serves point-in-time
  queries.
- **WITHOUT ROWID** (rebuilt by copy, drop, create, copy back, so rows are kept):
  - facts: claim_observations, signal_values, universe_members, drift_metrics, ingest_progress,
    dropped_fields, source_pauses;
  - telemetry: trigger_stats;
  - core: cohort_members, followups.

  `daily_rollups` and the run store's tables were created that way. Wide-row tables were left as
  they were.
- **Fixed on the way:** Needs you's "recent" list now reads newest first from `decided_at`. Before, it
  came back empty when 30 or more decisions were open.

## 2026-11-26 — OpenUI not adopted; cockpit UI built in-house (plan awaiting approval)

- **What:** OpenUI (Thesys generative UI) was installed and reviewed for the Home cockpit, then dropped
  at Archie's call. The cockpit is planned in-house in `brain/build-reports/cockpit-ui-plan.md`.
- **Why:** its dashboards run model-written scripts (breaks rule 4, all maths in code), send data-tool
  results to Thesys's servers when scripts run, and add a third-party key and vendor storage, all for a
  single-user dashboard over known data.
- **Kept from it, as our own code:** layout as data (Zod-checked JSON), one registry of read-only panel
  queries, panels that load and fail on their own, and its chart vocabulary (KPI with change vs the
  previous period, funnel, leaderboard, segmented bar, heatmap, small multiples, filter bar).

## 2026-11-26 — Cockpit U1: choices made while building (plan `brain/build-reports/cockpit-ui-plan.md`)

Approved by Archie before the build: Recharts; runway = pool balance ÷ 7-day average live spend; light
theme only (CSS variables); default view last 30 days, live only, compare on. Made during the build
(each one is in the U1 gate report for Archie to confirm or change):

- **Runway, exactly.** Pool balance = every `pool_events` row (top-ups *and* adjustments, because an
  adjustment corrects a top-up) − live spend since the day of the first pool event. The average is the
  last 7 *complete* days (today is partial). Days left are rounded to 0.1; "top up by" = today + whole
  days left. No top-up recorded → "–" and "record a top-up in Controls". Live = mode 'live', synthetic
  0, dry_run 0, whatever the simulated switch says.
- **Never cached** (always live): `runway`, `spend_split`, `playbook_board` (they read caps or the pool),
  plus `health` (the kill switch you just flipped must show at once) and `needs_you` (a cached queue
  would show an item again after you decide it). Cached for 60 s: `kpis`, `money_by_day`, `brief`,
  `live_runs`, `pipeline`.
- **Holdout:** panel rows that name a holdout company are dropped entirely, and arm/cohort fields are
  stripped. The aggregate "Ranked vs holdout" lift stays (it names no company).
- **The API does every sum the browser would have needed:** a `days` period parameter (the 7/30/90
  presets), a `share` per funnel stage, `bar_share` and `rank` on the leaderboard, a shared `scale_max`
  for small multiples, and a `value_kind` badge per chart or list.
- **Pipeline:** the first three stages count idea cards, the last two count revenue paths (revenue isn't
  recorded per idea), so there is no conversion rate between those two groups.
- **Leaderboard revenue** is attributed to a playbook through `revenue_events.task_id`; revenue with no
  task shows as "<revenue path> (no playbook)". Test-mode money is left out.
- **Decision cards** for drafts, print batches, plans and site publishing link to the full item instead
  of showing approve buttons: those need reading before deciding.
- **Recharts 3.10.1**, loaded only with the kit (its own chunk), so pages without charts don't pay for it.
- **Approvals static test:** kit code may post only to `/api/decisions/:id/decide`. Four older pages
  post approvals to their own routes (owner approvals, promote, board action, print batch); the test
  lists them, checks each records through the decisions path on the server, and fails on any new one.

## 2026-11-26 — What's live (checked read-only)

- **Live Worker: commit `e42272e`**, deploy run 6 (GitHub Actions, started by Archie, succeeded). Its
  version `dec9e95c` was deployed at 22:15:57 UTC. `e42272e` is the data layer's step 6 (`071b6f6`)
  plus a fix to the deploy workflow's Access check only.
- **Earlier runs:** run 3 (`1d7fbca`, step 2) succeeded and created the facts and telemetry
  databases. Run 4 failed (the KV namespace had no id). Run 5 (`2383bc4`) published the Worker, then
  its Access check failed. Runs 1 and 2 failed before publishing.
- **Remote migrations** (`d1_migrations`, read with SELECT only):
  - `agent-engine`: 0001–0029;
  - `agent-engine-facts`: 0001_baseline and 0002_indexes;
  - `agent-engine-telemetry`: 0001_baseline, 0002_bodies and 0003_indexes.

  That's every migration on the branch: the next deploy applies none unless a new one is added.
- **R2 bucket `agent-engine-files` exists.** It was created 2026-11-26 21:06 UTC by deploy run 3, so
  nothing was created now. `wrangler.jsonc` binds `FILES` to it, and `wrangler-config.test.ts` pins
  that binding exactly.

## 2026-11-26 — The website extractor is on the cost ledger

- **`ingestWebsites` meters its own model.** Every extraction call goes through the same
  `meteredModel` (priced with `costGbp`) and writes one cost event, plus its daily rollup in the same
  batch, as it returns. Labels: playbook `website_ingest`, step `website_extract`, and the ingestion
  run's id. A real model call is live and never `dry_run`, so it counts against the caps. The fake
  model's calls are marked synthetic.
- **The meter moved from `@ae/infra` to `@ae/verification`**, which infra re-exports unchanged, so
  the extractor and the agent runtime share one implementation without verification depending on
  infra.
- **A sandbox building its own synthetic world labels that setup as sandbox spend**
  (`costMode: "sandbox"`), so G3's "sandbox spend never appears as live" still holds. Other synthetic
  worlds (gates, rehearsal) record theirs as live and synthetic.
- **With this, every model call in the codebase writes to `cost_events`.**

## 2026-11-26 — Outreach sends commit in one batch

- **Tool handlers can queue their after-call writes** with `record(fn)`. The registry runs them in
  one unit together with the effect's result and the call's cost event, which means one batch per
  database, or nothing.
- **`send_email` uses it for everything that records the send:**
  - the outbox row (its id is fixed before the send, so the result can carry it);
  - the "sent" outcome and the follow-up;
  - on a blocked send, the blocked row and the contact-limit alert.

  With the effect's result, the cost event and its rollup, that's one core batch. The rule 17 effect
  pre-write stays on its own, before the provider is called.
- **If the batch fails, nothing is written.** The effect stays unknown, so a re-delivered job is
  refused instead of sending twice. A re-delivery after a successful send returns the first result
  without calling the provider.
- **Measured:** a send makes 2 core round trips (the pre-write and one batch); before, it made 5 or
  more. `send_email` has no price, so there's no task cost write; the batch would carry one if it had
  a price.

## 2026-11-27 — Daily cap for the website extractor

- **`website_ingest` gets a £5/day cap** in `infra.json`. The pricing behind it:
  - one extraction call is about 8,500 input + 400 output tokens on `claude-opus-5-5`, about £0.033;
  - a normal pilot run is about 100 companies (the pilot needs 50 leads a week), so about £3.30;
  - £5 leaves about 50% headroom.

  The full Greater Manchester universe (~10,000 companies, ~£330) would need a recorded spend-tier
  raise.
- **One check for everyone.** The daily-cap test (`dailyCapProblems`) now lives beside the model
  meter in `@ae/verification`, and the agent playbooks' `checkSpend` calls it.
- **How the pipeline uses it:** it checks before every extraction call. The call that crosses the cap
  is already recorded at call time, and the next call never runs. The run then stops cleanly (its
  claims so far stand) and raises a `spend_cap` alert. It doesn't pause the agent queue, which is for
  agent tasks.
- **What counts:** sandbox, probe and planner spend never count (live, non-dry-run spend only). The
  website cap also counts **real money only** (`realOnly`, which leaves out synthetic fake-model
  spend), so a 20,000-company rehearsal can't trip it. Agent caps still count synthetic spend, as
  before, so their budget gates bite in simulated worlds.
- **Flag:** the extractor sends whole pages with no size limit, so one huge site could cost more than
  the estimate. The cap bounds the day, not a single call.

## 2026-11-27 — Unknown sends on Needs you

- **Before this change**, a send whose after-call batch failed left:
  - the email sent once, no outbox row, and its effect `unknown` with an empty result, so the
    provider message id was lost;
  - nothing in `dead_letters` and no alert.

  An `uncertain_effect` decision did appear on Needs you at the next sync ("Check an action": it
  happened / it didn't / leave it), and the Health page listed it. The gaps:
  - no grace period, so a call in flight showed straight away;
  - no recipient, company or provider id in the decision;
  - "It happened" only marked the effect done, never writing the missing outbox row or outcome;
  - "It didn't happen" never queued the failed task again.
- **Now:**
  - The registry keeps the call's arguments with the effect (core `0030`, which also adds an index
    on `(status, started_at)`). It also keeps the tool's reported result, including the provider
    message id, when recording fails.
  - Effects still unknown after `uncertain_effect_grace_minutes` (15, in `decisions.json`) open one
    decision. It shows the tool, recipient, company, provider id and time, and is deduplicated by
    source.
  - For a send, **"Mark as sent"** writes the missing outbox row, outcome and follow-up, and settles
    the effect, in one batch, with no provider call. It uses the same `recordSend` as a normal send.
    **"Mark as not sent"** settles it as not happened and queues a failed task again, so it may try
    once.
  - **The safe default is "Leave it"**, so nothing is ever re-sent automatically. The recommendation
    is "Mark as sent" only when the provider gave a message id.

## 2026-11-27 — Per-page text limit for the website extractor

- **What the model sees:** each page's useful text, with scripts, styles, menus, sidebars, forms,
  inline SVG, iframes and cookie/consent banners dropped. Lines already seen on an earlier page of
  the same site (the same footer three times) are sent once. Then each page is cut to
  **6,000 tokens** (`verification.json` → `website_extraction.page_token_budget`). Tokens are
  estimated as characters ÷ 4.
- **Why 6,000:** calls average ~8,500 input tokens over up to 3 pages, which is about 2,600 tokens
  a page after ~600 tokens of prompt. 6,000 is about 2.3× the average, so normal pages pass
  untouched and only huge ones are cut. The worst case becomes ~18,600 input tokens a call, about
  £0.07 on `claude-opus-5-5`.
- **Headers and footers are kept** on purpose: they carry the company number, address and
  copyright year.
- **Only the model's input is cut.** The full page text still feeds every deterministic check and
  the evidence check.
- **Every cut is recorded** in the new `page_cuts` table (facts database, migration `0003`): run,
  company, page, original and kept tokens, and when. The run's stats also count `pages_cut`.

## 2026-11-27 — Gemini 4 Hydrogen for website extraction (built, not switched on)

- **Prices**, from Google's official Gemini Developer API pricing page
  (https://ai.google.dev/gemini-api/docs/pricing, which now redirects to
  aistudio.google.com/docs/pricing; no last-updated date shown), read on 2026-11-27. Paid tier,
  Standard, per 1M tokens:
  - input **$1.50**;
  - output **$7.50**, including thinking tokens;
  - context caching $0.075 (implicit only).

  They're in `models.json` beside the Anthropic prices, with their source recorded in
  `other_price_sources`. The config refuses a non-Claude price without a source, and refuses a
  non-Claude model for any agent role. The price table version is now `2026-11-27`.
- **The adapter** (`@ae/ports/gemini`) calls `generateContent`:
  - the key is in the `x-goog-api-key` header only;
  - structured output via `responseMimeType: application/json` + `responseJsonSchema`, with the
    extractor's existing schema (Hydrogen's model page lists structured outputs as supported);
  - thinking level LOW.

  Billed output is `candidatesTokenCount + thoughtsTokenCount`. Results are priced under the
  configured id `gemini-4-hydrogen`, so the meter, `cost_events` and `daily_rollups` use Hydrogen's
  price and the same USD→GBP rate (0.79). Only named fields are sent, so `meter` and other internal
  fields never reach Google.
- **The switch:** `models.json → website_extractor.model`. It's `claude-opus-5-5` today; set it to
  `gemini-4-hydrogen` to use Hydrogen, with `fallback_model` Claude. A Hydrogen call that errors or
  returns invalid JSON is retried once, then that page goes to Claude. Every attempt that returned a
  response is metered, failed Hydrogen ones included. Agents never use it.
- **Default stays Opus.** The quality comparison (`pnpm compare:extractors`) couldn't run: no keys in
  this session, and the key form can't store either provider's header. There's no evidence yet that
  Hydrogen is close to Opus.
- **Cost per call** (8,500 input + 400 output tokens):
  - Opus £0.033;
  - Hydrogen £0.012 with no thinking, about £0.015–£0.018 with 500–1,000 thinking tokens at LOW.

  A 100-company run would cost about £1.20–£1.80 on Hydrogen, against about £3.30 on Opus.
- **The £5/day `website_ingest` cap is unchanged.** It still fits Opus. If Hydrogen becomes the
  default, about £2.50 would keep the same ~50% headroom over a normal run. That's Archie's call.
- **Comparison attempt, 2026-11-27 16:23 UTC.** With `GEMINI_API_KEY` set (and still no Claude key),
  Hydrogen was run alone on 20 fixture sites. Google refused every call: 19 with HTTP 402 (prepaid
  credits depleted) and 1 with HTTP 503. Nothing was billed and there is still no quality evidence,
  so the default stays Opus. The request did reach Google with a key it accepted: the answer was a
  billing refusal, not 401 (bad key) or 400 (bad request). The script now writes no report when
  every call fails.
- **Second run, 2026-11-27 16:42 UTC (after credit was added).** Hydrogen alone on 20 fixture sites:
  - 69/70 fields right; the 1 wrong one dropped one of two job postings (the text it was sent had
    both);
  - 0 missing, 0 extra (the prompt injection was resisted), 0 errors, 0 invalid JSON;
  - £0.0038 a call on these tiny pages (~710 input tokens), about £0.013 at a real page's ~8,500
    tokens;
  - latency 3.1 s on average, 5.1 s at p90.

  Opus wasn't run (no Claude key), so the default stays Opus until both run on the same pages.

## 2026-11-27 — Cockpit U2: Home cockpit (U1 approved with changes)

Archie's answers at the U1 gate, now built:

- **Rule 22 means blind, not drop.** `toPanelResult` keeps rows about holdout companies and strips every
  field named arm, cohort, cohort_id or …holdout…, at any depth. Holdout drafts reach Needs you
  unlabelled. Totals include holdout money; only the lift figure compares the groups.
- **Needs you on Home:** the top 5 by money at stake, the open count beside the title, and "See all (N)",
  which opens the full queue in a new Home tab (`#/?tab=queue`).
- **Health and Needs you are never cached** (approved).
- **No `/api/layouts/home`.** `home.json` is checked with the full LayoutSpec by a Vite plugin
  (`apps/dashboard/layout-check.ts`) before every build and dev start; a bad file fails the build. The
  dashboard imports the JSON directly, runs only a light check (no Zod in the bundle) and keeps the
  built-in fallback.
- **Chart chunk accepted;** Home starts fetching it the moment it mounts.
- **The four older approval buttons move to `/api/decisions/:id/decide` in U3.**

Choices made while building:

- **Compare periods.** Both windows are [from, to): the previous one ends exactly where the current
  one starts. The real overlap was in `unitEconomics` (behind margin, cost to acquire and cost to
  serve): it had a start date but no end, so the previous period also counted every task created in
  the current period. It now takes an optional `until`, and `homeFigures` passes the window's end. The
  note names both windows' first and last days.
- **Simulated decisions.** A decision counts as simulated if its own flag says so, if its source task
  is simulated, or if its company was only ever drawn into simulated cohorts. In the gate's simulator
  world, the "SYNTHETIC TRADING …" leads still carry no flag anywhere: the companies come from fake
  Companies House files loaded through the normal pipeline. Not guessed from the name; open question
  for Archie (U2 report).
- **The brief's "waiting" count is the Needs you count** (same code), so the two always agree.
- **Home layout:** the leaderboard and spend split are full width (the leaderboard's table doesn't fit
  half a row); Runway (one column) shows one big figure and two compact lines so it stays level with
  the KPI row; Live runs shows up to 6 (with "See all" when there are more); single-panel sections
  have no heading of their own.
- **Home has three tabs** in the hash: Cockpit, Needs you (all), and Quality (every figure, the daily
  digest, "Data and today", "Quality, lift and unit economics"). Nothing removed.

## 2026-11-27 — Cockpit U3: the other pages (U2 approved with changes)

Archie's answers at the U2 gate, now built:

- **Simulated leads: option (b), test data only.** `markTestWorldLeadsSimulated` (apps/api/src/gates/
  test-world.ts) marks the test world's lead decisions simulated through a new storage method,
  `decisions.markSynthetic`. No migration, no guessing from names. An architecture test allows calls
  only from the test world: marking a real decision would hide it from Archie.
- **Production databases can't be written by the simulator or rehearsal loaders**, and a test proves it
  (tests/simulator-isolation.test.ts). There was no such path, so nothing was stopped for. Found on the
  way and reported: the deployed Worker's pre-cutover fake model includes the website extractor; it
  quotes real pages and invents nothing. Its file is now separate from the fake-website generator,
  which (with every other generator, gate and loader) is proved absent from the Worker bundle.
- **Leaderboard:** only playbooks with live money in the period, plus "Show all (N)". Today's cap spend
  doesn't count as activity (it includes simulated spend, as caps always have). One compact card per
  playbook on a phone.
- **Runway → Controls top-up form.** No form existed (only a gate ever wrote pool_events), so one was
  built: it opens a "record top-up" decision and records it through /api/decisions/:id/decide, with
  Archie's approval id on the pool event. Raising the pool raises what agents may spend, so it is an
  approval, like raising a spend tier.
- **Low runway:** below `low_runway_days` (packages/config/src/decisions.json, default 14) one "Top up
  or pause" decision opens; safe default = pause the task queue (spends nothing, rule 19). One per
  pool event: once raised (whatever the outcome) it never repeats until another top-up or adjustment
  is recorded. The runway maths moved to packages/infra/src/runway.ts, shared with the panel.
- **The four older approval buttons** (Budgets raise-tier, Controls promote, Board pin/kill, Letters
  batch) now resolve through /api/decisions/:id/decide. Things Archie starts himself first open a
  decision with POST /api/decisions/request, which approves nothing. The static test has no allow-list.

Choices made while building:

- **Ideas confidence** is the lowest current confidence among the card's evidence facts (the same rule
  as an opportunity's confidence). Columns: new = proposed or parked; approved = passed or
  budget_pending; executing = testing; earning = succeeded; killed = killed or failed. Held-back cards
  never appear. **Ask** stays a question on the card's page (a thread entry); routing it through
  /decide would close the card's decision.
- **Board heatmap:** rows are industries, columns what we'd sell (the market's field). Colour = the
  market's best live idea's expected profit per hour of Archie's time, scaled to the best market
  (estimated); number = agent spend there.
- **Inbox strip:** per playbook (or test, where a send belongs to one), counted in companies; reply and
  positive-reply rates are per company sent to.
- **Vault feed:** agent-written notes (author `agent:…`) from the last 7 days, with author, source count,
  ledger rows and labels.
- **One layout file per page** (ideas, board, crm, inbox, controls, vault), checked at build time like
  home.json, each with a built-in fallback. Not cached: the Ideas board (its buttons must never show a
  decision just made), plus the U2 list.

## 2026-11-27 — Cockpit branch brought up to date with claude/nifty-curie-91l1nq (merge, not rebase)

- **How:** `origin/claude/nifty-curie-91l1nq` (8 commits since e42272e, up to f58444d) merged INTO
  `claude/cockpit-ui-plan` as a merge commit, so no force push. Not merged the other way: Archie does that.
- **Conflicts, all resolved by keeping both sides:**
  - this file: every entry from both branches, by date (26 Nov, then 27 Nov; each branch's own order
    within a day);
  - `decisions.json` and the config schema: `uncertain_effect_grace_minutes` (15) and the £5/day
    `website_ingest` cap from main, `low_runway_days` (14) from the cockpit;
  - verification: main's behaviour unchanged (6,000-token page budget, Opus default, optional Gemini 4
    Hydrogen extractor, extractor on the cost ledger, spend caps). The cockpit's split also stays: the
    stand-in fake extractor in its own file, the fake-website generator a subpath export that never
    ships in the Worker. Main's new `scripts/compare-extractors.ts` now imports the generator from
    that subpath. Both held cleanly, so nothing needed Archie's choice.
- **Unknown sends on the cockpit (main e9b5fa1):** Needs-you rows carry the company link, the
  recipient and "what failed" (key-shaped text in a provider error is masked so the guard never has
  to refuse the whole queue). The compact row shows a Company link; Details shows what failed. The
  full queue now shows "what failed" even when the company isn't known. Mark as sent / Mark as not sent
  resolve through /api/decisions/:id/decide; the static approvals test still has no allow-list.
- **Board heatmap colour (Archie, U3 gate):** expected monthly profit per £1 of agent spend: for each
  live idea card, its expected profit (first year of the test) ÷ 12 ÷ the agent spend it plans (its
  test budget); the market takes its best card; colour is that scaled to the best market (estimated).
  The planned test budget is used rather than spend so far, because spend so far is usually £0 before
  a test runs. Profit per hour of Archie's time stays in the hover text; the number in each cell is
  still agent spend so far.

## 2026-11-27 — Key aliases (Claude key as EXTRACTOR_ANTHROPIC_API_KEY)

- **Aliases live in the catalogue.** A key may now list `aliases` in `keys.json` (config, not code).
  `ANTHROPIC_API_KEY` lists `EXTRACTOR_ANTHROPIC_API_KEY`.
- **`keys.ts` is the only place aliases are applied.** The model key, tool keys and the Keys page's
  "saved" status all try the main name first, then each alias. Hand-run scripts use `keyFromEnv`
  (environment or `.dev.vars`).
- **`pnpm compare:extractors` reads both its keys that way.**
- **An alias belongs to its own key only,** and no value is ever shown.

## 2026-11-27 — Extractor schema typed per field; first real Opus vs Hydrogen comparison

- **Why.** `website_extract` v1 sent `value: {}` (any JSON) in its structured-output schema. Anthropic
  rejects an empty schema with a 400, so every Opus call failed: the production default extractor
  could not have run at cutover. Gemini accepted it, which is why only Hydrogen had results.
- **`website_extract` v2.** Each fact is one `anyOf` branch per allowed field; `value` is typed from
  the field registry's `value_type` (string/date/enum → string, integer, number, boolean, array → list
  of strings; object is refused). The field name is a one-value `enum` (both providers accept it). A
  field-registry type change now changes the schema with no code change.
- **`idea_answer` v2.** The planner's answer schema had the same class of problem (no
  `additionalProperties: false`; `revise` an object with no properties). It now lists `revise`'s keys.
- **Guard.** `structuredOutputProblems` (`packages/ports/src/structured-output.ts`) checks a schema
  against Anthropic's documented structured-output limits (read 2026-11-27, fail closed on unknown
  keywords). `tests/structured-output.test.ts` checks every schema we send and fails if any call site
  sends a schema that isn't in its checked list. The Claude adapter also refuses a failing schema
  before making the call.
- **Script honesty.** `pnpm compare:extractors` prints each model's first error, stops calling a model
  after 3 errors in a row, and reports "didn't run (error: …)" rather than 0%.
- **Result, 2026-11-27 19:59 UTC, 20 fixture sites, same pages and v2 prompt for both:**
  - Opus 5.5: 70/70 fields right, 0 errors, £0.0068 a call, 2.3 s average (2.9 s p90);
  - Hydrogen: 69/70 (dropped one of two job postings), 0 errors, £0.0041 a call, 2.8 s (4.6 s p90);
  - both resisted the prompt injection (0 extra fields); the models agreed on 69/70 fields;
  - the whole run cost about £0.22.

  These are small synthetic pages; real pages are ~8,500 tokens. **The default extractor is unchanged
  (Opus).** Choosing it is Archie's call from `docs/gates/extractor-comparison.md`.

## 2026-11-27 — v4 plan approved (Archie), with amendments

- **What:** `PLAN.md` (the opportunity system: Opportunity = Problem × Segment × Route × Channel)
  approved. Decisions 1–5 as recommended:
  - a third data lane, `paid_own_use`;
  - v4 replaces v3 Milestone D;
  - opportunity #1 is the SME website path;
  - Florida is the first US state;
  - the allocator is advisory until 3 opportunities have real paid outcomes.
- **Amendments:**
  1. Opportunity #1's segment is limited companies matched to Companies House only (PECR); price is
     a bandit arm with two monthly retainer price points, which Archie sets.
  2. Google Places stores `place_id` only; other fields are re-fetched on demand.
  3. The per-contact cost covers LLM nodes only, and deterministic nodes use no model. Batch API +
     prompt caching apply to all non-urgent LLM work (≈ 4.1p a contacted business; Phase 4
     ≈ £155/month, Phase 6 ≈ £445–495/month; PLAN.md §10).
  4. `opportunities` → `lead_scores` by migration.
  5. The cockpit stays the in-house panel kit.
- **Checked against current docs (2026-11-27):** Anthropic's pricing page says batch and prompt-caching
  discounts combine, and batches finish within 24 hours (cache hits in a batch are best-effort, so
  batches use the 1-hour cache). Google's Places policy pages couldn't be read from the build session.
  Archie's place_id-only rule is implemented as given, and the exact terms get checked before Places
  connects (Phase 6).

## 2026-11-27 — v4 Phase 1: vault schema + source registry (built; gate passed, waiting for Archie)

- **Migrations:**
  - core `0031` renames `opportunities` → `lead_scores` (indexes renamed too; rows kept);
  - core `0032` adds the portfolio tables (problems, segments, routes, channels, opportunities,
    opportunity_stages, diagnoses, assets, judgements, market_packs, compliance_rules, inboxes, touches,
    replies) and widens outcomes, cost_events and suppressions with market/region;
  - facts `0004` adds businesses, external_ids, contacts, signals, sources, source_fetches, briefs;
  - telemetry `0004` adds the append-only audit_log.

  Every one has a down file and an up → down → up test.
- **The old lead accessor keeps its name** (`storage.opportunities`); only its SQL changed. The new
  portfolio accessor is `storage.portfolio`. This keeps the rename to SQL only, as PLAN.md §0.7 says.
- **Canonical business ID is deterministic:** `gb-ch:<number>` (upper case) for UK companies, so
  every existing claim and fact keeps its `entity_id` (= the `uk_ch` external ID). Region comes from
  the LAD code's nation letter. Industry comes from the first SIC code's division via
  `packages/config/src/industries.json`. The NAICS side of that file is a coarse hand mapping,
  **assumed** until checked against the official concordance before the US pack.
- **One `signals` table** (facts) holds engine signals (copied from `signal_values`, same store) and
  scout signals (copied from `scout_signals`, core, through two separate queries: no query crosses a
  database). The old tables stay, still read by their code, until Phase 3 moves the readers. That
  departs from PLAN.md's "views" wording, because `scout_signals` is in another database and a view
  can't cross it.
- **Problems are seeded from the 500 seed ideas in `packages/infra`, not verification.** One problem
  per industry × function × category gives 70 problems, all `sensed` with no evidence (rule 23). The
  rule-23 guard test caught the first version, which lived in the verification package. Scoring code
  still never reads the idea backlog.
- **Source registry** (`packages/verification/src/sources/registry.ts`, config
  `packages/config/src/sources.json`, 10 sources):
  - an unregistered source is refused, and a registered one is refused until it's connected for a
    named opportunity;
  - only the 5 sources in use before v4 start connected;
  - fetches are cached until the source's freshness target, with bodies through the storage body
    helper (inline or R2; the body-key guard test caught a first version that handled keys outside
    storage);
  - `id_only` sources never store a body;
  - a changed response shape marks the source `schema_drift` and stops fetches;
  - a paid call writes a cost event at call time.
- **`paid_own_use` lane:** it's on sources, contacts, signals and opportunities from now on. Facts
  still use the two-value lane until Phase 2 wires the third lane through the query layer and tool
  registry (with x402 refusal tests).
- **Gate:** `pnpm gate:v4 --phase 1` → `docs/gates/v4-phase1.md`, 10 of 10 on the synthetic world.

## 2026-11-28 — Before v4 Phase 2 (Archie): bundle, CI and a pre-deploy rehearsal

- **Build reports never ship in the Worker.** `scripts/gen-brain.ts` leaves out
  `brain/build-reports/` (they quote simulator markers like "SYNTHETIC TRADING"). Locally the Vault
  still reads them from disk. On the Worker the Vault shows the remaining 6 notes.
- **CI tests what deploys.** Both `ci.yml` and `deploy.yml` run `pnpm gen:brain` before typecheck and
  tests, so the simulator-isolation test checks the regenerated bundle, not the committed copy.
  `tests/brain-bundle.test.ts` pins both.
- **Pre-deploy rehearsal on a copy of production.** `pnpm cf:deploy` (the GitHub deploy and the
  laptop fallback alike) runs `pnpm rehearse:prod` first. It:
  - exports each production D1 database (`wrangler d1 export --remote`, read-only; Cloudflare's docs
    say an export holds up other requests to that database while it runs);
  - loads the exports into local SQLite;
  - applies every pending migration, runs the v4 backfill and re-runs the v4 Phase 1 gate on the copy
    (in an "existing data" mode: checks are 100% of what exists, and the lead count must equal the old
    table's).

  Any failure exits non-zero, so nothing migrates or publishes. The copy is deleted, and only counts
  are printed. Database names are read from `wrangler.jsonc` at run time: the U2-gate guard that
  production names appear only there still holds.
- **Found while building it:** a D1 dump lists tables in any order, so it's loaded with foreign-key
  checks off (as D1's import defers them). SQLite's own foreign-key check then runs on the copy and its
  count is reported.
- **Not done yet: the production backfill.** Deploys apply the v4 migrations (empty tables); filling
  them in production is a separate step for Archie to decide (recommendation at the Phase 2 gate).

## 2026-11-28 — v4 Phase 2: the guardrail layer (built; gate 17/17, waiting for Archie)

- **The third lane, end to end.** `Lane` is `open | paid_own_use | licensed`, and facts take the most
  restrictive lane of their claims.
  - A paid claim agreeing with an open one still makes the fact `paid_own_use`. That's deliberately
    cautious: the field is dropped from x402.
  - facts `0005` and core `0033` rebuild the eight tables whose CHECK named two lanes, keeping rows, child
    rows, indexes, append-only triggers and the generated `entity_ref`. Foreign-key checks are deferred,
    per Cloudflare's D1 guidance (no table here cascades).
  - x402 and the human check are refused for any non-open lane, and the query layer also drops any
    non-open fact for them.
  - A `paid_own_use` task or graph may act externally (our own outreach) but never serve a customer, and
    a tool can't even be declared `serves_customer` with that lane.
  - `apps/api/src/gates/v4-paid-lane.ts` proves it end to end, through the paid x402 HTTP route.
- **`packages/guardrails`** (deterministic, no model, read-only to agents):
  - `comply@1` with packs `uk@1` (12 rules) and `us@1` (10 rules) in `market-packs.json`. Each rule
    has a pass and a fail test, and unknown means no.
  - scoped suppression (address, domain, entity, business) that only grows: there is no remove anywhere;
  - opportunity, day and stage caps as budget-book scopes;
  - inbox warm-up limits (10 a day, doubling weekly while healthy, capped at 40);
  - seven circuit breakers as a pure function over events. A trip pauses its target, records a
    `breaker_trips` row (core `0034`), writes the audit log and opens one decision whose safe default is
    "stay paused";
  - `checkSend`: every send check reads the suppression list itself and writes one audit entry with the
    recipient hashed and the guardrail bundle hash.
- **Compliance wording isn't checked against source yet.** `www.ftc.gov` and `ico.org.uk` were added to
  the environment's allowlist (Archie approved), but this session's fetch tool still couldn't resolve
  them, and a direct fetch was refused by the session's permission settings. The rules follow
  PLAN.md §6.2 as approved; each says `checked_against_source: false`. The legal check stays cutover
  Stage 0, before any real send.
- **Immutability.**
  - The rule-14 architecture test now covers guardrail writes (inbox limits, packs, breaker trips,
    source health, opportunity status). The gate proves it bites by planting a write and seeing CI fail.
  - Compiler rule 17 (`guardrail_state`) refuses any graph holding or writing guardrail state.
  - `.github/CODEOWNERS` covers the safety layer. It only bites once branch protection requires
    code-owner review (cutover Stage 1d): turn that on before Phase 4's first send.
- **Departures from the plan:**
  - The existing UK outreach checks in `packages/infra/src/outreach.ts` stay where they are and still
    guard `sme_outreach`. The new `comply@1` is what the v4 send node (Phase 3) will call. Moving the old
    checks without a new send path to test against would risk the working one.
  - Breaker "resume" is a decision option; acting on it lands with the send node in Phase 3/4.
- **Found while building:** a SQL dump must leave out generated columns (SQLite's own `.dump` does). If
  D1's export ever includes them, the rehearsal fails and the deploy stops (fail-safe).

## 2026-11-30 — Gate tests run on a fixed clock

- **What broke:** from 2026-11-30, nine gate tests failed with no code change. The synthetic world has
  fixed filing and file dates, and the tests ran it on the real clock, so its facts aged out.
- **Fix:** every test that runs a gate (the gate tests, plus the panel and phone-layout tests that reuse
  them, 25 files) calls `useFixedClock()` from `tests/fixed-clock.ts`. It starts `Date` at
  2026-11-27 12:00 UTC (the last green CI run) and lets it run forward at the real rate. It applies from
  the moment it's called, so module-level dates use it too, and it's restored after each file.
- **Why not vitest's fake timers:** they move the clock in steps on a timer, so it stands still during
  synchronous SQLite work and events got identical timestamps (two tests failed that way).
- **Why not thread a clock through the code:** about 184 production call sites read the clock; that is a
  large change with no product benefit. Production code is unchanged.
- **Checked:** `pnpm check` green on the real date; the 25 files also pass with the machine clock at
  2026-01-15 and 2028-03-01. The `pnpm gate:*` scripts still use the real clock (they record evidence
  at the time they're run).

## 2026-11-30 — v4 Phase 2 approved (Archie); merged with the default branch

- **Phase 2 gate approved** (17/17, synthetic). v4 Phases 1–2 merge into the default branch.
- **Backfill on production:** a one-off, idempotent job on the Worker, started from a decision card
  Archie approves, running the same code as the pre-deploy rehearsal (`rehearse:prod`). Built at the
  start of v4 Phase 3.
- **Compliance wording stays marked "not checked against source".** Checking each rule's wording
  against ico.org.uk (UK packs) and ftc.gov (US packs) is a **hard blocker before any real send**
  (cutover Stage 0).
- **Branch protection with code-owner review must be on before Phase 4's first real send.** Remind
  Archie at the Phase 4 gate.
- **Fixed clock extended to v4:** the v4 Phase 1 and Phase 2 gates had no tests (they ran only through
  `pnpm gate:v4`); each now has a CI-sized test. Those, the paid-lane test and the prod-rehearsal test
  call `useFixedClock()`. The 29 test files that run gate code pass with the machine clock at
  2026-01-15 and 2028-03-01.

## 2026-12-01 — Integrations Phase I0: plan written (no code)

- **What:** plan for Exa, Apify, Smartlead, GitHub and the Coinbase x402 buyer, all behind the tool
  registry: `brain/build-reports/integrations-plan.md`. **Stopped for Archie's approval.**
- **MCP transport:** `@modelcontextprotocol/client` called directly from tool handlers, not the Agents
  SDK `addMcpServer` (that needs a Durable Object per Agent and exposes every tool a server offers).
- **Found in the audit (fixes proposed for I1, all CODEOWNERS files):** paid read tools aren't covered by
  the kill switch (new `spends` flag); fixed price per call only (new `max_cost_gbp` with
  reserve/settle); a replayed effect comes back marked trusted; rate limits are per isolate (money stays
  capped by `BudgetObject`).
- **Departures from the brief, for Archie to decide:** no Google Maps scrapers on Apify (Google's terms
  and the place-ID-only rule); Smartlead built as v4 Phase 3's email adapter; `CdpX402Client` set to the
  `exact` scheme only with a database-backed spend tracker (its defaults are no cap, an in-memory
  tracker, and `upto` on).
- **Docs:** exa.ai, apify.com, smartlead.ai and coinbase.com are blocked from the build session. GitHub
  docs and the CDP SDK source (npm, 1.62.0) were read directly; Exa, Apify and Smartlead from search
  summaries only, marked as such. Each phase re-reads its docs first.

## 2026-12-01 — Integrations plan approved (Archie)

- **All six I0 decisions approved as recommended:** Exa and Apify in `paid_own_use`, no Google Maps
  scrapers, Actors approved by name; Smartlead with the engine owning every touch, built inside v4
  Phase 3; Smartlead runs warm-up under our hard cap; GitHub read tools now, PR creation behind a flag
  that's off; x402 buyer testnet only; order I1 → I2 (Exa first) → I3 in Phase 3 → I4, I5.
- **Additions:**
  1. I3: a suppression or opt-out landing after a lead is queued in Smartlead removes or pauses that
     lead before it sends (gate test: queued, then suppressed, never sends).
  2. I3: open and click tracking off on every campaign (PECR); a config check refuses either. Measure
     on replies and demo-page visits only.
  3. Sending domains, Smartlead inboxes and warm-up start now (cutover Stage 6). **Smartlead's warm-up
     replaces the manual warm-up schedule in PLAN.md §9**; `guardrails.json` warm-up limits stay the
     hard cap.
  4. Docs hosts for Exa, Apify, Smartlead and Coinbase added to the build environment's allowlist; each
     service's docs are re-read first-hand at the start of its phase.
- **First-hand re-read changed the plan:** Exa's tools are now `web_search_exa` / `web_fetch_exa` (no
  company-research tool), and Exa's `agent_run` is on by default with a key and can buy email/phone
  enrichment, so it's never pinned (config test). Apify's `call-actor` takes `maxTotalChargeUsd` and
  `maxItems`, so the run cap works over MCP; the Actor name always comes from our config.

## 2026-12-01 — Integrations Phase I1 built: MCP port, config, keys, registry fixes (gate 12/12)

- **What:** `McpToolClient` port (fake + real adapter on the official `@modelcontextprotocol/client`
  2.3.1), `integrations.json` with cross-checked loading, schema pinning (`pnpm integrations:pin`), the
  integration handlers (`packages/infra/src/integrations.ts`), new keys and the Exa source, and three
  registry fixes. Gate: `docs/gates/integrations-I1.md`. **Stopped for Archie.**
- **Registry fixes (CODEOWNERS files, for Archie's review):**
  - `spends` on `ToolRegistration`: a tool that costs money runs dry under the kill switches and in the
    sandbox, like an external one, but isn't limited to the operator role (rule 9).
  - `max_cost_gbp`: the registry reserves the maximum on the hard budget before the call and settles the
    real cost after. On an unknown failure the maximum stays counted as spent (never under-count money);
    when nothing happened it's released. A variable-cost tool can't run live without a budget port.
  - The `untrusted` mark is stored with each external effect (core migration `0035`) and handed back on a
    rule-17 replay.
  - A spending tool may report its real cost per call (£0 for a fetch-cache hit).
- **The official MCP client runs in workerd** (tested: a Wrangler-bundled Worker calls a fake server in
  Miniflare). The plan's choice (no Agents SDK, no Durable Object) holds.
- **Exa's tools ship unpinned**, so they can only run dry. They go live in I2 after Archie runs the pinning
  run with his key and merges the reviewed pins.
- **`EMAIL_API_KEY` is now `SMARTLEAD_API_KEY`** with `EMAIL_API_KEY` as an alias (a value saved under
  the old name still works). `send_email` and the v3 Phase 5 gate use the new name.
- **Smaller choices:**
  - the MCP transport never opens the server-to-client event stream (GET is answered locally with 405),
    so no server-initiated message arrives and no stream outlives a call;
  - an oversized response is refused, not cut short;
  - a schema change opens a `schema_drift` decision (deadline 168 h, safe default "stay paused");
  - the source registry gained `metered_by_caller` so a tool call isn't costed twice;
  - the pin check runs only before a real network call (a cache hit needs no server).

## 2026-12-01 — Integrations I1 approved; Archie's two fixes; I2 (Exa only) built (gate 13/13)

- **Fix 1 (lanes):** `send_email` allows `paid_own_use` (its own outreach, never a customer deliverable),
  so research done with Exa can lead to a send. The graph's send step follows, because it uses
  `send_email`'s registration (the v4 Phase 3 `send` node will reuse it). Customer tools (`send_report`,
  the claim tools) stay open-only; the x402 and human-check callers still refuse paid data.
- **Fix 2 (no double charge):** any tool with `max_cost_gbp` is effect-recorded before it runs (rule 17).
  New config field `max_charge_arg` makes the handler pass our cap as the provider's own per-run maximum:
  GBP→USD at `models.json` `usd_to_gbp`, rounded down to the cent, never settable by the caller. A
  variable-cost tool without it is refused by the config check.
- **I2, Exa only:**
  - per-tool `args` in config (anything undeclared is refused): at most 10 results and one https page
    per call, so the price per call stays fixed; people searches (`category:people`, which searches
    LinkedIn) and personal social profiles refused;
  - a response parser per tool (`integration-parsers.ts`) that drops authors' names, and pauses the
    source when Exa's format changes;
  - fixtures built from Exa's own server source (no key in the build session).
- **Three gaps found and fixed:**
  - the key is scrubbed before a response is cached;
  - parsed tools give the source registry a fixed fingerprint (one source, two shapes, and empty lists
    would otherwise have tripped false drift on the first fetch after a search);
  - a spending tool that fails after it may have reached the provider records its price, never £0.
- **Still not live:** Exa's tools are unpinned (dry only), and the `exa` source isn't connected.

## 2026-12-02 — v4 Phase 3 built: core nodes, Batch API, evals, Smartlead (gate 22/22)

- **What:** the eleven core nodes in a new package `@ae/nodes`, the Batch API with prompt caching
  (model-jobs queue), ten synthetic eval sets under `evals/`, Smartlead as the `EmailSender` and `Inbox`
  adapters (integrations I3) and the decision-gated production backfill. Report:
  `brain/build-reports/v4-phase3.md`; gate `docs/gates/v4-phase3.md`. **Stopped for Archie.**
- **Archie's rules held:**
  - Exa facts are `paid_own_use` (claims take their source's lane) and never reach x402;
  - open work can't use Exa (opportunity #1 stays open);
  - a lead queued at Smartlead and then suppressed is pulled before it sends;
  - open and click tracking are off on every campaign (config and read-back).
- **Choices:**
  - nodes in their own package (`guardrails` already uses `infra` in its tests: a loop otherwise);
  - Smartlead over REST, not its new hosted MCP server;
  - a 5-minute suppression sweep as a safety net behind the immediate pull;
  - Smartlead's account passwords dropped in the adapter;
  - batch custom ids hashed to the API's character rule.
- **Not built yet:** linking our inboxes to Smartlead account ids (needed before Phase 4's live step);
  a Smartlead complaint feed (Smartlead has no such event).


## 2026-12-03 — v4 Phase 4 built: opportunity compiler, lifecycle, opportunity #1 (gate in `docs/gates/v4-phase4.md`)

- **What:**
  - Archie's five additions: one `suppress()` from every surface, the sweep re-reading campaigns,
    hostile replies counted as complaints plus the weekly Postmaster card, the real-model eval
    precondition, and Controls → Inboxes;
  - the opportunity config schema, compiler and lifecycle;
  - opportunity #1 as a config, signed by one `opportunity_contract` card;
  - a 50-touch dry-run smoke test through the compiled graph.

  Report: `brain/build-reports/v4-phase4.md`. **Stopped for Archie.**
- **Choices (why in the report):**
  - The config's `daily_max_gbp` must be at or below the global daily cap. Stage caps must add up to
    the budget or less.
  - The compiled graph covers one company and ends at `send`. Replies stay on the shared inbound path;
    the policy's depth limit of 10 is part of the safety layer and wasn't raised.
  - Order: `comply` before the approval; only the suppression and cooldown checks between the approval
    and `send` (the L1 rule).
  - The graph compiler counts `write_message@*` and `brief@*` as writers and `verify@*` as their
    checker (rule 8).
  - A stage with no pass rule passes when its days run out.
  - "Too little data" extends a stage once, and only when the stage ran out (a kill rule still kills).
  - A rule naming an unknown metric fails closed.
  - Diagnosis thresholds are in `lifecycle.json`. The cold-email reply benchmark (3%) is assumed.
  - Asset kinds in the config are the `assets` table's kinds (the draft schema's `list` kind dropped).
- **Findings:**
  - The footer's opt-out wording ("reply 'no thanks'") fails the UK pack's opt-out check: Archie's call.
  - Payments aren't linked to v4 opportunities yet: needed before `distribute`.
- **Not done:** the compiled graph isn't hosted in the Workers runtime yet. That needs a draft card for
  opportunity approvals and batch waits that sleep and resume. Archie chooses between building it next
  and running the first 50 sends on the hand-built fallback.


## 2026-12-03 — Phase 4 approved: footer wording, sales-linked precondition, Phase 4b next

- **Footer (Archie):** `infra.json` → `sender.opt_out_text` and `smartlead.json` →
  `unsubscribe_text` now say: If you'd rather not hear from me again, just reply "stop" or "no thanks"
  and we won't contact you again.
  - The UK pack is unchanged. A test proves both texts pass `uk.opt_out` with the real composed email.
  - **One punctuation change from Archie's wording:** double quotes around "stop" instead of single.
    The pack's pattern is `reply "stop"`, and the single-quoted `reply 'stop'` doesn't match it.
- **Sales linked before `distribute` (Archie, hard precondition):**
  - `salesLinkage()` in `packages/opportunity/src/sales-link.ts` answers "not linked" for every
    opportunity until the linking is built (the phase after 4b).
  - The compiler refuses `distribute` and `serve` (rule `sales_unlinked`). `decide` returns `blocked`
    (or stays, for `serve → scale`).
  - `applyTransition` checks storage itself and throws on any move into distribute, serve or scale, so
    no caller can skip it. Added to CODEOWNERS and the read-only list, with `lifecycle.ts`.
- **Next:** Phase 4b, the opportunity draft card plus Workers hosting for compiled graphs, so the first
  50 real sends run through the compiled graph (Archie chose option a).


## 2026-12-03 — v4 Phase 4b built: compiled opportunity graphs hosted on Workers, the draft card (gate in `docs/gates/v4-phase4b.md`)

- **What:**
  - the `graph_run` workflow (Cloudflare's GraphRunWorkflow) now runs compiled opportunity graphs;
  - core nodes run through an injected host (`packages/nodes/src/opportunity-host.ts`);
  - a node waiting on its model batch sleeps and resumes;
  - the approval step opens one `opportunity_draft` card per draft;
  - approved email leads become touches of the signed opportunity, behind `OPPORTUNITY_GRAPH_ENABLED`.

  Report: `brain/build-reports/v4-phase4b.md`. **Stopped for Archie.**
- **Choices:**
  - A batch-waiting node sleeps 30 min between checks. After 48 checks (24 h) the run fails with nothing
    sent (`graph-policy.json`).
  - A draft card defaults after 6 days, before the run's 7-day approval timeout, so the default is
    recorded explicitly as "defaulted".
  - An edited draft is sent only if `comply` still allows it. It isn't re-fact-checked by the model
    (known bias 18).
  - Offer wording for the writer lives in `offer-copy.json` (assumed until Archie reads it).
  - The price arm is drawn from a hash of the company: stable, no model.
  - The hand-built path stays the default; holdout sends take the same route as ranked ones.
- **Fixed on the way:**
  1. On Workers, a dashboard decision for a graph-run task went to the old runner. It now reaches the
     waiting graph run.
  2. The graph's own cooldown check counted the touch's own task as "a draft in progress", so every
     hosted touch stopped at the cooldown. It now excludes itself, as the hand-built path does.
  3. A send refused by `send_email`'s per-minute limit failed its run: a draft Archie approved would
     have been lost if he approved more than about 30 in a minute. It now records nothing, waits a
     minute and retries (at most 60 times). The service's tool registry also runs on the service
     clock.


## 2026-12-04 — UK opt-out rule normalises quote marks; footer wording (Archie, Phase 4b approval)

- **What:** `uk.opt_out` is now version 2 (an approved pack change). Before matching, it turns straight
  and curly, single and double quote marks (and their low and reversed forms) into one mark, in both the
  email and the patterns. The patterns themselves are unchanged. The footer and Smartlead's unsubscribe
  text now read "If you'd rather not hear from me again, just reply 'stop' or 'no thanks' and I won't
  contact you again."
- **Why:** Archie's wording uses single quotes; the rule only knew `reply "stop"`.
- **Choices:** the change is a rule parameter (`normalise_quotes: true`), so the US pack's opt-out rule
  is untouched. The pack reference stays `uk@1`, so opportunity #1's config and its fingerprint don't
  change; the rule's own version (2) and `effective_from` (2026-12-04) record the change.
- **Tests:** `packages/nodes/src/__tests__/footer.test.ts`: the footer passes with "stop", 'stop',
  “stop” and ‘stop’; the rule still refuses an email with no opt-out wording.

## 2026-12-04 — v4 Phase 4c built: sales linked to opportunities (gate in `docs/gates/v4-phase4c.md`)

- **What:** every payment (Stripe claim checkout, renewal, refund, cancellation, products checkout,
  x402 call) is written through one function (`recordPayment` / `recordSale`) to the payments ledger and
  a new append-only sales ledger (`opportunity_sales`, migration 0037), attributed to an opportunity,
  version and email (touch), or kept as unlinked. Archie makes a **checkout link** per email on the CRM
  company page; it charges that opportunity's price for the email's price arm and carries the email to
  Stripe. The lifecycle's `paid`, `revenue_gbp` and `margin_per_gbp` now come only from linked sales.
  Report: `brain/build-reports/v4-phase4c.md`. **Stopped for Archie.**
- **Choices:**
  - Attribution order: the checkout link's email → the paying task's email → the business's most recent
    sent email within 90 days (`sales-link.json`) → unlinked (kept, alert). Refunds, renewals and
    cancellations follow the payment they undo. A live payment never links to a dry-run or simulated
    email; a Stripe test payment may (that's how the wire test runs on dry-run sends).
  - "Linked" (the `distribute` precondition) = the route has a sales path in `sales-link.json` AND a
    Stripe **test** payment has come through that opportunity version's own checkout link (the wire
    test), so the lock opens only on proof from the real deployment, not on a code flag. Each config
    version needs its own.
  - Test-mode, simulated and holdout sales never count as the opportunity's money; `paid` counts
    businesses whose payments, net of refunds, are above zero.
  - Products checkouts and x402 calls name no buyer business (the company in a report or check isn't
    the buyer), so they stay unlinked unless the checkout carried an email or `sales-link.json` lists
    the x402 endpoint for an opportunity (none yet). They raise no alert.
  - One new public page, `/claim/offer/<link>`, next to the existing `/claim/<slug>` (the checkout
    needs a page the buyer can open). Making a link is behind Access.
  - The checkout link's price is frozen when it's made and lasts 30 days; it is refused while either
    price is unset or assumed.


## 2026-12-04 — Archie's conditions for the public checkout page (4c approval), each tested

- **What:** `/claim/offer/*` approved as a public page on four conditions, built and tested in
  `apps/api/src/public-checkout.test.ts`:
  1. **Public host, never behind Access.** The Worker answers claim pages only on `PUBLIC_BASE_URL`'s
     host and never `/api` (or the dashboard) there; with no public host, claim pages answer nowhere.
     `pnpm cf:deploy` now runs `scripts/check-access.ts` before deploying: it reads the account's Access
     apps (Cloudflare API, read-only) and stops the deploy if any claim path on the public host would
     sit behind Access, or if the dashboard's `/api` would be bypassed. After deploying it probes the
     live host. Skipped while `PUBLIC_BASE_URL` is empty.
  2. **Unguessable, single use per business.** Tokens are 32 random bytes (43 base64url characters).
     A link is used once, atomically, when the buyer starts checkout (migration 0038, `used_at`); making
     a new link for a business retires its earlier unused one (`revoked_at`), so a business has at most
     one live link.
  3. **Noindex and rate-limited.** Every claim response carries `X-Robots-Tag: noindex`, a robots meta
     tag, `Cache-Control: no-store` and `Referrer-Policy: no-referrer` (the token is in the URL). Each
     visitor IP gets 20 requests a minute (`sales-link.json`; the Workers Rate Limiting binding
     `CLAIM_RATE_LIMIT`, a test keeps the two equal).
  4. **Only the business name, the offer and the price.** Plus what a buyer has to see to buy: the
     terms they agree to, the form and the legally required trading disclosure. No email, opportunity,
     price arm, company number or fact. Without a registered name it says "your business".
- **Choices:**
  - Access picks the most specific app for a URL; between "exact host, short path" and "wildcard host,
    longer path" the check doesn't guess: it ranks both ways and both must be a Bypass for Everyone.
  - Used at checkout start, not at payment: a buyer who abandons Stripe's page needs a new link
    (the cancel page says so). If starting the checkout fails before a session exists, the link stays
    unused.
  - The offer line is new config (`products.json` → `claim_site.offer_line`), not the cold-email offer
    copy (that one is "assumed" and written for the model).

## 2026-12-04 — An interested reply gets a reply with a checkout link (Archie's 4c approval, item 2)

- **What:** when reply handling (`handle_reply@1`: rules first, then the model on the words as
  untrusted data) classifies a reply to an opportunity's email as interested (`positive`), the runner
  drafts a reply with a checkout link for **that email's price arm** and puts it on the same **Email
  draft** card (`opportunity_draft`, titled "Reply with checkout link"). It works for the mailbox path
  and for Smartlead replies (`packages/infra/src/offer-reply.ts`; tests
  `apps/api/src/interested-reply.test.ts`).
- **Choices:**
  - **The link is made only when Archie approves** (or approves an edit). Before that the card shows
    the price in place of the link. Reject makes nothing; a card that defaults makes nothing and is
    recorded as defaulted, not as Archie's answer (rule 19). The card is answered once.
  - **Nothing is sent by the engine.** The approved reply, with its link and the usual footer, goes to
    the mailbox's **Drafts** (the Inbox page) for Archie to send, as the existing reply playbook does
    (post_reply is L0: drafts only). Sending replies automatically would need the cold-email send rules
    (cooldown, attempts) reworked for replies; not done.
  - The reply's words are Archie's wording in `offer-copy.json` → `replies` (marked assumed until he
    reviews it), not a model's, so there's nothing for the fact check to check. An edit that drops
    `{checkout_link}` still gets the link, at the end.
  - Falls back to the ordinary reply draft when the reply isn't interested, when the email wasn't an
    opportunity's, or while prices are unset. An opt-out is suppressed by rules first and never reaches
    this.
  - Making links by hand on the CRM company page is unchanged.

## 2026-12-04 — v4 Phase 5: costs per opportunity, price-arm learning, portfolio split, autonomy ladder

- **What:** cost kinds (acquisition / serve / build / overhead, config rules in `allocator.json`) and the
  opportunity id on every cost; a P&L per opportunity from the ledgers (`packages/opportunity/src/pnl.ts`,
  Home panel "Opportunity P&L"); a Thompson-sampling bandit choosing each email's price/offer arm
  (`allocate.ts`); an advisory weekly portfolio split (`portfolio.ts`, `infra/allocation.ts`); a
  per-node autonomy ladder R0/D1/S2/V3 (`infra/ladder.ts`, `infra/ladder-job.ts`; kept out of the scoring package so the rule-12 static check still covers all of it). Migration 0039.
- **Choices:**
  - Bandit: Beta(1,1) prior; each arm keeps a 10% floor until 30 sends (floor mass capped at 100%);
    success = positive reply until any arm has a sale, then checkout-link sales only (refunds net off).
    Seeded by the touch id, so it's reproducible. Holdout, synthetic, dry-run and later rows never count;
    holdout touches keep the hash so lift stays measurable.
  - Portfolio: floors first (£5 each, assumed), then 70/20/10 exploit/adjacent/explore; empty buckets pass
    on; 40% ceiling and stage caps; rank = margin per £ + reuse bonus capped at 0.5. Worked in pence.
    The week's total = min(weekly_total, 7 × global daily cap, agent pool). **Advisory**: one
    `budget_split` card a week (safe default: keep last week's), applied directly only after 3
    opportunities each have a real sale. The split is recorded, not enforced on spend; caps still hold.
  - Ladder: only `send` climbs, from D1. Demotion immediate on any breach; D1→S2 automatic; S2→V3 only by
    Archie's `autonomy_promotion` card (rule 14); never above the ceiling; synthetic evidence counts only
    inside a synthetic opportunity. **S2 doesn't skip review yet** (sample review not built).
  - First-year value of a customer = setup + 12 × mean monthly price.
- **Why:** PLAN.md Phase 5 (Archie's 4c approval, item 3). Advisory first because there's no real money
  data; the gate proves the maths on hand-computed fixtures.

## 2026-12-04 — Phase 5 approved: S2 lock, 20% post-send spot-check, prior, split rule, pause

- **What (Archie):**
  1. D1 → S2 stays locked until 50 real sends, edit rate ≤ 10% on his approvals, and zero comply, verify
     and complaint breaches. Promotion evidence excludes synthetic, dry-run, sandbox (and probe) and
     holdout sends (`packages/infra/src/ladder.ts`, `ladderEvidence({promotion: true})`; fails closed: a
     send counts only if its task ran on a live graph run). At S2 a send skips the Email draft card and a
     seeded 20% get a Sample review card after sending (`packages/infra/src/spot-check.ts`).
  2. Ranking prior 1 sale in 300 sends (`allocator.json` → `ranking.prior` Beta(1, 299)). Weekly total is
     his to set; floor and reuse values stay placeholders; the split is moot until a second opportunity.
  3. The split is advice only until at least two real opportunities have real revenue
     (`portfolio.applied_after_revenue_opportunities: 2`, was 3 with a sale).
  4. Pause new phases. Next work: only what the live cutover needs (Stages 6/6b, offer-page hostname).
- **Choices:**
  - The lock's numbers are enforced by the config schema (`min_real_sends ≥ 50`, `edit_rate_max ≤ 0.1`,
    breach maxima fixed at 0, `spot_check.share ≥ 0.2`), so a config edit can only tighten them.
  - The existing "approved without edit ≥ 90%" rule is kept alongside, so a high reject rate also keeps it
    locked.
  - An auto-sent draft is never written to `approvals` (that's Archie's answers only); the task records
    `opportunity_review.autonomy` (rung, spot_check) instead.
  - Demotion counts every answered sample review (dry-run ones included; simulated ones only inside a
    simulated opportunity): a flagged email always means "not ready". Promotion counts only real live sends'
    reviews.
  - Holdout touches, interested replies, sandbox/probe runs and drafts comply or the checker flagged always
    go to the card, whatever the rung.

## 2026-11-30 — Agent Engine OS, missions plan M0 (Foundations), built; gate passed, waiting for Archie

Plan: `brain/build-reports/os-missions-plan.md` (approved 2026-11-30, D1–D5). Gate: `docs/gates/os-m0.md`.

- **No missions table (D1).** A mission is a read model (`packages/infra/src/missions.ts`) over v4
  `opportunities` in approved/running/paused/scaled, plus running `experiments` (D3), each read from its
  own store and joined in code. Definitions, in plain words:
  - a step's **count** = distinct companies an agent *finished* that step for, on this mission;
  - **spend** = real cost events against the mission (live, not dry run); dry-run spend is shown apart;
  - **result** = real revenue only. With none, it says "none": no £0 "estimate" is shown as a result;
  - **tag** priority: earning > needs you > live > paused/running;
  - **targets** come from the `mission` block of a signed config; without one they're the
    `missions.json` defaults, labelled **assumed**.
- **The mission block** (`MissionBlock` contract: title, bet, targets, optional SIC and LAD codes) is
  read from `opportunities.config.mission`. v4's config is untyped until its Phase 4 spec, which takes
  this block in. No column was added.
- **One new table, `agent_actions` (telemetry).** Graph nodes write a start row and an end/fail row.
  - **Where:** role nodes in `runGraphNodeJob`; function nodes inside their durable workflow step.
  - **No duplicates:** action ids are built from run, node, iteration and phase, and a repeat id is
    ignored, so a replayed step or re-delivered job adds nothing (tested on a real `sme_outreach` run).
  - **The "why":** 2–3 short `{code, text}` reasons built in code from the node's structured output,
    capped at 90 characters, codes from a fixed list. Never raw model text.
  - **A refused row** (too many reasons, unknown code, too long, key-shaped text) is logged and
    skipped. The node carries on.
  - **Not covered:** frozen paths' nodes aren't in `mission-steps.json`, so they write nothing.
- **"Acting now"** = a start with no end or fail for the same run and node, within 120 s. That one rule
  drives the pill count and pulses.
- **Sector and place** live on `entities` only (facts `0006`). v4 `businesses` is derived from entities
  by id, so they're read through it rather than copied.
  - **Sector:** set at ingest (same function as the backfill), from the first matching 5-digit SIC.
  - **Place:** from the registered office's LAD, never guessed. Only the 10 GM boroughs are named today
    because every entity is in GM. Counties come from the ONS LAD-to-county lookup when the universe
    grows.
- **The Companies House SIC list** is checked in as `packages/config/src/ch-sic-codes.json` (731 codes)
  by `pnpm sources:sic`.
  - All nine mission codes are on it (test).
  - This session's environment was allowed `resources.companieshouse.gov.uk` (Archie approved the
    change) to fetch it.
- **Live feed:** `/api/live` (server-sent events) polls the feed every 3 s and closes after 55 s with
  a `retry` hint. The browser reconnects with `Last-Event-ID`.
  - **Fallback:** `/api/live/recent` takes over with 30 s polling when the stream never opens or fails
    3 times.
  - **Why this works on Workers:** their docs (checked 2026-11-30) say an HTTP Worker has no wall-time
    limit while the client is connected.
  - Never cached; simulated rows only with the setting on.
- **Engine sheet.**
  - **Dry run:** sets the global kill switch on.
  - **Pause queue:** uses the existing queue switch.
  - **Stop everything:** kill switch on and queue paused.
  - Each sits behind a confirm.
  - **Deviation from the plan:** Go live is a disabled button that says why (rule 9: dry run is enforced
    in this build; going live is a recorded decision at v4 Phase 4's first real send). The plan said it
    would raise a `go_live` decision that can't be approved; a decision that can never be approved
    would only clutter the queue.
- **Old pages** live under Engine › More at `/more/<page>`, unchanged and re-themed navy. Every old
  path redirects once (tested). `/` shows the old cockpit inside the new shell until M1 builds Command.
- **Theme:** tokens compile to CSS variables and a TS object (`pnpm gen:tokens`, freshness test).
  - Fonts are self-hosted (`@fontsource/*` 5.3.0, OFL), so there's no font call behind Access.
  - Old chart series that aren't sectors use a neutral grey ramp, so no sector ink or status colour is
    borrowed.
  - Dark only.
- **Home screen:** manifest, icons and `apple-mobile-web-app-*` tags. The manifest link uses
  `crossorigin="use-credentials"` so the Access cookie goes with it. Only Archie's iPhone can confirm
  the install (live pending).
- **Forced-failure hook:** `AE_FAIL_PANEL` (Node server only; a test checks the Worker never sets it).
- **Gate test isolation:** the M0 browser test saves screenshots with `AE_OS_SCREENS`, so the older
  layout test's `AE_SCREENS` doesn't add every page twice.

## 2026-12-01 — Country-aware sector and place (Archie approved C1–C5; C2 with the Census check)

Plan: `brain/build-reports/os-country-aware-plan.md`. Gate: `docs/gates/os-m0b.md`.

- **C1: on `businesses`, not `entities`.** Facts migration `0006` was rewritten in place (M0 was never
  merged or deployed) to add the columns to v4's `businesses` instead:
  - `sector`, `sector_source`, `sector_lane`, `sector_map_version`;
  - `place`, `place_kind`, `place_code`, `place_source`, `place_approximate`.

  `entities` is unchanged from v4. UK ingest now runs v4's own `businessesFromEntities` and classifies
  the companies it wrote in the same step. v4's refresh never touches the sector columns (tested).
- **C2: NAICS 2022, pinned.**
  - Every industry code carries its system and version (`IndustryCode`: `sic:2007` or `naics:2022`)
    and is stored as `system:version:code`.
  - US map: Dental 621210; Joinery 321911, 321918, 238350; Plumbing 238220; Electrical 238210; Cafes
    722515; Accountants 541211, 541213, 541219. All 13 drafted codes are on the Census NAICS 2022 list.
    Payroll (541214) and restaurants (722511, 722513) stay out.
  - The sector map version went to 2, so the backfill redoes everyone, with the same UK answers.
- **C3: counties as 5-digit FIPS (2020).** ZIP → county uses the Census 2020 ZCTA–county relationship
  file:
  - a ZIP is read as its 5 digits;
  - a ZIP with no matching ZCTA gets no place (`zip-without-zcta:<zip>`);
  - a ZCTA across county lines takes the largest land overlap and is flagged approximate
    (`zcta-majority:<zip>`).

  The code never treats a ZCTA as the ZIP. Only enabled states are loaded (`places.json us_states`:
  FL).
- **C4: "unclassified" is not "other".** A business with no industry codes is "unclassified". A UK
  company with no SIC codes was "other" in M0; that's the only intended UK change, and the synthetic
  world has none.
- **C5: Census files as versioned fixtures.**
  - `packages/config/sources/census/` holds the three downloads (NAICS 2022 xlsx; ZCTA–county 2020,
    stored gzipped; 2020 county gazetteer), with `manifest.json` giving each one's URL, date and the
    sha256 of the file as downloaded.
  - `pnpm sources:census` generates `naics-2022.json` and `us-places.json` from them with no network.
  - Tests check the hashes and never fetch.
  - This environment was allowed `www.census.gov` and `www2.census.gov` (the files live on the
    second).
- **US inputs.** US codes and ZIP come through a `UsInputSource` (from v4 Phase 6's sources, read as
  verified facts). Until then US businesses are "unclassified" with no place.
  - A sector from `paid_own_use` facts carries that lane in `sector_lane`.
  - x402 and the human report never read sector or place (static test).
- **Missions:** each mission has a `market` (UK or US), and the read model takes a market filter. The
  mission block now uses versioned `industry_codes` and `place_codes` (LAD or FIPS). A whole state's
  counties name the state.
- **UK parity test** (`tests/os-country.test.ts`): M0's rule is written out independently in the test.
  On a 2,000-row synthetic Companies House world every company keeps its M0 sector and place. The
  `M0b` gate runs it first and stops if it fails.
- **Branch protection: not set from here.** The cloud session's GitHub proxy refuses the
  branch-protection API path. The steps, and a bot identity so bypass can be off, are in
  `docs/runbooks/bot-identity.md`.

## 2026-12-01 — Before v4 Phase 3: the backfill dry run, Census hosts removed, branch rename prep

- **Production has no company data yet.** Read-only queries (SELECT only, through the Cloudflare API
  connection) found:
  - **facts database:** 0 entities, claims, facts and universe members, and no ingest runs;
  - **core database:** 0 tasks, leads and decisions; last migration `0030`.

  The Phase 1 import has never been run against production, so the backfill would change 0 real
  companies today.
- **Dry-run comparison with M0:**
  - `pnpm backfill:sector-place --compare-m0` (and `compareWithM0`) reads every Companies House
    company and reports what the country-aware classifier would change versus M0, by reason: no SIC
    code → "unclassified"; dormant (only SIC 99999), reported whether or not it changes; any other
    reason, which should be 0. It writes nothing and exits non-zero if any "other" change or place
    change appears.
  - On a 20,000-row synthetic rehearsal it compared 18,061 companies: 0 sector and 0 place changes. The
    synthetic files never produce a company with no SIC code or a dormant-only one, so real data is
    needed for those counts.
- **Census hosts removed** from the environment's allowed hosts (the fixtures are committed).
- **Branch rename to `main` (Archie renames it).**
  - The live docs now say `main`: the deploy runbook, and the branch-setup runbook (rewritten in
    Archie's order: rename → lock production to `main` with Archie as reviewer → machine account with
    Write only → branch protection with bypass off).
  - The CI and Deploy workflows and CODEOWNERS name no branch, so they need no change. `.github/` is
    in the safety layer, which agents can't edit anyway (rule 14).
  - Dated records (build reports, gate reports, older decisions) keep the old name as history.
- **Backlog started** (`docs/backlog.md`): migrate test databases once per suite instead of before
  every test.

## 2026-12-02 — prod:first-load built (first load only); ownership of v4 phases

- **Ownership (Archie):**
  - the integrations session owns v4 Phases 3–4;
  - this session owns M1, M2 and `prod:first-load`;
  - the two cross-branch fixes (core nodes on the live feed; sector and place left alone by the vault
    backfill) go in the integrations session's rebase PR onto `main`.
- **The Smartlead webhook is an approved exception** to "public routes stay as they are", on Archie's
  conditions: it refuses unverified requests, is idempotent, and returns 404 until configured.
  Archie adds it to CLAUDE.md.
- **`pnpm prod:first-load` (plan | rehearse | load | cleanup):**
  - loads a gated local import into an **empty** production companies database;
  - the monthly refresh is a separate design.
- **How a load runs:**
  - Exports data-only, one-line INSERTs (newlines in values written as `char(10)`) under D1's 100 KB
    statement limit, in ~250 MB chunks, in foreign-key and primary-key order. The same import gives
    the same load id.
  - Loads with `wrangler d1 execute --remote --file`; D1 applies a file all or nothing.
  - **Resumable:** a chunk not marked done is checked against the target's counts. Not applied →
    apply. Already applied → mark done (never twice). Anything else → stop for a person. A failed
    chunk is retried up to 5 times.
- **Refusals:**
  - the local gate isn't MET;
  - rows outside the companies database;
  - migrations behind;
  - the queue isn't paused;
  - the target isn't empty.

  `runs` is the one table allowed to have rows already (append-only, unique ids, written by the live
  Worker), so counts are checked against the starting baseline.
- **The rehearsal** creates a throwaway remote D1, migrates, loads, verifies, compares and deletes it,
  even after a failure, except when stopped part-way (then the same command resumes it, or `cleanup`
  deletes it). It writes `docs/gates/first-load-rehearsal.md`.
- **Read-only connections:** `readOnlyDriver`, and `httpReadOnlyD1` / `wranglerD1().select`, accept one
  SELECT only (tested).
  - `backfill:sector-place --compare-m0 --target production` uses them.
  - Run from this session against production on 2026-12-02: 0 companies, 0 changes (production is
    still empty).
  - This session's Cloudflare access stays read-only (Archie).
- **Measured:** the export's SQL is ≈ 0.8× the database size, not the 1.3× first estimated. The plan's
  estimates were updated.
- **Website ingestion (cutover Stage 4b) comes after the first load.** It writes model costs to the
  core database, which a first load doesn't carry, so the loader would refuse.

## 2026-12-04 — First load refuses while Companies House keys are set in production

- **What:** `pnpm prod:first-load load` refuses to start while `CH_API_KEY` or `CH_STREAM_KEY` is set
  on the production Worker, and checks again before every chunk. A key appearing mid-load stops it
  before the next chunk; the rerun resumes once the key is removed. If it can't check, it refuses.
- **Why:** pausing the queue doesn't stop `poll_fallback`, the change feed, `company_events` or
  `reverify`, and with those keys they write company data into the database being loaded. The
  runbook now lists the real safety conditions: no Companies House keys in production, kill switch on,
  four dashboard buttons left alone, plus the pause.
- **How it checks:** the Worker's secret names (`wrangler secret list`: names only, never values), plus
  any of the two names appearing in `apps/api/wrangler.jsonc`.
- **Follow-up:** backlog #2. The queue pause must stop every job that writes company data, or be renamed.
  It's a precondition for the first live send (v4 Phase 4 gate), owned by the integrations session.
- **Who:** Archie, 2026-12-04.

## 2026-12-05 — Outbound overhaul approved (PLAN-outbound.md, D1–D9)

- **What:** Archie approved the outbound plan. The new-phase pause of 2026-12-04 is **lifted for the
  outbound overhaul only** (phases 1→7 on fakes; stop before Phase 8 spends and before Phase 9 sends).
- **D1:** the integrations and `prod-first-load` branches were merged as their own commit (tag
  `outbound-phase-0`), passing the full protocol before new code.
- **D2 — overrides integrations decision 1 ("no Google Maps scrapers") and the place-id-only rule, for
  `treg_local_business` only.** Google Maps listings come in through treg/MapsData, lane
  `paid_own_use`, tier 4. Never stored: review text, reviewer or owner names. Free-mail and (UK)
  unmatched addresses are dropped (a flag is kept). Rows never approved into a campaign are purged after
  365 days (`sources.retain_days`). Apify Maps Actors stay refused; `google_places_us` stays id-only.
- **D3 — Gemini as a second model provider**, behind `ModelClient`, for `icp_research` and `list_build`
  only (with Google grounding tools and a Batch adapter). Claude stays for brief, write, verify and
  reply; the Claude adapter refuses a grounded request. CLAUDE.md §2 updated.
- **D4:** Claude drafts the "how we got your details" page (Article 14) for Archie to edit and approve
  before Phase 9.
- **D5:** reply classification automatic; sending a reply is a node on the autonomy ladder from D1.
- **D6:** only `web_build` is `fulfilment_ready`; offer-fit scores are computed for all offers.
- **D7:** US pilot metro Tampa Bay (Hillsborough + Pinellas).
- **D8:** `www2.census.gov` allowlisted once to fetch the county CBP file, committed as a versioned
  fixture (URL + date), then the host is removed.
- **D9:** `mapsdata.ai` allowlisted for docs and terms only.
- **Change (Archie):** reports run Local Falcon Maps rank only for offers that use rank (`marketing`,
  `reputation`); `web_build` reports skip it.
- **Who:** Archie, 2026-12-05.

## 2026-12-05 — Every paid integration tool is effect-recorded

- **What:** a tool that spends declares `max_cost_gbp` (the config loader refuses one without it) and
  every such call is recorded before it runs (rule 17), Exa included. A same-task repeat replays the
  stored result; another task's repeat can still be a £0 cache hit. treg calls carry
  `X-Treg-Route-Max-Cost` (the cap in USD) and an `Idempotency-Key` derived from the effect key.
- **Why:** the outbound plan's rule "every paid call has `max_cost_gbp` and is effect-recorded".
  Changed old tests: the Exa "repeat is a £0 cache hit" tests now expect an effect replay within the
  same task.
- **NeverBounce's key** can only travel in the URL query. It is passed separately (`secret_query`),
  added to the URL inside the adapter only, and scrubbed from every error; a planted-key test scans
  every table.
- **Who:** Claude (implementing the approved plan), 2026-12-05.

## 2026-12-05 — Outbound Phase 2 (Market Map): how it was built

- **Maps attributes live in `cell_members` (facts), not as claims.** A claim's `entity_id` is a Companies
  House number, and most Maps rows have none; members are keyed on `business_id` instead. Only
  re-map deltas become rows elsewhere (`signals`, `untrusted`, lane `paid_own_use`).
- **No place id:** a Maps row's `bz:` id is a hash of its Google Maps `cid` (from the listing URL), else
  market + name + postcode. No review text, reviewer or owner name is ever read (the parser never looks
  at unknown columns).
- **UK placement** uses the postcodes of companies we hold (known bias 25), never a model. **US** uses the
  committed ZCTA → county file.
- **Mapping spend:** the £1.50 cap goes to treg as its hold (`X-Treg-Route-Max-Cost`); the hold is put on
  the cost ledger when the job starts and settled to rows-with-email × £0.0015 with a negative
  `adjustment` event when it finishes. treg's real billing is to be confirmed in Phase 8. The £50 mapping
  budget counts settled spend plus the cap of every job in flight; the cell that would pass it is refused
  before any call.
- **`maps_scrape_validate` is now parsed** (`treg_scrape_plan`) like its sibling tools: they share one
  source, and the source registry's drift check keeps one fingerprint per source, so a raw-JSON validate
  followed by a parsed start was flagged as drift (a Phase 1 bug found here).
- **The mapper job** (`map_cells`, on the cron) always defines the cells and refreshes registry counts
  (free), and spends only when the `market_map` playbook may act and the Maps source is connected
  (Archie, Phase 8). `market_map` tasks fall under the default £5/day playbook cap, so the £50 mapping
  run needs Archie's recorded spend-tier raise before Phase 8.
- **Who:** Claude (implementing the approved plan), 2026-12-05.

## 2026-12-05 — Outbound Phase 3 (plan generator + hard gate): how it was built

- **The gate checks the plan approval, not a campaign id.** An allocation opens an action only when its
  `approval_id` is Archie's recorded "approve" on an `outbound_plan` decision, its opportunity version is
  approved/running/scaled with an owner approval of its own, and its state allows the action. A forged row
  (any other approval) is refused. Tests that need a sendable business go through the same plan decision
  (`allocateForTest`), never a direct insert.
- **The gate sits at every entry point:** the tool registry (tools tagged `requires_allocation`:
  `people_email_find`, `verify_email`, `send_email`, `prepare_letter`), the playbook runner (sme_outreach →
  write, sme_letter → letter), the opportunity touch's start (refused before a task, run or cost exists),
  the first node of every compiled outreach graph (`allocation_gate`, required by the compiler on every path
  to a send) and send@1 again at send time. A refusal at the graph's entry means no brief or draft is paid
  for an unallocated business.
- **`graph-policy.max_depth` 10 → 11**, because opportunity graphs gained the `allocation` node.
- **Opportunity #1's touches are refused until Phase 4**, when its signed config gains `origin = signal` and
  an allocation (a new version Archie signs), as PLAN-outbound.md §1 says. Before that nothing of it is
  sent. This is the principle "no lead is touched outside an approved campaign" taking effect.
- **The synthetic world** (gates, simulator) allocates its universe through one approved synthetic plan, so
  the older gates keep sending to simulated businesses.
- **`plan_generate@1`** is catalogued (deterministic, £0) with its own eval set (`evals/plan_generate/`),
  runs on the cron as `plan_outbound`, and proposes one card. A new plan isn't made while one is open.
- **Plan card money is labelled assumed:** per-lead rates, P(paid) and inbox prices are placeholders
  (rule 23), so both the plan and the capacity card carry `money_kind = assumed`.
- **Edits only narrow:** an edit may drop places or lower the number (at least 1; to send none, leave the
  campaign out). Anything wider is refused and nothing is allocated.
- **Who:** Claude (implementing the approved plan), 2026-12-05.

## 2026-12-05 — Outbound Phase 4 (three origins): how it was built

- **ICP research costs real money, so it is a decision.** Archie asks for an offer URL on the Research page
  (`#/map/research`). That opens an `icp_research` card (safe default: cancel; money at stake = the ceiling,
  5 calls + 10 lists ≈ £1.31). Only the recorded "research" answer queues it (`offer_research` row,
  status `queued`). The scheduled `origins` job runs it, then builds one list per ICP.
- **The page is data.** `icp_research@1` and `list_build@1` hold only the Gemini port (grounding tools)
  and a page fetcher, never the tool registry (`grounded` env; `implProblems` refuses any other node on
  it). Answers are parsed against typed schemas that drop unknown fields. We fetch the page ourselves, and
  any part whose quotes aren't all on it is dropped, as for `llm_extract` claims.
- **Call cap counted before reading.** Each call is added to `offer_research.calls` (with its cost from
  token counts and grounding queries) before its answer is parsed. A sixth call on a URL within 30 days is
  refused.
- **One shared dedupe order** (registry id → domain → places id → name + postcode) for all three origins.
  `map_cell` now uses it too, recording domain and `cid:` place ids only where no other business holds
  them, and quarantining close registry calls. Gemini's place ids are stored as `gpid:` and never compared
  with MapsData's `cid:` ids (known bias #30).
- **Cross-feeding:** engine signals give a `signal` origin row (Maps re-map deltas don't count). A
  queued business with a Maps id gets its mapped listing as an untrusted `maps_listing` scout signal, built
  from the row we hold, with no new paid fetch. A positive reply from a local business that fits no ICP
  becomes a candidate ICP, passed to the next research as structured hints. The touch input carries
  `message_version` (signal for 30 days after an engine signal, then generic).
- **Scrape list:** standing list, then local ICPs' cells, then hot sectors. A new incorporation makes a
  cell due only if it appeared after the cell's last mapping (one re-map, not one per tick).
- **Deferred to Phase 5:** Opportunity #1's new signed version with `origin = signal` and an allocation.
  It fits Phase 5's origin split and origin-aware arms, so it is built there. Until then its touches stay
  refused (no lead outside an approved campaign).
- **Gemini isn't wired into the Worker yet.** The `origins` job takes a Gemini client from its runtime.
  With none, approved research waits (said on the job's status). Wiring it from the key ring is a Phase 8
  step, with `GEMINI_API_KEY`.
- **Who:** Claude (implementing the approved plan), 2026-12-05.

## 2026-12-05 — Outbound Phase 5: send rules, contacts, reports, next best offer, the pull queue

- **Market packs uk@2 and us@2** (v1 kept, the newest applies to every send, rule 16). Six new rules:
  UK free mail never emailed; a named UK address only at a Ltd/LLP on its own domain, verified valid, with
  provenance (source, tool, fetched_at) and an LIA reference; US named addresses need the same proof;
  only `valid` is sendable (catch-all, unknown, invalid, disposable never). `complyPrecheck` runs the
  recipient rules alone, before any report is built.
- **Routing is code, not comply** (`packages/guardrails/src/route.ts`): email, `sme_letter` or `held`. A
  sole trader, unknown type, unmatched UK business or free-mail-only business is never emailed.
- **`contacts_find@1`, `verify_email@1`, `report@1`** run on a new `tools` env (registry only, no model).
  Each checks the allocation first. contacts_find searches at most 2 directors / LLP members and keeps a
  hit only on the business's own non-free domain. verify_email reuses a result for 30 days; a dry-run check
  records nothing and proves nothing. report runs only after verify = valid and a passed pre-check (read
  from storage, not the caller), for a fulfilment-ready offer.
- **`next_best_offer@1`** (deterministic, £0): weights in `offers.json` v2 (assumed), only ready offers,
  one offer per 60-day contact window.
- **Pull-based queue** (`send-rules.json`): the `enrich_queue` job sizes 7 days of inbox capacity,
  splits it 40/30/30 (icp/signal/local), rolls unused share over, and moves only that many approved
  allocations to `queued`. Only queued businesses are enriched; anything unsendable is `held` with its
  reason, counted on the new Send queue page (`#/map/queue`). `queue.ts` is added to the short list of
  files that may move allocation state (architecture test).
- **Arms cap 6** is enforced when Archie's plan answer would make allocations.
- **Opportunity #1, signal version** (`opportunity-1-signal.json`, v2, `origin: signal`, `uk@2`) is a
  new contract Archie signs on the existing contract card. v1 is unchanged. No signal campaign is
  planned until v2 is live with an approval.
- **Cost events carry `business_id`** (migration core 0045), so spend on businesses never contacted is
  reported. `outbound_reports` stores one report per business × campaign × offer.
- **Deferred:** rank-based reports (Local Falcon isn't a registered tool; refused as `not_available`
  until Phase 8); ads/social report calls; the bandit after 200 sends per origin (configured, built when
  sends exist, Phase 6); letters for `sme_letter` routes (held for now).
- **Who:** Claude (implementing the approved plan), 2026-12-05.


## 2026-12-05 — Outbound Phase 6: send and reply

- **Every send carries its outbound fields** (`origin`, `contact_id` + `contact_kind`, `offer_id`, signal
  and source ids, `lia_ref` for a named person). `prepareOutboundTouch` builds the touch from an
  `enriched` allocation, re-reading verify = valid and the comply pre-check at send time. A named person
  without an LIA is refused there AND in `send@1` (`named_without_lia`), before the gate or any call.
- **Capacity comes from the inboxes by the sender's own rule** (`inboxLimits`: warm-up limit capped by the
  provider's, 0 when a breaker paused it, minus today's queued leads). One rule, so the inbox a touch names
  is the one Smartlead would use. No second capacity rule was written.
- **Reply agent:** classification runs on every 5-minute tick (rules first, model only when no rule
  matched); late replies are counted. Opt-outs the model finds are suppressed through the one suppression
  function, which now also **holds the business's waiting lead** (`holdSuppressed`, reason
  `suppressed:<source>`).
- **`answer_reply@1`** (realtime, writer role) answers a question from verified facts only. All or
  nothing: one sentence that cites no fact, a fact we don't hold, or a number no fact has sends the whole
  answer to Archie. Pricing questions go to Archie before any model call (word list in `send-rules.json`).
- **Positive replies** get the booking link if one is set (`reply.booking_url`, null today), otherwise the
  checkout link of the send's priced, fulfilment-ready offer, otherwise Archie.
- **Reply sending follows the ladder (D5):** R0 draft only, D1 approve each, S2 send with sampled review,
  V3 send. Built as a pure mapping; every reply stays a draft while dry-run is on.
- **Customers:** lifetime value from the sales ledger (live-mode, non-synthetic). One cross-sell per 60
  days, of the next ready offer they haven't bought; day 59 refused, day 60 allowed; written only through
  `recordCrossSell`.
- **Origin bandit (deferred from Phase 5):** the split stays 40/30/30 until every origin has 200 real
  sends, then each origin keeps a 10% floor and the rest follows margin per £ from the ledger (rule 12).
  Spend is credited to the origin of a business's first send.
- **No migration:** the touch columns came with 0043/0044.
- **Who:** Claude (implementing the approved plan), 2026-12-05.

## 2026-12-06 — Outbound Phase 7: the cockpit (stopped on a rule conflict)

- **Missions, Tracks, the CRM row and Command** are read-only views over the ledger. The routes are
  `GET /api/outbound/missions[/:id]`, `/tracks`, `/crm/:business_id` and `/command`; every figure is
  counted in code (`packages/nodes/src/cockpit.ts`). Holdout touches never appear (rule 22). Synthetic
  campaigns appear only on request (rule 10). Real and simulated spend are kept apart.
- **Cost per step** is the cumulative real spend up to that step ÷ the businesses at it. Each cost event's
  node is mapped to a step (contacts_find → contact found, verify_email → valid, report/brief/write/send →
  sent, reply nodes → replied); mapping cost goes to "mapped".
- **Held leads are batched:** one `outbound_held` decision per campaign per day (72 h deadline). "Keep"
  is the safe default (rule 19). Only a recorded "release" moves the listed, still-held allocations, via
  `applyHeldAnswer` in the plan module.
- **Expected value on the CRM row** = the plan's P(paid) × offer price, labelled assumed (rule 23); real
  value comes only from live sales.
- **Not passed:** the E2E send is refused by `send_email`'s existing contact-policy and own-domain checks
  for Maps-found, no-website businesses. A policy was tried and reverted; loosening it waits for Archie
  (options A/B/C in `docs/gates/outbound-phase-7.md`).
- **Who:** Claude (implementing the approved plan), 2026-12-06.


## 2026-12-07 — D10: "business-controlled domain" and the UK/US market split (Archie, Phase 7 option A, extended)

- **What:** "on the business's own website domain" becomes **"on a business-controlled domain"**. A domain
  counts when it is the business's website domain, or the domain of an email/website the business publishes on
  its **own** Maps (or, later, Facebook) listing (`send-rules.json` `listing_sources`). Each one records its
  provenance (source, field, fetched_at), stored on the touch (`touches.address_basis`, `domain_provenance`,
  migration 0046). A free-mail provider's domain is never business-controlled.
- **Contact policy:** `treg_local_business` gets the same limits as `company_website` (1 recipient, 3 attempts
  without a reply, 4 days apart). `treg_people` gets no policy of its own; named people go only through D11.
- **UK:** free-mail stays blocked. A UK business with no business-controlled email goes to `sme_letter` when its
  campaign allows letters (`letters_allowed`, from `send-rules.json` `letters`), otherwise it is held. Letters
  stay **off** in config until Archie switches them on; in a dry run a letter is prepared (PDF + unpublished demo
  page) and waits for Archie's print batch.
- **US:** a free-mail address is allowed only when it is exactly the address the business publishes on its own
  Maps/Facebook listing (never guessed, never from a people finder), NeverBounce says valid, and the CAN-SPAM pack
  passes. The send records `basis = business_published_address`.
- **Where:** packs `uk@3` / `us@3` (`uk.controlled_domain`, `us.controlled_domain`, `us.free_mail_published`),
  routing in `packages/guardrails/src/route.ts`, `send_email`'s own check in `packages/infra/src/outreach.ts`
  (re-read from storage, never taken from the caller), helpers in `packages/infra/src/controlled-domain.ts`.
- **Why:** `web_build` targets have no website, so the old rule meant no map-found business could ever be emailed.
  The listing is the business's own published contact point; provenance keeps it auditable. UK PECR treats
  free-mail as a likely individual subscriber, so the UK stays strict; US CAN-SPAM allows a business's own
  published address.
- **Who:** Archie decided (2026-12-07); Claude implemented.

## 2026-12-07 — D11: the named-person switch (Archie)

- **What:** a named person may be emailed only when **all** hold, otherwise refused as before:
  1. `lia_ref` is set in `send-rules.json`;
  2. the Article 14 notice page URL (`send-rules.json` `named_person.notice_url`) is configured and returns 200
     (checked live each run; anything else, or no answer, keeps it off);
  3. the business is a corporate subscriber matched to Companies House (UK);
  4. the contact is verified valid, with its provenance (source, tool, fetched_at).
- **Where:** comply rule `*.named_switch` (`named_person_switch`) in `uk@3`/`us@3`; `send_email` re-checks every
  condition itself (`packages/infra/src/outreach.ts`); the switch is read by `namedSwitch` in
  `packages/nodes/src/named-switch.ts`. Both states are tested (refused while config is missing, allowed once
  present).
- **Why:** UK GDPR Article 14 needs the person told where their data came from, and the LIA must exist before a
  named approach. A US business never has a CH match, so US named people stay off.
- **Who:** Archie decided (2026-12-07); Claude implemented.

## 2026-12-07 — us.opt_out v2: quote normalisation, as the UK rule (Archie)

- **What:** `us.opt_out` (version 2) treats straight and curly, single and double quote marks as the same before
  matching, exactly like `uk.opt_out` v2. The patterns are unchanged. The standard footer ("…just reply 'stop' or
  'no thanks'…") now passes the US pack, so the end-to-end US email carries only the standard footer.
- **Why:** the same footer goes to both markets; a quoted 'stop' is a clear opt-out in either.
- **Tests:** `footer.test.ts` (4 quote styles pass, 3 non-opt-out lines refused); the E2E asserts the US email
  carries the standard footer and no other opt-out wording.
- **Who:** Archie decided; Claude implemented.

## 2026-12-07 — D12: US contacts (Archie)

- **What:**
  1. In the US, an address the business publishes on its own Maps/Facebook listing is a **business address**,
     named or not. It is stored as a role address, comply skips the named-person rules for it, and the send
     records `basis = business_published_address` (D10 started this for free-mail; D12 covers every published
     address).
  2. A US **named** contact from a people finder (`treg_people`) is emailed only when all hold:
     - NeverBounce says valid;
     - the finder says it checked the mailbox (treg's `output.verified = true`; stored as
       `contacts.provider_verified`, facts migration 0009);
     - the finder's confidence (treg's `output.confidence`, 0–1) is at or above **0.9**
       (`market-packs.json` → `us.named_contact` → `min_provider_confidence`);
     - its provenance is recorded (source, tool, provider, fetched at).

     Anything else is refused: a pattern-guessed result (`verified` false or missing), a lower confidence, an
     unverified address, or a missing provider. No LIA is needed in the US.
  3. UK D11 is unchanged.
- **Where:** pack **us@4** = us@3 without `us.named_switch` and `us.named_person_verified`, plus
  `us.named_contact` (`us_named_contact`). `send_email` re-checks the same rule from storage and reads the
  threshold from the same pack rule (`packages/infra/src/outreach.ts`). The treg parser keeps `confidence` and
  `verified` (treg's routing contract for `treg.people.email.find`, read 2026-12-07); `raw` is still dropped. The
  LIA requirement in prepare and send@1 now applies to UK named people only.
- **Why 0.9 (confirmed by Archie, 2026-12-07):** named people deserve a strict start, and two other checks
  (NeverBounce and the finder's own mailbox check) also apply. 0.9 is a config value; it changes by a new rule
  version, never in code. Known bias #52.
- **Who:** Archie decided; Claude implemented and proposed the threshold.

## 2026-12-07 — Letters on per campaign; browser tests capped (Archie)

- **Letters** stay off (`letters.allowed: false`). Phase 9 checklist: (1) real legal details in `infra.json`;
  (2) one printed test letter opted out through its short URL. Then letters are switched on **per campaign, on
  its approval card**, never globally (a Phase 9 build item). Added to `PLAN-outbound.md` Phase 9 and
  `docs/live-cutover.md` Stage 6.
- **Browser tests** (Playwright) are their own Vitest project, run after every other test, **one file at a
  time** (`vitest.config.ts`). Two at a time still timed out one `os-shell` test on a 4-CPU machine
  reproducibly; one at a time passed in two full runs. No retries anywhere (an architecture test checks this, and
  that every file importing Playwright is in the capped project). Cost: the full suite takes about 6 minutes
  here.
- **Who:** Archie decided; Claude implemented.

## 2026-12-07 — Bias #50 fixed: US named lookup by title on the business's own domain (Archie)

- **What:** for a US business with a business-controlled domain (its website, or the domain of the address it
  publishes on its own listing; never free-mail or a social site), `contacts_find` now:
  1. asks treg's people search (`people_search` → `treg.people.search`) who holds the campaign's **primary**
     title at that domain;
  2. only if nobody is listed, asks once more for the **backup** title;
  3. looks up the first listed person's work address with the people finder (`people_email_find`).

  The titles come from the campaign (`PlanCampaign.title_targets`, set on US campaigns from
  `origins.json` → `campaign.title_targets`); a campaign without them uses the config default for the
  business's size band. A listed person at another company is never looked up, and the address must be on the
  same domain. The result is sendable **only under D12** (finder verified, confidence ≥ 0.9, NeverBounce
  valid, provenance recorded).
- **Cost:** each call carries the existing `contacts_find` cap, **£0.04**, sent to treg as
  `X-Treg-Route-Max-Cost`. At most two searches and one finder call per business, so the worst case is
  £0.12 per business (known bias #54). The search asks for at most 3 rows, in the US only, with treg's strict
  filters (rows naming another company are removed) and no waterfall (one provider per call, so a billed miss
  is billed once). A business already holding a finder contact is never searched again.
- **Privacy:** the parser keeps only each row's name, title and employer domain. Listed emails, phones,
  LinkedIn URLs, locations and the provider's raw answer are dropped (treg's own guidance: directory rows are
  unconfirmed). The tool is unpinned like every treg tool, so it can only dry-run until Archie's pinning run.
- **Threshold:** Archie confirmed `us.named_contact` → `min_provider_confidence` = **0.9**.
- **Who:** Archie decided; Claude implemented. Remaining limits: known biases #53 and #54.

## 2026-12-07 — Phase 8 step 0: real clients wired into the Worker, behind the kill switches (Archie)

- **What:** the Worker (`apps/api/src/runtime-worker.ts`) now builds the real treg and NeverBounce clients
  (one `RoutingRestClient`), a Gemini client factory and the real page fetcher
  (`apps/api/src/outbound-clients.ts`). Nothing about the gates changed:
  - treg and NeverBounce are only reached through the tool registry (pinned schema, connected source,
    approved allocation, kill switches, caps, effect records); keys are injected there on live calls only;
  - Gemini is only built by the `origins` job, **after** it checks the kill switches. This is new: until now
    research had no kill-switch check of its own because there was no real client. It now checks the global
    switch and the `icp_research` and `list_build` switches, like mapping and enrichment;
  - the Gemini key is read only when the client is asked for, never at start-up.
- **Test:** with every key saved and the kill switches on, a spy standing in for `fetch` sees **zero** calls
  across contacts_find, verify_email and the map_cells, enrich_queue and origins jobs. A control with the
  switch off shows the same lookup does reach the spy, key in its header.
- **Not done (needs Archie):** nothing is pinned, connected or switched on. That is the Phase 8 preflight card.
- **Who:** Archie decided; Claude implemented.

## 2026-12-07 — Phase 8 preflight approved with changes (Archie)

- **A. The mapping run:** the 33 cells on the card (UK: 7 trades × Manchester, Stockport, Bolton; US: 6 trades
  × Hillsborough, Pinellas) as `origins.json`'s standing list, mapping budget **£49.50**.
  - **Precondition:** a UK cell doesn't map until we hold at least one Companies House company for its
    borough. Until then the Map page shows it as "waiting for CH data". US cells may run first.
  - **Built:** `phase8Preflight()` (`packages/nodes/src/phase8.ts`). The `map_cells` job runs it before any
    spend while Phase 8 runs, and maps only the 33 cells. Held UK cells are skipped before the job fills its
    slots, and `map_cell` refuses them too.
  - **Required checks:** the 33 cells and £49.50 as approved; `TREG_API_TOKEN` saved; `treg_local_business`
    connected; the four Maps tools pinned; the global and `market_map` switches off; `sme_outreach`,
    `lead_letter` and `claim_site` switches on.
  - **Shown only:** `lead_enrich`, `icp_research` and `list_build`, because each is a separate approval.
- **B. Temporary tier:** `market_map` goes to S2 (£25/day) for Phase 8 only. The £20 global daily cap is
  unchanged.
  - The job opens one Needs-you card (safe default: keep S0). Archie's recorded "raise" sets S2 with an
    expiry (rule 14 unchanged).
  - `spendTier()` reverts it to S0 on its next read once Phase 8's end is recorded, or after a 30-day
    backstop, and raises an alert. Every reservation reads the tier, so the lower cap applies at once.
  - Phase 8's end is recorded through `POST /api/map/phase8/end` (exact confirmation phrase); since 2026-12-08 also the Map page's "End Phase 8" button. It
    approves no spend or send, but it does lift the Phase 8 preflight (see 2026-12-08).
  - Changing the tier any other way clears the expiry.
- **C. US titles:** Owner (primary), President (backup); Managing Director is dropped for the US
  (`campaign.title_targets_by_market.US`). UK size-band pairs are unchanged.
- **Cap:** £0.04 per call, at most 3 calls / £0.12 per US business (already enforced). Gate A reports the
  actual average per US business from the cost ledger (`usContactCost()`).
- **Not done (Archie's setup list):** load the GM universe, deploy, save the key, pin, connect, set the
  switches. Mapping starts only when the preflight passes on production.
- **Who:** Archie decided; Claude implemented. New known bias #55 (US cells map first while CH data is
  missing).

## 2026-12-08 — Phase 8 preflight: all six switches required; End Phase 8 button (Archie)

- **What:** during Phase 8 mapping, the own kill switches of all six other spending playbooks must be ON:
  `sme_outreach`, `lead_letter`, `claim_site`, `lead_enrich`, `icp_research`, `list_build`. All six are
  required, and the preflight fails if any is off. Only `market_map` may run. (`lead_enrich`, `icp_research`
  and `list_build` were "recommended" before.)
- **What:** an "End Phase 8" button on the Map page's Phase 8 panel. It asks for the phrase `end phase 8`
  typed out, then calls the existing route. It approves no spend or send: the temporary S2 tier reverts to
  S0. But it also lifts the Phase 8 preflight. After it, mapping is held only by the kill switches, the source
  connection and the £49.50 mapping budget, and is no longer limited to the 33 cells. So press it only when
  Phase 8 is really over. It's listed with the kill switch as a non-approval write (rule 18 test).
- **Who:** Archie decided; Claude implemented.

## 2026-12-09 — End Phase 8 also stops mapping (Archie)

- **What:** "End Phase 8" now does two things in one unit of work: it records Phase 8's end, and it turns
  `market_map`'s own kill switch ON. Both are rows in the core database, so they're written as one batch.
  Mapping then stays stopped, even with budget left, until Archie switches `market_map` back on after a new
  plan is approved. Pressing it again re-applies the switch. The confirmation box says so.
- **Found while testing:** with `market_map`'s switch on, the tool registry still allowed the free
  `maps_scrape_validate` call, because free, non-external tools aren't turned into dry runs. The job already
  stopped earlier, but `map_cell` now also checks the global and `market_map` switches before any Maps call.
  It makes no call at all, not even validate or a status poll. A started job stays in flight and resumes
  when the switch is turned back off. The registry itself is unchanged.
- **Test:** after End Phase 8, the scheduled job (3 ticks) and the mapper make zero Maps calls and spend
  nothing, with the £49.50 budget untouched. A control run before ending does reach the fake provider.
- **Who:** Archie decided; Claude implemented.

## 2026-12-09 — End Phase 8 cancels in-flight mapping; nothing resumes (Archie)

- **What:** End Phase 8 now also cancels every mapping run still in flight, in the same batch as the kill
  switch and the phase end. The run is recorded as `cancelled` (migration core 0047 adds the status), and its
  task is cancelled too. What the run recorded is kept: provider job id, rows, cost and any members.
- **Money:** a cancelled run that had started a provider job counts against the mapping budget at its full
  cap (or its recorded cost if higher). We stop watching the job, so we can't see what it finally charged;
  never under-count. No cancel request goes to the provider, because that would be a map call.
- **Never resumed:** a cancelled run is not "in flight", so the mapper doesn't pick it up, and `map_cell`
  refuses a cancelled run outright.
- **New mapping only from a newly approved plan:** once Phase 8's end is recorded, `runMarketMap` and
  `map_cell` refuse all mapping under the current config (its `phase8` block), even with `market_map`
  switched back on. A new plan Archie approves replaces that block. There is no mapping-plan approval flow
  yet; it gets built with the next plan.
- **Migration 0047:** rebuilds `market_cell_runs` through a copy table, because SQLite can't change a CHECK.
  Every row is kept (tested). The down file maps `cancelled` to `failed`.
- **Who:** Archie decided; Claude implemented.


## 2026-12-12 — Go-live gaps: guards between the first load and mapping, Sources, Secrets Store (Archie)

- **Load guards:**
  - `pnpm prod:first-load load` refuses unless the global switch and `market_map`'s own switch are
    both ON. It checks at the start and before every chunk, and fails closed if it can't read them.
  - A missing global row means `kill_switch_default_on`; a missing `market_map` row means off.
- **Load lock:**
  - When the load starts, it writes `first_load:in_progress` into core `controls`. It deletes it only
    after every count is verified.
  - While the lock exists, the `map_cells` job, `runMarketMap` and `map_cell` refuse before doing
    anything else, even with every switch off. Tested: zero calls and zero rows changed in any table.
  - **Interpretation:** "cleared when it ends or is verified" was read as "cleared when it ends
    verified". A load that stops part-way keeps the lock, because its data is half-loaded and a rerun
    resumes it. The runbook gives the one command to clear it if a load is abandoned.
- **Sources:**
  - Migration facts 0010 seeds the `treg_local_business` row, NOT connected, matching sources.json and
    its registry hash.
  - Controls → Sources connects or disconnects a source, with the source id typed back. It is a
    reviewed non-approval write (rule 18 list) and raises an alert.
  - The preflight's "source connected" check reads that row.
  - `sources` is configuration seeded by migration, so a first load never carries it (`NOT_LOADED`).
    Otherwise the seeded row would make production "not empty".
- **Secrets Store (cutover Stage 1b):** `wrangler.jsonc` binds `TREG_API_TOKEN`, `NEVERBOUNCE_API_KEY`
  and `GEMINI_API_KEY`. `CF_ACCOUNT_ID` and `SECRETS_STORE_ID` are placeholders. `pnpm cf:deploy` runs
  `pnpm check:secrets-store` first and refuses while any is still a placeholder, isn't 32-hex, or a
  binding names another store.
- **Runbook:** the "US first" order is dropped; the order is A → B → C → D.
- **Who:** Archie decided; Claude implemented.

## 2026-12-12 — Core build: step 0 and Phase 1, the ticket layer (Archie approved the plan A–F)

- **Step 0:** the outbound branch (`claude/outbound-engine-overhaul-gjxc6p` at 3e6151a, one commit newer
  than the audited cb47f5f: facts migration 0010 and Secrets Store bindings) merged cleanly into this
  branch. From a clean copy: typecheck passed, lint passed (16 warnings, 0 errors), and 189 test files /
  1,619 of 1,619 tests passed. Nothing goes to main until Gate A is complete (decision A).
- **One migration, not three:** the plan listed core 0048–0050 for Phase 1. Phase 1 needs only 0048
  (`tickets`, `ticket_events`, and three columns on `decisions`). The cost, graph and task columns move
  to Phase 2, where they are used. Telegram and revenue migrations follow after that.
- **No second approval record:** a ticket that needs Archie links a decision in the existing queue
  (rule 18). For an idea, that is the card's own "idea" decision: pass approves, fail cancels, park
  sends it back. Any other ticket gets a generic "ticket" decision (approve / send back / cancel; safe
  default send back; 72 h). The `ticket_approvals` view shows the decisions with ticket, channel and
  comment, so no new approvals table is needed.
- **Only Archie's decision approves:** moving from awaiting_approval to approved is re-checked against
  the database: the linked decision must be decided with an approving option, and carry the same
  owner approval id. A defaulted decision never approves (rule 19). A made-up approval is refused.
- **One open ticket per subject:** an idea card has at most one open ticket. A closed ticket stays as
  history, and a card raised again with what changed gets a new one. When a card is revised to a new
  version, its ticket goes back to proposed and is linked to the new version's decision.
- **Backfill:** cards that existed before tickets get a ticket at the card's current state, marked
  `backfilled` and citing the "pass" approval when there was one. The sync runs every tick.
- **Race-safe moves:** a status move updates the row only from the expected status and stamps it
  with the move's event id. The event is written only if that stamp is present, so two moves at once
  can't both log.
- **Ideas feed** now lists open idea tickets, each shown with its card's latest version, using the same
  filters and ranking as before.
- **No Ideas or tickets page yet:** `GET /api/tickets` and `GET /api/tickets/:id` exist (read-only,
  behind Access). Phase 1 changes no UI.
- **Backlog #3:** LIA plus a "how we got your details" page, for after Gate A (decision C).
- **Who:** Archie decided; Claude implemented.

## 2026-12-12 — The global daily cap is the hard ceiling for every paid call (Archie)

- **Question (Archie):** the Gate A D5 card approves £25 a day for mapping (S2) while the global cap stays
  at £20. Which wins?
- **Answer:** the global cap. Every budget reservation is all-or-nothing across the task, the playbook's
  tier cap, the global day and (for exploratory work) the explore share. A playbook at S2 can therefore
  spend at most £20 a day, less whatever else ran that day.
- **Gap found and fixed:** a paid tool with a fixed price (no `max_cost_gbp`) ran live without reserving
  anything, so its spend was only recorded afterwards and never checked against the global cap first.
  No such tool is configured today (every paid tool has a maximum), but the contract allowed one. Now:
  - every live paid call reserves first: its maximum, or else its listed price;
  - a paid tool refuses to run live when no budget is connected.
  Tests: `packages/infra/src/__tests__/global-cap.test.ts`. They fail without the fix and pass with it.
- **Closed in core Phase 2 (2026-12-13):** each model call now holds its own worst case first; see the
  Phase 2 entry below. Before that: a model step held £0.25 before it runs and
  records its real cost afterwards. A step that costs more than £0.25 can push the day past the cap by
  the difference before the next reservation is refused. Phase 2 makes the hold the step's worst case
  (its max tokens at the model's price), so the day can't overshoot.
- **Unchanged (approved 2026-11-07):** print and postage stay outside the automatic caps
  (`caps.exclude_steps`), because each letter batch is approved by Archie. Letters are a frozen path.
- **Who:** Archie asked; Claude implemented.

## 2026-12-13 — Core build Phase 2: orchestration glue (Archie approved Phase 1 and the plan)

- **Every task belongs to a ticket.** `createTask`, and every other path that writes a task (map cells,
  lead tasks, letters, replies), goes through `ticketForTask` / `insertTaskWithTicket`. The database
  refuses a task row with no ticket (trigger `tasks_need_ticket`, core 0049). Tasks from before 0049 keep
  an empty ticket; nothing is backfilled.
- **Which ticket, by config:** `packages/config/src/ticket-routing.json` maps a task's source to the
  ticket Archie would recognise. The first matching rule wins:
  - a campaign (`opportunity:` / `allocation:`), a holdout cohort, an idea card, the mapping plan;
  - replies, monitoring and test work, one ticket a month each;
  - one ticket per order or site claim.
  Per-company tasks hang underneath. Work that matches no rule and names no ticket is refused. Container
  tickets for work that already passed its own approval (a campaign allocation, the mapping plan, an
  order) start at once. An idea's work waits for Archie's Pass on the idea, through the idea's own
  decision.
- **Ticket caps (lifetime, ASSUMED, decision F):** £100 a campaign, £50 mapping plan, £20 cohort,
  £20 replies a month, £10 an idea (the idea card's own test budget once it exists), £5 each for orders,
  claims, monitoring and testing. When a cap is used up:
  - the paid call is refused before it runs;
  - the ticket moves to blocked;
  - one `ticket_budget` decision asks Archie to top up (by the cap again), leave it blocked, or cancel it.
  The safe default leaves it blocked. A top-up needs Archie's recorded approval. A ticket cap stops only
  that ticket's work; it doesn't pause the whole queue.
- **Seven named agents** (`packages/config/src/agents.json`, decision E): researcher, market mapper,
  list builder, enricher, campaign manager, watcher, fixer. An agent is a label over existing playbooks,
  not a new runtime. Each playbook belongs to exactly one agent (a test checks every playbook folder).
  Daily caps are ASSUMED (decision F): £5, £20, £5, £10, £10, £1, £1.
  - **Changed from the plan:** I first gave each agent its own tool allowlist. It duplicated the
    per-step tool lists the registry already checks and blocked real flows (e.g. outreach research with
    `exa_search`), so I removed it. Agents carry identity, cost attribution and a daily cap only.
- **The global day is still the ceiling.** Every reservation is all-or-nothing across the task, ticket,
  playbook tier, agent day, global day and, for experiments, the explore share. An agent cap above the
  global cap can't lift it (tested), and loading agents against the infra config refuses a cap above the
  global cap.
- **Model calls hold their worst case** (closes the open point in the 2026-12-12 entry). The flat £0.25
  hold per step is gone. Each model call now:
  - holds its worst case first: every input character as a third of a token, plus its full `max_tokens`
    of output, at the role's model price;
  - settles the real cost after the call;
  - settles £0 if the call fails;
  - never runs if the hold is refused.
  This is a separate wrapper (`guardedModel`). The service's cost meter is applied once, so a hold built
  into the meter never reached the runner; the v2 Phase 3 gate caught it. That gate's runner criterion
  now counts one reservation per model call instead of one per step.
- **Every cost row says which ticket, agent and provider.** The registry and the model meter set them.
  Any other writer gets the agent from its playbook and the provider from its category (`tagCost`), and
  storage takes the ticket from the row's task. The `ticket_spend` view sums real spend per ticket.
  Synthetic spend counts towards caps, like the global day, so rehearsals hit the caps too.
- **Graphs on tickets.** Before a graph runs, its compiled hash and node → agent map are written to its
  ticket (compare-and-set). The same graph version with a different hash is refused. Graph runs record
  their ticket, agent and last error. Errors are scrubbed of anything key-shaped, and so are the task
  error and the alert text.
- **Race found and fixed:** parallel tasks for a new campaign each tried to open its ticket. The loser
  now gets the winner's ticket, and moves along from wherever the winner left it.
- **Migration numbering:** core 0049 is this phase. Telegram (Phase 3) will be 0050 and revenue
  (Phase 4) 0051.
- **Legacy flows** (claims, monitoring, letters) keep their own approvals; they're only labelled with
  a ticket until Phase 4.
- **Who:** Archie approved the plan; Claude implemented. Gate: `pnpm gate:core --phase 2` →
  `docs/gates/core-phase2.md`. No spend.

## 2026-12-13 — Phase 2 approved; mapping tier £20; watcher and fixer limits; Telegram plan (Archie)

- **Phase 2 approved** as built.
- **S2 is now £20 a day** (`infra.json` `spend_tiers.S2`, was £25). Only `market_map` uses S2 (its
  temporary Phase 8 raise), so mapping's daily cap now equals the £20 global cap. The global cap stays
  £20. The Phase 8 card shows the new number automatically, because it reads the config. The runbook
  (D5) and the Phase 8 test now say £20.
- **No subset load.** Archie runs the full Companies House load (Gate A A and B today, the API load
  overnight).
- **Smartlead cost:** Archie will confirm the plan and price. No figure is assumed anywhere.
- **Watcher and fixer limits (required for the watcher/fixer phase):**
  - a deny-list enforced in code at the action layer, never in prompts: no sends, no campaign
    create or launch, no raising any budget or cap, no approving or deciding, no guardrail or kill
    switch changes;
  - watcher checks are plain database queries with no model calls; a model only explains a finding,
    under the £1/day cap.
  Both were written into `brain/build-reports/core-build-plan.md` §4.5 and the phase table, with
  their tests.
- **Telegram:** core.telegram.org was added to this environment's allowed hosts, and the Bot API 10.5
  docs were read. The Phase 3 plan is `brain/build-reports/core-phase3-telegram-plan.md`. No code is
  written until Archie reviews it.


## 2026-12-13 — Core build Phase 3: Telegram approvals (Archie approved the plan with T1-T3)

- **T1, what a phone may decide, enforced in code** (`packages/guardrails/src/telegram-policy.ts`,
  classes in `packages/config/src/telegram.json`). `decide()` checks it for every answer with
  channel `telegram`, so no route or job can get round it. The webhook checks it again before spending
  the button's code.
  - Saying no (any option that spends and sends nothing) is always allowed.
  - Spend-only approvals are allowed up to £50. A ticket approval counts the larger of the money at stake
    and the ticket's cap.
  - Anything that sends: a campaign's first launch is dashboard-only. A later batch is allowed only if
    every campaign in it has already sent (an allocation in sent, cooling or exhausted), up to £50 AND
    100 contacts. One-off drafts outside a campaign are dashboard-only.
  - Going live, spend tiers, autonomy and every budget raise (ticket top-ups even under £50, idea
    budgets, pool top-ups, budget splits, keep-running) are dashboard-only. So are data and forensic
    answers (conflicts, quarantine, uncertain effects) and anything that needs typed edits.
  - A type or option missing from the config is dashboard-only, unless it is the decision's safe
    default (rule 19 says that spends and sends nothing). A test fails if a decision type isn't
    classified.
  - Telegram passes no edits (no edited text, no excluded campaigns).
- **T2:** Telegram has its own switch on Controls (`telegram:enabled`), off by default. It isn't under
  the kill switch. `/pause` turns the global kill switch on. `/resume` only un-pauses the task queue and
  never turns sending or dry run off.
- **T3:**
  - Cards and the digest are silent from 22:00 to 07:00 London. Urgent alerts and urgent decision types
    always make a sound.
  - **Any decision deadline that falls between 22:00 and 07:00 London moves to 09:00 London.** This
    applies centrally:
    - decisions opened in `decisions.ts` store the moved deadline;
    - `expireDecisions` never defaults one before its moved deadline, which covers decisions opened
      elsewhere and older rows;
    - Needs you shows the moved deadline.
  - Config: `decisions.json` `night_deadlines`.
- **Security:**
  - secret header compared in constant time (401 otherwise);
  - body at most 64 KB;
  - every update_id recorded first, so a repeat does nothing;
  - only Archie's user id in Archie's private chat (anything else is ignored and never answered);
  - buttons carry single-use 128-bit codes that expire after 7 days, spent compare-and-set before
    deciding;
  - the token is scrubbed from every error (it is part of the URL).
- **Ask:** one model call, held on the hard budget first (the open ticket, the agent's day and the global
  day), metered with the ticket and agent. A refusal says "can't answer: budget", costs nothing and
  never pauses the queue. The ticket's history goes to the model as data.
- **Added beyond the plan:** `/test` opens one £0 test ticket a day for the live check, because the
  dashboard has no way to make one. Approving it starts nothing.
- **Webhook host:** Telegram can't pass Access, so the webhook must be on the public (Bypass) host:
  `PUBLIC_BASE_URL/webhooks/telegram`. Setup waits for that host (the live cutover's offer-page hostname).
- **Chat and user ids** are Worker secrets (`wrangler secret put`), not vars, so they stay out of git.
  `DASHBOARD_URL` (for links) is a var.
- Runbook: `docs/runbooks/telegram.md`. Gate: `pnpm gate:core --phase 3` → `docs/gates/core-phase3.md`.

## 2026-12-13 — Core build Phase 3 approved; three follow-ups before Phase 4 (Archie)

- **1. Deploy order (decision A stands).** Nothing reaches `main` until Gate A is done. Bot steps 1–4
  (create the bot, token, webhook secret, ids) can be done now from a local checkout of the build branch;
  nothing touches Cloudflare or `main`. Step 5 (`wrangler secret put`) redeploys the live Worker at once
  (same code plus the secret, per Cloudflare's docs), so the runbook puts it with the post-Gate-A deploy.
  Steps 6–8 wait for that deploy and the public host. Runbook: `docs/runbooks/telegram.md`.
- **2. Access Bypass scope.** Found wider than asked, and narrowed:
  - **Before:** the deploy runbook told Archie to Bypass the *whole* public host; the Worker let 7
    prefixes through there (`/x402/ /public/ /webhooks/ /demo/ /stop/ /claim/ /s/`); and the dashboard's
    files (`/`, `/assets/*`, any SPA path) were served by the static-asset layer before the Worker ran,
    so a whole-host Bypass would have shown the dashboard shell (not its data: `/api` was already a 404
    there) without a login. No public host is live yet (`PUBLIC_BASE_URL` empty), so nothing was exposed.
  - **After:** the public host answers only 9 exact routes (`PUBLIC_ROUTES`): the offer page (+ thanks,
    cancelled, Buy), the details form after payment, and `POST /webhooks/{stripe,smartlead,telegram}`.
    Stripe and Smartlead are kept because the offer page can't confirm a payment without Stripe's
    webhook, and Phase 4 needs Smartlead's replies, bounces and opt-outs; both are signature-checked.
    Everything else needs the Access login **inside the Worker** too (every route, not just `/api`), and
    the dashboard's files are served by the Worker after that check (`run_worker_first: true`).
  - **Taken off the public host** (still on the dashboard host behind Access): letters' `/claim/<slug>`,
    `/s/`, `/demo/`, `/stop/`, the human check's `/public/checkout`, x402's `/x402/check/`. Re-adding one
    is a one-line change plus a Bypass path, and needs Archie's say-so. The live-cutover letters item
    now says so.
  - **Checks:** `apps/api/src/access-scope.test.ts` walks every registered route and fails if any
    non-public one answers without a login (dashboard host: 403; public host: 404) or if the dashboard's
    files are served on the public host. The pre-deploy Access check now fails on a whole-host Bypass, on
    a public host with no Access app over the rest of it, or a Bypass missing a webhook; the post-deploy
    probe checks `/`, `/index.html`, `/inbox`, `/api/health`, `/stop/…` and `/x402/…` don't answer and
    the Telegram webhook reaches the Worker.
  - **Could not verify the live Access apps from this session** (the connected Cloudflare token can't
    list them). The deploy's own check reads them with the deploy token.
- **3. Telegram rolling cap.** Approvals from Telegram can't pass **£100 in any rolling 24 hours**
  (`telegram.json` `rolling_24h`, **assumed**, rule 23). Saying no is never capped. Checked in
  `telegramMayDecide` (same layer as T1) and recorded in `decide()` by one compare-and-set insert into
  `telegram_approvals` (core migration 0051), so two taps at once can't both fit; an approval that loses
  to another decider is released. The dashboard is never capped by it. Cards made after the cap is hit
  carry no Approve button; an older button is refused with the reason. `/spend` shows the 24-hour total.

## 2026-12-13 — Core build Phase 4: outbound wiring and analytics (built, waiting for review)

- **Tickets follow the outbound flow.** Research card "research" → a `task` ticket (cap £1.25 = 5 calls
  × £0.25, assumed), approved by that same answer. Each proposed ICP → an `idea` ticket waiting for
  Archie, with cost to serve (web_build's £40) and cost to acquire (cost per lead £0.0543 ÷ P(paid)
  1/300 = £16.29), both labelled assumed. Plan card "approve" → one `campaign` ticket per kept campaign
  (cap = its stage-gate spend cap), parented to its ICP idea; allocation tasks route to it. A campaign
  that *joins* an existing signed opportunity (opportunity #1's signal version) gets no new ticket: its
  work keeps the routed one, so one plan's small cap can't throttle a shared opportunity.
- **Behaviour change: lists wait for approval.** Before, research built a list for every ICP straight
  away. Now only ICPs Archie approves get a list (each claimed before it's built, so it can't be built
  twice). The research card's wording says so.
- **New: ICP campaigns on the plan card.** The plan generator only proposed local and signal campaigns,
  so an ICP's list could never become a campaign. It now proposes one per approved ICP whose list is
  built (businesses with their own website, not already allocated, positive expected margin).
- **Assumed default: which offer an ICP is costed and sold as.** `origins.json icp_research.idea_offer_id
  = web_build` (the only offer ready to fulfil). Archie can change it.
- **Gemini spend is now metered.** Research and list calls were only tallied on the research record,
  not as cost events, so they were missing from spend views and agent caps. Now metered (list calls at
  the full, not batch, price: slightly over-counted, the safe side).
- **Manual revenue is its own table, not a rail on `revenue_events`** (the plan said a rail). Reason:
  learning code reads `revenue_events`; a separate table means a typed-in number can't reach it by
  accident (rule 12), and no table rebuild was needed. A test fails if any other code reads it.
- **Smartlead "created paused" — the plan was wrong.** The plan table said the adapter creates campaigns
  paused. It doesn't: it creates the inbox's one standing campaign on the first *live* send, reads its
  settings back (one step, tracking off), then starts it. Nothing reaches Smartlead before Gate A (dry
  run never builds the client). Not changed; Archie's call whether new campaigns should wait paused.

## 2026-12-13 — Archie approved Phase 4, with three decisions

1. **The website build stays the offer for research ideas.** Its cost to serve (£40) and the 1-in-300
   conversion rate stay labelled assumed. New: once the first real send on the offer is 30 days old,
   the daily `plan_outbound` job raises **one** idea card (one per offer version) proposing updated
   figures. The figures are worked out in code from the ledger only (rule 12): real, non-dry-run,
   non-synthetic, non-holdout sends; replies; paid non-test sales; and real spend.
   - P(paid) is the Beta posterior (1 + paid) ÷ (300 + sends).
   - Cost to serve is measured only once something has sold; until then it stays assumed.
   - Cost to acquire is real spend ÷ paid; with no sale yet it is cost per lead ÷ the new P(paid), labelled
     estimated.
   - Approving the card is Archie's go-ahead to change `offers.json` and `allocator.json` as a new config
     version. Nothing changes by itself.
   (`packages/nodes/src/offer-figures.ts`)
2. **Smartlead campaigns are created PAUSED and start only from Archie's dashboard launch.**
   - Engine statuses: awaiting_launch → launch_approved → active, or paused (core migration 0053,
     `provider_campaigns` plus an event log).
   - A new campaign opens a `provider_campaign_launch` card. It shows the checks: not sending yet; the
     sequence copy (plain text, stop on reply, opt-out line); the sending inbox; tracking off; and the
     daily send limit (the lower of our warm-up limit and Smartlead's own limit). The Launch option is
     offered only when every check passes.
   - Telegram can never answer this card (`telegram.json`: dashboard only), and a defaulted card starts
     nothing.
   - Only `launchApprovedCampaigns` (in the provider sweep) sends START. Before it does, it checks the
     approval is real, unused and from the dashboard, and runs the checks again. It then reads the
     campaign back from Smartlead.
   - Every sweep compares our status with Smartlead's.
     - If Smartlead is sending when we didn't start it, we pause it there, record the mismatch and raise
       an urgent incident.
     - If Smartlead is paused when we think it's active, we stop using it, raise an incident and open a
       fresh launch card.
   - This replaces the old behaviour, where the first live send started the campaign itself.
3. **x402 routes come back to the public address later**, as named exact routes with the same bypass
   checks, when x402 services go live. Logged in `docs/backlog.md`; nothing changed now.

## 2026-12-13 — Core build Phase 5: watcher and fixer (built, waiting for review)

- **The checks never call a model.** They run every 15 minutes, gated inside the existing 5-minute cron
  by the controls key `watcher:last_tick`. Checks:
  - failed runs and stalled runs;
  - the four send breakers: bounce rate, bounce per inbox, opt-out spike and complaint rate;
  - a rising negative-reply trend;
  - spend running faster than normal;
  - tickets blocked for 24 hours;
  - failing keys and dead letters;
  - a mismatch between our campaign status and Smartlead's.
- **Findings become incident tickets.** Each has a unique `finding:<key>` and its evidence as comments.
  A repeat finding doesn't open a second ticket.
- **One model call per NEW incident**, only to explain it in plain English. It is metered as the watcher
  agent (`_watcher`) and skipped if it wouldn't fit under the watcher's £1 a day or the global cap. A
  quiet tick costs £0.
- **The fixer can only use a closed list** (`packages/guardrails/src/fixes.ts`). Every fix *stops*
  something; nothing on the list starts, raises or spends:
  - pause a campaign;
  - pause an inbox;
  - pause a domain's inboxes;
  - pause the queue.

  Each fix is a child `fix` ticket recording before and after. The fixer gets at most 2 attempts per
  incident; a third attempt is refused, and every refusal or failure goes to Archie as an urgent alert.
- **The deny-list is in code** (`packages/guardrails/src/agent-limits.ts`, `assertAgentMay`). The watcher
  and fixer can never:
  - start or resume sends or the queue;
  - create or launch a campaign;
  - raise a budget, cap or spend tier, or top up a pool;
  - raise autonomy;
  - decide or approve anything;
  - change guardrails or kill switches.

  Each place that does one of those checks the caller. The tool registry also refuses every external
  tool for their playbooks. A test lists each denied action with the function that guards it.
- **Assumed:** the watcher thresholds in `packages/config/src/watcher.json` (the plan's decision-F
  defaults: stalled = 3× the median and at least 30 minutes; negative trend +10 points over 50 replies;
  spend 2.5× the 7-day hourly norm and at least £2).
  - The four new rules (stalled, trend, spend, blocked) record incidents without messaging Archie for 7
    days from 2026-12-13.
  - The breaker-based checks and integration errors alert at once.

## 2026-12-13 — Phase 5 approved; wide fixes alert at once; go-live runbook

- Archie approved Phase 5 with the default watcher thresholds. They stay labelled assumed.
- **Wide fixes alert at once.** When the fixer pauses the whole queue or every inbox on a domain, Archie
  gets an urgent Telegram alert immediately:
  - on the first attempt, not only after 2 failed ones;
  - even during a check's record-only week;
  - sent by the watcher job itself, not left for the next Telegram tick.

  Fixes on one campaign or one inbox are unchanged.
- **The go-live runbook is written** (`docs/runbooks/go-live.md`): from "Gate A complete" to the first
  campaign launch card. No new features after this (Archie).

## 2026-12-14 — Review fixes 1–3: one spend gateway, one send gate

An independent review of the branch found that the global cap wasn't the ceiling for every paid call,
and that follow-ups skipped the send gate. Archie asked for structural fixes.

- **One spend gateway** (`packages/infra/src/spend-gateway.ts`). Every model call (Claude, Gemini, the
  Batch API) and every paid tool reserves its WORST-CASE cost before it runs: against the global day,
  its ticket (or task) budget, its playbook's day and its agent's day. It settles the real cost after.
  A refusal throws and the call never runs. An architecture test fails if new code builds a real model
  or paid client anywhere else, meters a model without guarding it, or calls a model from a file
  nobody has reviewed.
- **No unreserved path.** A call that names no task, ticket or system budget is refused. Untasked calls
  charge a named **system budget** (`packages/config/src/system-budgets.json`). Each one is a real
  ticket per calendar month, capped at its monthly figure. When it is used up, calls are refused and the
  ticket is blocked for budget until Archie tops it up on the normal card.
- **Assumed system budget sizes** (rule 23, for Archie to confirm):
  - replies £15 a month, at most £0.50 an hour (so mail sent to the reply address can't drive spend);
  - idea questions £5; planner £10; lead explanations £5; workflows £5; Telegram asks £5;
  - watcher explanations £10 (Archie, 2026-12-14; was £30); website extraction £10; node eval runs £10.
- **The budget counter sees all recorded spend.** Before, the Budget Durable Object read cost_events
  once per scope per day and then ignored later rows. It now takes the larger of its own counter and
  what's on record at each reservation.
- **The caps count every real-money call:** live, planner and probe calls, and sandbox calls on the real
  model. Only fake-model (synthetic) sandbox calls are left out. Before, only `live` counted.
- **The ICP list ticket's cap is the list call's worst case**, worked out in code (£0.04 at today's
  prices), not its expected cost (£0.006, which a worst-case hold could never fit). The card still
  quotes the expected cost and shows the cap.
- **The website extraction pipeline** (`ingestWebsites`, hand-run only, no Worker job calls it) keeps its
  own meter and daily-cap check, because the verification package can't depend on infra. A test checks
  it has no runtime caller.
- **One send gate** (`assertCampaignMaySend` in `packages/nodes/src/email-provider.ts`). First emails
  and follow-ups (replies in the thread) both need, in order:
  1. the campaign active in the engine;
  2. a valid dashboard launch approval by Archie for that campaign;
  3. its settings read back safe from Smartlead;
  4. the inbox healthy and under today's limit.

  Follow-ups now count toward the inbox's daily limit. A paused campaign sends nothing.

## 2026-12-14 — Review fixes 4–10 and the held first email

- **Every pause reaches Smartlead and is read back (fix 4).** A pause by Archie (kill switch, queue
  pause, dashboard or Telegram), a breaker, the watcher or the fixer now pauses the live Smartlead
  campaign through the API (`pauseAtSmartlead`, swept by `enforcePauses`) and reads its status back. If
  Smartlead doesn't confirm, an **urgent incident** says what Smartlead actually reports, never what we
  meant to do. A queue pause by a spend cap ("budget"/"spend_cap") stops paid work but does not pause
  Smartlead (it isn't about sending). Resuming means launching again from the dashboard card.
- **The Worker lets in Archie's email only (fix 5).** `requireAccess` compares the verified token's email
  with `OWNER_EMAIL` (a Worker secret Archie sets; never committed) and refuses anyone else, and anything
  with no email (service tokens). With `OWNER_EMAIL` unset every request is refused. The actor on every
  decision comes from the verified token (`actorOf`), never from a request header; an architecture test
  fails if code reads the email header. The deploy check fails on any guarding Access policy that isn't
  "Allow → exactly your email".
- **The Access check (fix 6)** fails on an empty `PUBLIC_BASE_URL` (it used to skip), reads the host from
  the shell/.dev.vars, every wrangler `vars` block and the live Worker's settings and fails if they
  differ, treats `0.0.0.0/0`, `::/0`, country rules and Everyone as public, and a failed `--live` run
  says the new version is already live. **The next deploy stops until `PUBLIC_BASE_URL` and
  `OWNER_EMAIL` are set**, by design.
- **Telegram plan approvals (fix 7)** count the plan's own budget (the larger of its `budgetGbp` and its
  compiled worst case), not the estimate on the card, against the £50 limit and the rolling total.
- **Deny-list (fix 8).** Resuming (breaker, postmaster, failing key), raising caps (budget split, "keep
  running" on low runway), pool top-ups and launches are refused for the watcher and fixer inside the
  decision effects themselves (`AGENT_DENIED_OPTIONS`), not only by `decide()`. The fixer gets a
  pause-only `FixerStorage`, never the database. The kill-switch write scan now catches every spelling
  and any unreadable key. A live send names its real actor (the task's playbook); one without an actor
  is refused.
- **Smartlead webhook (fix 9)** checks size (256 KB, config) and signature before any database read.
- **Error logs (fix 10)** are one scrubbed line (no keys, tokens, emails, query strings or token paths),
  never the raw error object.
- **The held first email after Launch needs approving again.** Launch sends nothing by itself; an email
  held for the launch goes back to Archie as a fresh draft card and sends only on a new approval. Why:
  that approval was given before the campaign existed, and a launch approves a campaign, not an email.

## 2026-12-14 — Re-review fixes before merge (M1–M3, L4, actor)

- **Budget pauses have their own key (M1).** A spend cap now writes `queue:budget_paused`, never
  `queue:paused`, so a cap refusal can't overwrite or hide a safety pause from the fixer, the watcher,
  Telegram or the dashboard. Paid work stops if either key is on. Sending (`enforcePauses` and the launch
  sweep) treats a kill switch or `queue:paused` as blocking, whatever the budget key says. An old launch
  card approved during a safety pause is refused and the campaign stays paused. Resuming the queue clears
  both keys. **On upgrade, a deployed `queue:paused` written by "budget" now counts as a safety pause.**
  That fails safe: Archie resumes it once.
- **No reply is dropped (M2).** The deterministic opt-out and complaint rules run on every reply first,
  before and regardless of budget. If the model can't classify a reply (budget refused or any error), the
  contact goes on the suppression list straight away (source `manual`, "pending review"), so no more
  emails of any kind go to them. A `reply_review` card asks Archie to mark it opt-out or not, or wait
  for budget (safe default). The replies job looks back 35 days (`send_rules.reply.retry_lookback_days`),
  so a held reply is retried and classified once budget returns. Once Archie answers the card, it isn't
  retried. **The suppression is permanent** because the list only grows (rule 14), even if the reply turns
  out not to be an opt-out. We chose losing one contact over emailing someone who may have asked us to stop.
- **Scrubbed logs (M3).** Both `console.error` lines in `runtime-worker.ts` go through `safeLogLine`.
  Smartlead HTTP errors redact email addresses from the path and the body. A test checks every console
  call in the runtime Worker uses `safeLogLine`.
- **Agents can't raise ticket budgets or spend tiers (L4).** `ticket_budget.top_up` and
  `spend_tier.raise` are in `AGENT_DENIED_OPTIONS`.
- **No fallback actor on the Worker.** `actorOf` returns "archie (local dashboard)" only on the local
  Node runtime. On the Worker, with no verified email, it throws and the request gets a 403
  `no_verified_actor`.
- L1–L3 and L5–L8 are in `docs/backlog.md` (items 5–11).

## 2026-12-14: Departments plan, decisions A–D (Archie)

Plan: `brain/build-reports/departments-plan.md`.

- **A. Build now, in dry-run.** Steps 1–4 are built on `claude/gifted-gauss-hakgez` alongside go-live.
  Everything is simulated, and nothing reaches production until Archie approves each gate. This lifts the
  2026-12-13 "no new features" freeze for this plan only.
- **B. Memory lives in the Vault (D1 `note_versions`), not R2.** It already gives versions, rollback,
  provenance (rule 21) and a viewer. Paths: `memory/<department>/…` and `memory/company/…`.
- **C. Models return typed answers and code acts.** No free tool-calling loops. Tools such as
  `set_followup` are applied by code through the tool registry, so there's no tool-call translator per
  provider.
- **D. ICP judges are a pass/fail checklist.** Code filters the variants, and the existing bandit ranks
  the survivors on real replies. Rule 4 is unchanged.

## 2026-12-14: Departments plan, decisions E–J (Archie)

- **E. The department level is a ceiling over the existing node rungs** (0→R0, 1→D1, 2→S2, 3→V3). There
  is no third ladder. Outbound starts at level 0, so Archie approves every external action. Only Archie
  raises the level, by editing the spec (CODEOWNERS).
- **F. Telegram stays a private chat.** Forum topics wait for department #2.
- **G. Dropped:** the credential-proxy Worker (keys.ts already injects and scrubs keys inside the tool
  registry), the cheap-model safety screen (comply stays deterministic) and Coinbase wallet work.
  `wallet_spend` is always blocked by policy.
- **H. Timers run on the existing 5-minute cron.**
- **I. Mid-run events: only `queue` is built.** `fold` and `interrupt` stay as config names for later.
- **J. Starting numbers, all ASSUMED (rule 23):**
  - outbound `daily_model_gbp` £5;
  - `approval_threshold_gbp` £0 while at level 0;
  - follow-up 4 days after an unanswered reply;
  - `memory.max_context_tokens` 6,000.

## 2026-12-15: Departments step 1 follow-ups (Archie)

- **Before step 4 the inbox only records.** The outbound `reply_received` handler logs a step and ends
  `nothing_sent`. There's no handler for `timer_due` yet. A run's context carries no model and no tool
  registry. A test fences storage to `events` and `dept_runs`. The `replies` job stays the only path that
  acts on replies.
- **Set-aside inbox events are quiet.** An event that fails every attempt is marked `failed` and listed in
  the 08:00 Telegram digest (count, event ids, last run error), with no message of its own. It doesn't
  create a `dead_letters` row: that would send an urgent alert, open a `dead_letter` card and raise a
  watcher incident.
- **One logical send goes out once.** Step 4 adds `dept_outbox` (core 0056) keyed on department + origin
  event + action, and that key becomes the registry's effect key (plan, step 4).

## 2026-12-15: The trunk moves to `main`

- **What:** `main` replaces the session branch `claude/nifty-curie-91l1nq` as the default branch. Runbooks
  (`go-live.md`, `outbound-go-live.md`, `deploy.md`) now say `main`. Build reports, gate reports and older
  decision entries keep the old name because they record what happened at the time.
- **Why:** an auto-generated session branch as trunk is confusing and had no protection, so CODEOWNERS
  protected nothing.
- **Not in code:** the CI and Deploy workflows, `wrangler.jsonc` and the scripts name no branch, so nothing
  else changes.
- **Done by Archie (a cloud session can't):** create `main` (or rename the default branch), make it the
  default, add the ruleset (PR + Code Owner review, repo admins bypass), and limit the `production`
  environment to `main`.

## 2026-12-17: One queue job per invocation, and every job run logged

- **What:** the `ae-jobs` consumer takes one message per invocation (`max_batch_size` 10 → 1). The queue
  consumer logs one structured line per job run: `{ msg: "job_run", job, outcome, ms, d1_calls }`, where
  `d1_calls` counts D1 round trips (each a Workers subrequest), the job's runtime set-up included.
- **Why:** on 2026-12-17 at 20:58:45, the first queue batch after the deploy (4 jobs, 145 s) exceeded the
  per-invocation subrequest limit and `departments` and `watcher` failed with "Too many API requests by
  single Worker invocation". Jobs in one batch share one budget, so one heavy job fails the others. With
  one job per invocation each job gets its own budget (about 4,000 more invocations a day, within the
  Paid plan's included requests).
- **Held:** batching or capping the heavy job waits until the log names it. `limits.subrequests` is not
  raised (Archie, 2026-12-17).

## 2026-12-18: The v4 Phase 1 gate checks seed problems only

- **What:** criterion 5 of `runV4Phase1Gate` (`apps/api/src/gates/v4-phase1.ts`), which the pre-deploy
  rehearsal runs on a copy of production, now counts and checks only problems whose `source` is
  `SEED_PROBLEM_SOURCE` (`packages/infra/src/problems.ts`). Both halves are scoped: the map count must equal
  the problems seeded from ideas, and no seed problem may have evidence or a status other than sensed
  (rule 23). Problems from other sources are reported in the evidence, not checked. `problems.map()` and
  `problems.evidencedCount()` take an optional `source`; without it they behave as before (the mood board).
- **Why:** 3 minutes after the 2026-12-17 deploy, the Worker registered the signed opportunity config and
  wrote `prb_no_modern_website` (`source` `opportunity_config`). The gate assumed every problem came from
  seed ideas, so Deploy run 50170026658 was refused in the rehearsal. Opportunity-config problems are
  expected to gain evidence and change status as outreach runs, so checking them would refuse every deploy
  after real activity (Archie, 2026-12-18).
- **Tests:** `v4-phase1.test.ts`: an `opportunity_config` problem with evidence and status `evidenced`
  passes; a seed problem with evidence still fails.

## 2026-12-19: UI Phase 1 (mockup shell and Hub)

- **What:** the dashboard takes the mockup's light theme (white, slate ink, blue `#1D4ED8` action) and
  Inter (`@fontsource/inter` 5.3.2, self-hosted, no font CDN). Colours live in
  `packages/config/src/tokens.json` (version 2) and are generated into CSS; tests hold every text colour
  at WCAG AA. The bottom bar is the mockup's five tabs: Hub, Agents, CRM, Money, Sources. Control (bell
  row's gear icon) holds Settings, the frozen Phase 4 card and "Old pages" (Missions, Map, Analytics and
  the v3 pages, kept for one phase). Old links redirect once.
- **What:** a read-only `GET /api/hub` (`apps/api/src/hub.ts`) feeds the Hub. It is pulled forward from
  Phase 3 because Archie asked for the "Blocked by you" card to list the LIA, notice URL, booking link,
  letters and the £149 placeholder price with the leads each holds. Lead counts come from real,
  non-synthetic held allocations (`comply:…named_person…` for the LIA and notice URL, `route:held` on UK
  businesses for letters) and from positive replies with no sale (booking link, price). The price title
  reads from the fulfilment-ready assumed offer in `offers.json`, so it changes with config.
- **What:** the Hub pipeline uses the data model's order (Mapped, Allocated, Verified, Sent, Replied,
  Positive, Customer), not the mockup's Mapped, Verified, Allocated: an email is only verified after the
  lead is allocated. The reply rate is hidden below `missions.json` `hub.reply_rate_min_sends`
  (100, **assumed**). "Held for running calls" shows from Phase 3 (no reservation total exists yet).
- **What:** the Hub's 30-day revenue reads `revenueSince` in `packages/nodes/src/outbound-analytics.ts`,
  so manual revenue is still read only by the analytics code (rule 12 test unchanged).
- **Why:** Archie's answers to `PLAN-ui.md` (2026-12-18). Phases 4–7 stay frozen until the first 50 real
  sends; Control and Dictation show what they will do with no controls.

## 2026-12-20: UI Phases 2 and 3 (the mockup's pages and their read-only routes)

- **What:** Agents (list and one agent), Money, CRM (Health, Companies, Ideas), Decisions (from the
  bell) and Sources (registry and "Why?") are rebuilt from the mockup over six read-only routes in
  `apps/api/src/ui-routes.ts` (`/api/agents`, `/api/agents/:id`, `/api/money`, `/api/pipeline/health`,
  `/api/trace/:business`). Gate note: `docs/gates/ui-phase2.md`.
- **Why built together:** Archie approved Phase 1 and asked to continue through the pages without
  stopping (2026-12-19). Both phases are UI and reads only; no migration, no write route.
- **What:** CRM Health thresholds live in `missions.json › health`, all **assumed** (the bounce and
  complaint lines match the autonomy ladder's demotion lines; the 1-in-3 reply-to-customer target and the
  £25 cost-per-reply target are from the mockup).
- **What:** Money shows money **held** for running calls (open `budget_events` reservations) beside
  spend, never added to it. A ticket that names the holdout or a cohort is never shown as a cap
  (rule 22).
- **What:** every 6-factor idea shows an estimated RAG from its band (`ideaRag`, Archie's answer 4);
  the measured RAG waits for Phase 6, since no idea is linked to ledger outcomes yet.
- **Kept one more phase under Old pages:** the old CRM table (`#/crm/old`) and the old company page
  (`#/crm/<id>/old`) with notes, never-contact and the outbound fields.

## 2026-12-20: UI Phases 2–3 gate review fixes (Archie: "approved with fixes")

- **What:** Needs you ranks by revenue impact (hot replies → campaign launches → the rest → data checks),
  then money at stake, then deadline, on the server (`GET /api/needs-you`); two or more low-stakes data
  checks collapse into one "N data checks · review" card; only hot replies get the hot-reply style.
  No raw ticket or campaign id on screen: campaign names from the campaign ticket, else "Unnamed
  campaign · <short id>". A cap at or over its limit shows an amber bar and "Capped". The company panel
  gets "Add note" (Vault note `brain/companies/<id>.md`, new version each time) and "Never contact"
  (asks first; `POST /api/suppressions`). Companies list pages at 50. `health.bounce_at_risk` 0.03 →
  0.02. The dry-run pill shows once, in the top bar.
- **Why:** Archie's gate review of Phases 2–3. The tier order and the groups live in
  `missions.json › hub.needs_you` so they change without code. The bounce warning now fires before the
  3% demotion line instead of at it.
- **Correction:** the Phase 2–3 gate note said notes and never-contact were on the old company page.
  They weren't anywhere; they are now on the new panel, through routes that already existed.

## 2026-12-21: the Telegram webhook takes an optional clock (core build Phase 3 gate fix)

- **What:** `AppDeps.telegram.now` (optional). The webhook uses it for the update, the decisions it
  settles and `enforcePauses`; absent, it is `() => new Date()`, the real clock, as before. The core
  build Phase 3 gate passes its fake clock, and makes its deliberately expired code from that clock.
- **Why:** the gate issues 7-day codes and decision deadlines on a fake clock (2026-12-14 07:30 UTC)
  while the webhook judged them by the real one, so from 2026-12-21 07:30 UTC every code was already
  expired and the gate failed on main. Production never sets the field, so its behaviour is unchanged.

## 2026-12-21: the go-live checklist on the Hub (read-only)

- **What:** "Blocked by you" becomes the go-live list. Every tick box in `docs/live-cutover.md` is one
  step in `packages/config/src/golive.json` (101 steps; Stages 7, 8 and Ongoing are one folded line each).
  Each step names a read-only check (`apps/api/src/golive.ts`: config, storage, a non-secret Worker var,
  or whether a key is saved), or none. A step with no record shows grey "You confirm" and never counts as
  done unless Archie lists it in `packages/config/src/golive-confirmed.json` (by pull request), which
  shows "Done · you confirmed on <date>". "Before the first real send" lists the open steps the first
  email can't go without, longest lead time first, then cutover order. Lead times appear only where the
  doc states one (the 4–6 week warm-up).
- **Why:** Archie (2026-12-21) wants one ordered list of what's left before the first 50 real sends, with
  what each step needs from him and which steps block the first send. Reading only (no runtime ticks)
  keeps it free of new behaviour.
- **Rules kept:** a confirmation can't override a step that has a record (the loader refuses it), so the
  list never says done when the engine would still refuse. Keys are read through `KeyRing.list()` (names
  and a saved flag, no values; rule 20). Worker vars are read from a fixed list of non-secret names. A
  test keeps `golive.json` in step with the doc, and one checks every `golive-confirmed.json` step_id.
- **Doc changes:** `live-cutover.md` gains the Article 14 notice page (Stage 0), the booking link and
  the campaign launch card (Stage 6), and names `offers.json` beside `products.json` for prices (6b), so
  the existing "Blocked by you" settings and the launch approval are steps the drift test covers.
- **Review change (Archie, PR #16):** opportunity #1 counts as done for the first send once signed; while
  unpriced it shows "Price not set · blocks first sale" and stays in the first-sale total.

## 2026-12-22: data retention (daily job, dry run until approved)

- **What:** a daily job (`packages/infra/src/retention.ts`, run from the scheduled `decisions` job from
  03:00 UTC) wipes everything that links a person to our outreach once its period is up: found emails
  and email checks (source fetches past their source's `retain_days`), contacts' name, email, title and
  verification fields, message text (outbox, mailbox, run log), notes on drafts (`approvals.item_shown`,
  `edited_text`, `comment`), webhook payloads, dead-letter bodies and letter PDFs (the R2 object first,
  then the row). Keys, business ids, dates and statuses stay, so outcomes and the ledger still add up.
  Periods are in `packages/config/src/retention.json` and are **assumed** (Claude Code's suggestion, not
  legal advice) until Archie confirms them.
- **Never touched:** suppressions (kept forever) and Companies House facts: `claims`, `verified_facts` and
  their history, including directors' names from the public register (Archie's decision). No statement in
  the job names those tables, the config loader refuses a file that drops them from `never_touch`, and
  tests check both.
- **Approval:** until Archie approves the `data_retention` decision card, each day's run is a dry run that
  only counts (shown on the card and the runtime status). Safe default "Not yet" wipes nothing; a
  defaulted card is never an approval (rule 19). Wipes can't be undone, which is why the first real run
  waits for him.
- **Why:** Archie (2026-12-22) approved the plan in `docs/plans/data-retention.md`, with the decision on
  directors' names above.

## 2026-12-22: erase one person on request (built)

- **What:** Controls → Privacy requests. Archie enters an email, or a full name plus the company. Find is
  read-only and lists every place that holds the person (three databases and R2), each marked wiped,
  kept (with the reason) or converted. Opening a request records it (keyed hashes only, received and due
  dates, how identity was checked, the outside steps to tick) and opens one `erasure` decision. After his
  recorded approval he re-enters the same details and presses Erase; the job checks them against the
  stored hashes, wipes, rebuilds the affected facts, then searches again. The request is done (with its
  completion date) once nothing is left and every outside step is ticked. Open requests show their due
  date on the Hub's go-live list.
- **Archie's decisions (PR #20):**
  1. A plain suppressed email is **replaced** by its keyed hash on erasure, the single exception to "the list
     only grows". No entry is ever deleted (static test: no `DELETE FROM suppressions` anywhere; the only
     `UPDATE suppressions` is that replacement).
  2. Existing domain and company suppressions are kept; erasure creates none.
  3. **Keyed hash**: HMAC-SHA-256 with the Worker secret `ERASURE_HASH_KEY` (Keys page, name and status only;
     only `packages/infra/src/keys.ts` reads it). Both suppression checks and contact saves match keyed
     entries. No key: erasure refuses, and once any keyed entry exists every send check fails closed. The
     notices claim irreversibility only because of the key.
  4. Non-Companies House claims that name the person are **redacted in place** (value `"[redacted]"`, reason
     `erasure`): the only edit ever allowed to a claim. The database trigger refuses every other update and
     any update to a Companies House claim; tests check the trigger, the code and the facts.
  5. A sole trader's business name is blanked (`[erased]`) when it is the person's own name. A Companies
     House company is never renamed.
  6. Built now as a compliance item, outside the frozen UI phases: one minimal screen in existing styles.
- **Not covered, and said so on the record:** the real mailbox thread and the laptop Companies House cache
  (`data/`) are tick items; graph `RunState` Durable Objects and AI providers' own retention aren't reached;
  D1 Time Travel keeps up to 30 days, so a restore to before an erasure means running it again.
