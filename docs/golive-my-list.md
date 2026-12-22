# Go-live: what's left for you

Written by Claude Code on 2026-12-22 from `packages/config/src/golive.json` (101 steps) after the read-only
checks in this PR. The Hub's "Blocked by you" card is the live version of this list; steps the engine reads for
itself (marked **auto**) turn done there on their own once you've done them. One line per step: what to do,
**where**, and **send me** what I need back. Menu names on third-party sites are as I understand them today;
if a screen looks different, the step still means the same thing.

## Start today (longest lead time)

1. **s6.domains** (takes 4–6 weeks of warm-up, start first) — buy 2 UK lookalike sending domains (never ejtech.co.uk or the claim-sites domain) and add SPF, DKIM and DMARC `p=none` — **where:** your registrar → DNS (or Cloudflare dashboard → the domain → DNS) · **send me:** the two domain names.
2. **s6.smartlead_plan** — take a plan that includes API access — **where:** smartlead.ai → Settings → Billing · **send me:** the plan name.
3. **s6.inboxes** (auto) — create 2 inboxes per domain, add each to Smartlead as an email account, then to the engine — **where:** your mail host; Smartlead → Email Accounts → Add; engine → Controls → Inboxes · **send me:** "done".
4. **s6.warmup** (takes 4–6 weeks) — turn warm-up on for every inbox — **where:** Smartlead → Email Accounts → each inbox → Warmup · **send me:** the date you turned it on.
5. **s6.tracking_off** — open and click tracking off — **where:** Smartlead → campaign/account settings → Tracking · **send me:** "done" (the engine also refuses a campaign with either on).
6. **s6.postmaster** — add and verify each sending domain (a DNS TXT record) — **where:** postmaster.google.com → Add domain · **send me:** "done".
7. **Deploy what's merged** — production was last deployed on 2026-12-18 (Deploy run 50259323510, commit 17c97ff); the UI rebuild (#14) and the go-live checklist (#16) are merged but **not live** — **where:** GitHub → archiejenko/agent-engine → Actions → Deploy → Run workflow on `main` · **send me:** the run link.

## Blocks the first real send

