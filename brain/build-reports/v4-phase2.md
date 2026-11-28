---
type: build-report
date: 2026-11-28
status: v4 Phase 2 built and gated (synthetic data, dry-run); waiting for Archie
plan: PLAN.md
gate: docs/gates/v4-phase2.md
---

# v4 Phase 2: the guardrail layer (and your three conditions)

**Gate: 17 of 17 passed.** `pnpm check` is green (791 tests in 107 files). Everything ran on synthetic
data with fakes. **Nothing was sent, charged or deployed.**

## Your three conditions first

1. **Build reports are out of the Worker bundle, and CI tests what deploys.**
   - `scripts/gen-brain.ts` leaves out `brain/build-reports/`;
   - both CI and Deploy regenerate the bundle before typecheck and tests;
   - `tests/brain-bundle.test.ts` pins both.

   On the Worker the Vault shows the other 6 notes; locally it still shows everything.
2. **Nothing deploys until migrations pass on a copy of production.** `pnpm cf:deploy` (GitHub and
   laptop alike) now runs `pnpm rehearse:prod` first. It:
   - exports each production database (read-only);
   - loads the exports locally;
   - applies every pending migration, runs the v4 backfill and re-runs the Phase 1 gate on that copy.

   Any failure stops the deploy, the copy is deleted, and only counts are printed. It's tested on a
   pre-v4 copy with real rows (pass) and on a drifted one (fails, nothing deploys). It hasn't run against
   your real production yet; the first deploy runs it. Cloudflare's docs say an export briefly holds
   up other requests to that database.
3. **x402 refuses paid data end to end, verified facts included.** Eight checks, all passing:

| Check | Result |
|---|---|
| Facts take the most restrictive lane of their claims | A paid claim makes the fact paid, even alongside an open claim (cautious: that field is dropped from x402) |
| x402 asks the facts query for the paid lane | Refused outright |
| x402 asks for open facts | Only open facts come back |
| The real paid x402 route (402, payment, response) | No paid field or value in the response |
| The human company check | No paid field or value |
| Our own outreach reads the paid contact | Allowed (that's what own-use terms permit) |
| Tool registry | A customer-serving tool can't be declared for paid data; a paid task can't call one; own-outreach tools work |
| Graph compiler | A paid graph that serves a customer is refused; the same graph as own outreach compiles |

## What's built (`packages/guardrails`: no model, read-only to agents)

| Part | What it does |
|---|---|
| Compliance packs | `uk@1` (12 rules: PECR corporate-only, unknown recipient type blocked, Companies House match, sender identity, opt-out, trading disclosures, 90-day cooldown, plus the shared floor) and `us@1` (10 rules: CAN-SPAM postal address, accurate headers, honest subject, ad identification, opt-out, plus the shared floor). Every rule has a pass and a fail test. No AI voice or SMS channel exists to pass |
| Suppression | One list, checked by address, domain, Companies House entity and business. It only grows: there's no remove anywhere |
| Spend caps | Per opportunity, per day and per stage, beside the global cap; all or nothing |
| Deliverability | Inbox warm-up: 10 a day, doubling weekly while healthy, capped at 40 |
| Circuit breakers | Bounce spike, complaints at 0.08%, opt-out spike, spend overrun, schema drift, verifier collapse, inbox limit. Each trips just over its line and not under. A trip pauses its target and opens one decision whose safe default is "stay paused" |
| Audit log | Every send check writes one entry: what, to whom (hashed), basis, sources, pack, guardrail fingerprint |
| Immutability | Agent-facing code can't write guardrail state; the gate planted such a write and CI failed. New compiler rule 17 refuses graphs holding guardrail state. CODEOWNERS covers the safety layer. A send under a changed guardrail bundle is refused |

## Not done, and why

- **The compliance wording isn't checked against the FTC and ICO pages yet.** You approved adding
  `www.ftc.gov` and `ico.org.uk`, but this session's page reader still couldn't resolve them, and a
  direct fetch was refused by the session's permissions. I didn't fill the rules in from memory. They
  follow PLAN.md §6.2 as you approved it, and every rule says "not checked against source". The legal
  check stays cutover Stage 0, before any real send.
- **The old UK outreach checks stay where they are** (`packages/infra/src/outreach.ts`) and still guard
  `sme_outreach`. The new compliance layer is what the v4 send node (Phase 3) will call. Moving the
  working checks before a new send path exists to test them against would only add risk.
- **Breaker "resume"** is a decision option for now. Acting on it arrives with the send node.
- **CODEOWNERS only bites once branch protection requires code-owner review** (cutover Stage 1d).
  Please turn that on before Phase 4's first real send.

## One decision for you: filling the v4 tables in production

Deploys now create the v4 tables in production, but they start empty: the backfill has only ever run
on copies.
- **Recommendation:** a one-off, idempotent "backfill" job on the Worker, started from a decision
  card you approve (rule 18), with the same code the rehearsal runs. I'd build it at the start of
  Phase 3.
- **The alternative** is running it from your laptop against D1, which needs a new adapter.

## Next (Phase 3, once you approve): the core nodes

`enrich`, `brief`, `verify`, `write_message`, `comply`, `send` and `handle_reply` as contracted nodes
with eval sets. Every non-urgent LLM call goes through the Batch API with prompt caching. A test proves
the deterministic nodes can't reach a model. The real email adapters stay behind dry-run.

**Still the critical path: the sending domains** (PLAN.md §9).
