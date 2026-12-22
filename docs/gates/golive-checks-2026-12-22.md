# Go-live checks, 2026-12-22 (read-only, by Claude Code)

No deploy, no unpausing, no kill-switch change, no model calls, no spend. Evidence for each step Archie asked me
to verify. **Pass** steps are recorded in `packages/config/src/golive-confirmed.json`; nothing else was added there.

| Step | Result | Evidence |
|---|---|---|
| s1.queues | **Pass** (confirmed) | Cloudflare API `accounts/{id}/queues`: `ae-jobs` (consumer agent-engine, max_retries 3, DLQ `ae-jobs-dlq`, delivery paused as intended), `ae-jobs-dlq` (max_retries 10). `apps/api/wrangler.jsonc` 54–67 |
| s1.cron | **Fail** | `wrangler.jsonc` 53 has `*/5 * * * *`, but the live Worker's schedules API returns `[]` (cleared while the engine is paused). Restored by the next deploy |
| s1.durable_objects | **Pass** (confirmed) | API: DO namespaces ChangeFeed, BudgetObject, RunState, DepartmentInbox (SQLite); Workflows ae-engine, ae-graph on `agent-engine`. `wrangler.jsonc` 71–98 |
| s1.deploy_check | **Half checked, not confirmed** | `pnpm check:access --live` stopped on `getaddrinfo ENOTFOUND sites.ejtech.co.uk` (the sandbox has no direct DNS) before probing. By hand, logged out: `/`, `/api/health`, `/inbox` on engine.ejtech.co.uk → 302 to `mute-rice-0c6e.cloudflareaccess.com/cdn-cgi/access/login/…`. The logged-in half is Archie's |
| s1.root_url | **Not confirmed** | Needs a signed-in browser (Archie) |
| s1.budgets | **Pass** (confirmed) | Prod D1 `SELECT key FROM controls WHERE key LIKE 'spend_tier%'` → no rows → default S0 (`packages/infra/src/budget.ts` 168) |
| s1.dead_letter | **Pass** (confirmed) | `pnpm vitest run apps/api/src/gates/v2-phase2.test.ts` → 1 passed; `v2-phase2.ts` 225–247 |
| s1.vault | **Bundle pass, step not done** | `apps/api/src/brain.generated.ts` (committed) holds `brain/ideas/seed-500.csv` and `ranked-ideas.csv`; prod `idea_cards` = 0, so the import (Archie's action) hasn't happened |
| s1d.codeowners | **Fail** | `.github/CODEOWNERS` misses `packages/infra/src/decisions.ts`, most of `packages/contracts/` (only `common.ts`, `query.ts`), several `packages/config/src/*.json`, `packages/storage/migrations/` (the Stage 1d list in `docs/live-cutover.md`) |
| s1d.branch_protection | **Fail** | Ruleset 29820316 "main": PR required but 0 approvals, no code-owner review, no required status checks, bypass for RepositoryRole 5 (admin) always; classic protection: "Branch not protected" |
| s2.ch_docs | **Partial, not confirmed** | developer.company-information.service.gov.uk/authentication (Basic, key as username, blank password) and the resource specs at developer-specs…/resources (companyprofile, officerlist, chargelist, PSC list) match items 1–4, 6, 7. Item 5 (`action_date`, `description_values` on filings, which drive `published_at`) isn't in the published spec; items 8–10 need the real files |
| s2.rate_limit | **Partial, not confirmed** | Rate-limiting guide: 600 requests / 5 minutes, 429 for the rest of the window: matches `client.ts`. The `X-Ratelimit-*` headers the limiter reads aren't documented; confirm on the first live response |
| s3.request_shape | **Pass** (confirmed) | `packages/ports/src/anthropic.ts` model ids, `output_config.effort`, `output_config.format` json_schema vs platform.claude.com docs (pricing, effort, structured-outputs). `gemini.ts` endpoint, `x-goog-api-key`, `responseMimeType` + `responseJsonSchema`, `thinkingLevel` vs the generateContent reference |
| s3.fallbacks | **Pass** (confirmed) | `anthropic.ts` 27, 51: Opus 5.5, Sonnet 5.5, Fable 5.2 send `server-side-fallback-2026-07-01` + `fallbacks: "default"`; Haiku and batches send none. Docs: …/server-side-fallback and …/reference/fallback-models |
| s3.prices | **Fail** | Claude Opus/Sonnet/Haiku 5.5 all match the pricing page. Out of date or missing: Gemini 3.8 Flash doubles 1 Jan 2027 ($1.50 / $7.50; cache $0.15); Gemini 4 Carbon cache $0.20 and Flash cache $0.075 missing; Haiku 5.5 cache writes ($0.125 / $0.20; $0.625 / $1 over 100k) missing; £0.79/$ unchecked since 2026-11-18 |
| s3.real_adapters | **Fail** | The local agent runner has no `LIVE=1` switch; real adapters run only on the Worker (`MODEL_LIVE`, `apps/api/src/runtime-worker.ts` 150). Working live can't be shown without a paid call |
| s4.user_agent | **Fail** | UA `EJTECH-verification-bot/1.0 (+https://ejtech.co.uk/bot)` (`packages/ports/src/web-real.ts` 18, `apps/api/src/outbound-clients.ts` 58). The URL redirects to www.ejtech.co.uk/#/bot, which renders "Page not found" |
| s6.provider_api | **Fail** | All 14 endpoints and body fields in `packages/ports/src/smartlead.ts` exist in api.smartlead.ai/openapi/core.json; base URL matches. But `packages/nodes/src/email-provider.ts` 1211 stores `email_stats_id` from `EMAIL_SENT.message_id`, while the webhook events reference (api.smartlead.ai/api-reference/webhooks/events) says to reply in thread with `email_stats_id` = the `EMAIL_REPLY` event's `stats_id` |
| s6b.event_fields | **Fail** | `toSubscriptionEvent` (`packages/ports/src/payments.ts` 158) reads `invoice.subscription`, removed in Stripe API 2025-03-31.basil (docs.stripe.com/changelog/basil/2025-03-31/adds-new-parent-field-to-invoicing-objects); current version 2026-12-16.endive; no version is pinned. Renewals would be dropped. `charge.refunded` reads `metadata.subscription_id`, which nothing sets. Checkout session fields match |
| s6b.replay | **Test passes, not confirmed** (Archie, 2026-12-22: not done while s6b.event_fields is broken) | `pnpm vitest run apps/api/src/gates/v2-phase4.test.ts` → 1 passed; `v2-phase4.ts` 176–185, 313–322 |
| s0.demo_privacy | **Matches the draft, not confirmed** (Archie, 2026-12-22: the notice isn't published) | `DEMO_PRIVACY_LINE` (`packages/infra/src/demo-visits.ts` 10–11) quoted word for word in `docs/legal/privacy-notice.md` §3 |

## Also found

- **Production is behind `main`.** Last deploy 2026-12-18 (Deploy run 50259323510, commit 17c97ff). PRs #14 and #16 are merged but not live.
- **No email, letter or demo page links a privacy notice or the Article 14 notice**, though `docs/live-cutover.md` Stage 0 expects it. A footer change is needed before named-person sends.
- **No personal-data deletion job.** `retain_days` is stored per source but nothing deletes expired data.
- **Letter opt-out** by email or post has an API route (`POST /api/letters/opt-out/:entity`) but no dashboard button.
- ico.org.uk answered HTTP 403 to automated requests, so the UK rules weren't checked against the live ICO pages.