8. **s1d.branch_protection** — main's ruleset has 0 required approvals, no code-owner review, no required status checks, and a bypass for the Admin role — **where:** GitHub → repo → Settings → Rules → Rulesets → "main": require a PR, 1 approval, code-owner review, required status check `check` (the CI workflow's job), block force pushes · **send me:** "done".
9. **s1d.codeowners** — CODEOWNERS misses parts of the safety layer: `packages/infra/src/decisions.ts`, most of `packages/contracts/` (only `common.ts` and `query.ts` are listed), several `packages/config/src/*.json` and `packages/storage/migrations/` — **where:** reply "add them" and I'll open a PR (`.github/` is yours to approve) · **send me:** "add them".
10. **s0.lia** (auto) — edit and approve `docs/legal/lia.md`, give it a reference — **where:** this PR's file; then put the reference in `send-rules.json` → `lia_ref` · **send me:** the reference (I'll make the config PR).
11. **s0.notice_page** (auto) — edit `docs/legal/article14-notice.md`, publish it on ejtech.co.uk — **where:** your website editor · **send me:** the page URL (I'll set `named_person.notice_url`).
12. **s0.privacy_notice** — edit and publish `docs/legal/privacy-notice.md` (www.ejtech.co.uk/#/privacy shows "Page not found" today; the site now describes the business OS / agent products, so the notice may need a section for those too) — **where:** your website editor · **send me:** the URL, and "yes/no" to me adding a privacy/notice link to the email and letter footers (code change).
13. **s0.ico** — pay the data protection fee for EJTECH Ltd — **where:** ico.org.uk → For organisations → Data protection fee → Register · **send me:** the registration number.
14. **s6.trading** (auto) — EJTECH's exact registered name, company number and registered office — **where:** find them at find-and-update.company-information.service.gov.uk → EJTECH LTD · **send me:** the three values (I'll fill `infra.json` → `sender.legal`).
15. **s6.sender** (auto) — your real from address (on a sending domain) and postal address — **send me:** both (I'll fill `infra.json` → `sender`).
16. **s6.smartlead_keys** (auto) — save `SMARTLEAD_API_KEY` and `SMARTLEAD_WEBHOOK_SECRET` — **where:** Smartlead → Settings → API key / Webhooks → signing secret; engine → Controls → Keys · **send me:** "saved".
17. **s1c.provider_terms** (auto) — read Smartlead's terms for B2B cold outreach, then save the key (item 16) — **where:** smartlead.ai/terms · **send me:** "terms OK".
18. **s6.inboxes_linked** (auto) — link each inbox to its Smartlead account — **where:** engine → Controls → Inboxes → "Show Smartlead accounts" · **send me:** "done".
19. **s3.anthropic_key** (auto) — set a monthly limit (£20 covers the runs below), then save the key — **where:** platform.claude.com → Settings → Limits; engine → Controls → Keys → `ANTHROPIC_API_KEY` · **send me:** the limit you set.
20. **s6.real_evals** (auto) — `pnpm eval:nodes --real --yes` on your laptop (~£4.08), commit the two files, deploy — **where:** your laptop; see `docs/review/s5-model-runs.md` · **send me:** the PASS/FAIL lines.
21. **s3.model_live** (auto) — set `MODEL_LIVE` to `"1"` in `wrangler.jsonc`, then deploy — **send me:** "go" and I'll open the PR.
22. **s6.opportunity_1** (auto) — set P1, P2 and the setup fee in `opportunity-1.json`, then sign it — **where:** send me the prices; then engine → Needs you → "Sign opportunity…" · **send me:** the three prices.
23. **s6.graph** (auto) — read `packages/config/src/offer-copy.json`, then both graph flags to `"1"` — **send me:** "go" and I'll open the PR.
24. **s6.provider_api** — **fails today**: the follow-up reply reads the thread id from the `EMAIL_SENT` event's `message_id`, but Smartlead's docs (webhook events reference, read 2026-12-22) say to reply in a thread with `email_stats_id` = the reply event's `stats_id` — **send me:** "fix it" (a code change).
25. **s6.uk_rules** — answer `docs/review/s6-uk-rules.md` · **send me:** the Y/N answers and the date you read the ICO pages.
26. **s6.holdout** — answer `docs/review/s6-holdout.md` · **send me:** yes/no.
27. **s6.footer** (auto) — paste the footer's opt-out text into Smartlead's unsubscribe setting — **where:** Smartlead → Settings → Unsubscribe text · **send me:** "done".
28. **s6.no_hand_sends** — never send to prospects from Smartlead by hand · **send me:** "agreed".
29. **s6.launch** (auto) — approve the campaign's launch card — **where:** engine → Needs you · **send me:** nothing.
30. **s6.first_5** (auto) — last, your call: turn the global kill switch off and approve each of the first 5 sends, reply "no thanks" from a test inbox — **where:** engine → Controls · **send me:** what you saw.

## Engine setup still open (before sends are useful)

31. **s1.cron** — **fails today**: the live Worker has no schedule (`schedules: []`, cleared while paused; `wrangler.jsonc` line 53 has `*/5 * * * *`). It comes back on the next deploy — **send me:** "unpause" when you want it.
32. **s1.runtime_health** (auto) — unpause the engine when ready — **where:** Cloudflare dashboard → Queues → ae-jobs → resume delivery, plus the cron (item 31) · **send me:** "unpaused".
33. **s1.deploy_check** — logged out I saw the Access login on `/`, `/api/health` and `/inbox` (2026-12-22); please check the logged-in half — **where:** engine.ejtech.co.uk/api/health on your phone, signed in · **send me:** "health ok".
34. **s1.root_url** — open engine.ejtech.co.uk signed in; it should go straight to the dashboard · **send me:** yes/no.
35. **s1.vault** — the 500 ideas and ranked ideas are in the bundle, but prod has 0 idea cards — **where:** engine → Vault → Import · **send me:** "imported".
36. **s1.digest** — check the daily digest appears on Home after a 06:00 UTC run · **send me:** yes/no.
37. **s1.workers_paid**, **s1.wrangler_login**, **s1.access_app**, **s1b.store**, **s1b.vars** — very likely done (the Worker, Access and Secrets Store vars are live); tick them on the Hub · **send me:** nothing.
38. **s1.d1_migrations**, **s1.v3_migrations** (auto) — applied by the Deploy run in item 7.
39. **s1b.token** — a token with only Secrets Store Edit in `CF_SECRETS_TOKEN` — **where:** Cloudflare → My Profile → API Tokens; GitHub → Settings → Secrets → Actions · **send me:** "done".
40. **s1b.first_key** (auto), **s1b.keys_page** — save one harmless key on Controls → Keys; agree keys go only there · **send me:** "agreed".
41. **s1c.reply_address**, **s1c.email_routing**, **s1c.test_email**, **s6.reply_inbox** — choose `replies@<sending domain>`, route it to the Worker — **where:** Cloudflare → the domain → Email → Email Routing → Routes → Send to a Worker (`agent-engine`) · **send me:** the address and "test arrived in Inbox → Replies".
42. **s1d.claude_github** — only if Claude Code runs from GitHub: label or comment triggers only · **send me:** "not used" or "done".
43. **s2.ch_key** (auto) — save `CH_API_KEY` — **where:** developer.company-information.service.gov.uk → Your applications → API key; engine → Controls → Keys · **send me:** "saved".
44. **s2.ch_docs** — I checked items 1–4, 6, 7 against the live docs (match). Items 5 (filing `action_date` / `description_values`, not in the published spec), 8–10 (bulk file names and columns) need a real response or file — **where:** first `pnpm ingest:companies` run / the downloaded files · **send me:** the `dropped_fields` line from `pnpm gate:phase1`.
45. **s2.rate_limit** — the docs confirm 600 per 5 minutes and 429, but don't document the `X-Ratelimit-*` headers the limiter reads — **where:** response headers of your first live call (`curl -sI -u $CH_API_KEY: https://api.company-information.service.gov.uk/company/00000006`) · **send me:** the `X-Ratelimit` header lines.
46. **s3.prices** — Claude prices match; **out of date or missing**: Gemini 3.8 Flash doubles on 1 Jan 2027 ($1.50 / $7.50), Gemini cache prices and Haiku cache writes missing, £0.79/$ not re-checked — **send me:** today's £/$ rate you want, and "update models.json".
47. **s3.real_adapters** — the local runner has no `LIVE=1` switch; real adapters run only on the Worker via `MODEL_LIVE` (item 21) — **send me:** "skip" (Worker only) or "build the runner switch".
48. **s4.ingestion**, **s4.websites**, **s4.recrawl**, **s4.stream_key** (optional) — `docs/runbooks/phase1-ingestion.md` on your laptop · **send me:** the `pnpm gate:phase1` summary.
49. **s4.user_agent** — **fails today**: the crawler says `+https://ejtech.co.uk/bot`, which redirects to www.ejtech.co.uk/#/bot and shows "Page not found" (rendered 2026-12-22). Publish a short page saying what the bot is, that it respects robots.txt, and how to contact you — **where:** your website editor · **send me:** the URL (I'll change it in code if it differs).
50. **s4.triggers** — answer `docs/review/s4-triggers.md` · **send me:** the Y/N answers.
51. **s5.golden** — hand-verify 150 companies — **where:** engine → Golden set · **send me:** the accuracy number.
52. **s5.prompt_extract**, **s5.prompt_explain**, **s5.prompt_drafts** — answer `docs/review/s5-prompt-*.md`, then read ~20 real outputs each · **send me:** the Y/N answers.
53. **s5.compare_extract**, **s5.compare_draft**, **s5.record_choice** — see `docs/review/s5-model-runs.md` (caps ≈ £9.30 and ≈ £5.70) · **send me:** "build the scripts" or "skip, stay on Opus".
54. **s5.lead_gen_run**, **s5.first_50_drafts** — run `lead_gen_sme_web` on a refresh day; approve 50 leads and read the drafts — **where:** engine → Review · **send me:** cost per draft and anything off.
55. **s6.warmup_watch** — watch DMARC reports during warm-up — **where:** the `rua` mailbox in your DMARC record · **send me:** anything odd.
56. **s6.no_breaches** — Controls shows zero breaches over the first 50 tasks · **send me:** yes/no.

## Blocks the first sale

57. **s6b.event_fields** — **fails today**: Stripe removed `invoice.subscription` in API version 2025-03-31.basil (current: 2026-12-16.endive; changelog read 2026-12-22); `toSubscriptionEvent` still reads it, so every renewal would be ignored. Refunds also look for `subscription_id` in charge metadata, which nothing sets — **send me:** "fix it" (read `parent.subscription_details.subscription`; a code change).
58. **s6b.stripe_keys** (auto) — test-mode `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` — **where:** dashboard.stripe.com (Test mode) → Developers → API keys / Webhooks; engine → Controls → Keys · **send me:** "saved".
59. **s6b.webhook** — add the endpoint `https://<public host>/webhooks/stripe` with `checkout.session.completed`, `invoice.paid`, `customer.subscription.deleted`, `charge.refunded` — **where:** Stripe → Developers → Webhooks → Add endpoint · **send me:** the API version the endpoint shows.
60. **s6b.prices** (auto) — your prices in `products.json` and `offers.json` · **send me:** the prices.
61. **s6b.routes** — the claim paths on the public host without Access · **send me:** "done" after the Access Bypass app is set (`docs/runbooks/deploy.md`).
62. **s6b.build_checkout**, **s6b.test_claim**, **s6b.details_form**, **s6b.cancel**, **s6b.minutes** — one test claim end to end with a test card — **where:** the offer page, then engine → Claims · **send me:** what happened at each step and your minutes.
63. **s6.sales_link** (auto) — one Stripe test payment through opportunity #1's link (`docs/runbooks/sales-link.md`) · **send me:** "paid".
64. **s6.booking_link** (auto) — a calendar link for positive replies · **send me:** the link.
65. **s0.claim_terms** (auto) — a solicitor reads `products.json` → `claim_site.terms` · **send me:** the new `terms_version`.

## Letters (after emails work)

66. **s6.letter_rules** — answer `docs/review/s6-letter-rules.md` · **send me:** the Y/N answers.
67. **s6.demo_host** (auto), **s6.letter_costs**, **s6.sector_copy** — a short demo host without Access for `/demo/*` and `/stop/*`, real print and postage costs, and the sector copy in `sic-sectors.json` · **send me:** the host, the two costs, wording changes.
68. **s6.test_letter**, **s6.letters** (auto), **s6.first_batch** — print one letter, opt it out by its short URL, then allow letters and post the first batch · **send me:** "test letter opted out".
