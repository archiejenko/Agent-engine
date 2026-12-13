---
title: Core build Phase 3 — Telegram approvals (plan)
date: 2026-12-13
status: approved 2026-12-13 with T1-T3; built (gate docs/gates/core-phase3.md); waiting for Archie's review
---

# Core build Phase 3: Telegram approvals — plan

**In one line:** your phone gets the decisions queue, alerts and an 08:00 digest. You can approve
small, safe things with a button. Nothing that goes live, raises a budget or grants L3 can be done
from Telegram.

## 0. Docs read (2026-12-13)

From core.telegram.org (Bot API **10.5**, 22 November 2026; the Bot FAQ; the webhook guide). Each fact
below is quoted from those pages, not from memory.

| Fact | What the docs say | What I'll do |
|---|---|---|
| Webhook auth | `setWebhook.secret_token`: "1-256 characters. Only characters A-Z, a-z, 0-9, _ and - are allowed"; sent in the header `X-Telegram-Bot-Api-Secret-Token` "in every webhook request" | Refuse any request without the exact header (constant-time compare) |
| Retries | "In case of an unsuccessful request (… status code different from 2XY), we will repeat the request and give up after a reasonable number of attempts" | Return 200 once an update is handled or deliberately ignored; 500 only on our own failure, so Telegram retries |
| Duplicates | `update_id` "allows you to ignore repeated updates or to restore the correct update sequence" | Record every `update_id`; a repeat does nothing |
| Storage | Updates are "not … kept longer than 24 hours" | Nothing depends on Telegram keeping anything |
| Ports, TLS | Ports 443, 80, 88, 8443; "TLS1.2 and up" | The Worker on 443 already meets both |
| Source IPs | "149.154.160.0/20 and 91.108.4.0/22"; "Our IP-range might change in the future" | Log a mismatch, don't refuse on it (the secret header is the real check) |
| Update types | `allowed_updates` lists what the bot receives | `["message", "callback_query"]` only |
| Buttons | `callback_data` "1-64 bytes" | The button carries only a short single-use code (`d:` + 22 random characters); the decision and option are looked up in our database |
| Callback answers | "clients will display a progress bar until you call answerCallbackQuery. It is, therefore, necessary to react by calling answerCallbackQuery"; answer text "0-200 characters" | Every button press is answered, even a refused one |
| New in 10.5 | A callback may carry `inline_message_id` instead of `message`, "depending on the parameter callback_query_mode of the method setMySettings" | We never call `setMySettings`. We never rely on `callback_query.message`: the code says which decision it is, and we stored our own message id when we sent it |
| Message size | `text` "1-4096 characters after entities parsing" | Messages are cut at 3,500 characters, with a "more on the dashboard" link |
| Formatting | HTML mode: "All <, > and & symbols … must be replaced" with `&lt; &gt; &amp;` | All text is escaped in one function (tested); only `<b>`, `<i>`, `<a>` and `<code>` are used |
| Ask | `ForceReply` "display[s] a reply interface"; a reply arrives with `reply_to_message` | Ask sends a force-reply prompt; your reply is matched to it by `reply_to_message.message_id` |
| Removing buttons | `editMessageReplyMarkup(chat_id, message_id, …)` | After a decision, its buttons are removed and the message says who decided, how and when |
| Commands | `BotCommand.command` "1-32 characters … lowercase English letters, digits and underscores"; description "1-256 characters" | `/status /pending /spend /pause /resume /help`, registered once with `setMyCommands` |
| Rate limits (FAQ) | "In a single chat, avoid sending more than one message per second … eventually you'll begin receiving 429 errors"; errors carry `retry_after` | At most 1 message a second and 20 a tick. On a 429 we stop for this tick and wait `retry_after` |

## 1. What you'll see

- **Decision cards.** One message per new open decision: what it is, money at stake, the
  recommendation and the safe default, the deadline, and a dashboard link. Buttons (see §2 for which
  decisions get which):
  - the decision's own options;
  - **Ask**;
  - **Open on dashboard**.
- **Alerts:** cap hit, ticket blocked on budget, breaker tripped, key failing, watcher escalation (Phase
  5). Sent immediately and deduplicated.
- **08:00 digest (London time)**, built from the digest that already exists: yesterday's spend by
  agent, open decisions, blocked tickets, sends and replies. The cron runs in UTC every 5 minutes; the
  job converts to Europe/London, so the clock change is handled. It goes once per London date.
- **Commands:**
  - `/status`, `/pending`, `/spend`, `/help`: read only;
  - `/pause`: global kill switch ON. All external actions stop at once;
  - `/resume`: un-pauses the task queue **only**. It can never turn the kill switch off or turn dry run
    off (tested).

## 2. What Telegram may decide (decision D, applied)

In order (the first matching rule wins):

1. **Never from Telegram (dashboard link only).** Any option that:
   - goes live or turns a kill switch off;
   - raises a spend tier, a ticket budget, an idea budget or the pool;
   - promotes autonomy (any L3 / V3 gate).
   That covers `spend_tier`, `autonomy`, `autonomy_promotion` and the ladder gate cards, plus the
   `top_up` option of `ticket_budget`, `pool_topup`, `idea_budget` and `top_up_or_pause`. The list is a
   config file read by code, and a test fails if a new decision type isn't classified.
2. **Options that spend nothing and send nothing** (safe defaults: keep blocked, cancel, reject,
   pause, park): allowed from Telegram at any amount. Saying no is always safe.
3. **Everything else:** allowed when the decision's `money_at_stake_gbp` is **≤ £50**. Above that, the
   card has only a dashboard link.

Every Telegram decision goes through the same `decide()` path with `channel: "telegram"`. It is
recorded as your owner approval, exactly as on the dashboard (rule 18). A defaulted decision is still
never an approval (rule 19).

## 3. Security checks on every incoming update (fail closed)

1. **Secret header.** It must match `TELEGRAM_WEBHOOK_SECRET`, or we answer 401 and do nothing else.
2. **Size and parse.** The body is at most 64 KB and must parse.
3. **Repeated `update_id`.** We answer 200 and do nothing. It's recorded first, so a retry is safe.
4. **Who sent it.** `from.id` must equal `TELEGRAM_USER_ID`, and `chat.id` must equal
   `TELEGRAM_CHAT_ID` in a private chat. Anything else is answered 200 and logged, and nothing else
   happens; the bot never replies to strangers.
5. **Buttons.** The code must exist, be unused, be under 7 days old and match a decision that is
   still open, and the option must still be allowed by §2 at today's amount. The code is used up in the
   same database batch as the decision. A second tap gets "already decided".
6. **No agent sees your words as instructions.** Your Ask text goes to a model as the question. Any
   fetched content in the ticket's history goes in as untrusted data (rule 4).

**If someone gets the bot token,** they can send messages that look like they come from the bot. They
can't approve anything: approval needs your Telegram account, in your chat, plus a single-use code. **If
your Telegram account is taken over,** they could approve up to £50 per decision, never go live, raise a
budget or grant L3. `/pause` from the dashboard or Telegram stops everything.

## 4. Ask

- **Ask** sends a force-reply prompt: "What do you want to know about <ticket>?".
- Your reply is stored as a `question` event on the ticket.
- The ticket's agent answers from the ticket's events and verified facts only. That's one model call,
  metered, under the ticket's, the agent's and the global caps. It costs about 1p.
- The answer arrives as a reply. The original card's buttons stay live.
- If a cap refuses the call, you get "can't answer: budget" instead, at no charge.

## 5. Build

- **Migration core 0050** (with a down file):
  - `telegram_updates`: `update_id` primary key, received_at, kind, outcome;
  - `telegram_codes`: code primary key, decision_id, option, message id, created_at, used_at;
  - `telegram_messages`: kind + ref unique, chat message id, sent_at, status. This prevents
    duplicate sends and lets us edit a card later;
  - `telegram_asks`: prompt message id, ticket_id, asked_at, answered_at.
  All are in the core database (they join `decisions` and `tickets`).
- **`TelegramPort`** in `packages/ports` (real and fake).
  - The real adapter is about 100 lines over `fetch` to `https://api.telegram.org/bot<token>/<method>`
    with JSON bodies, covering `sendMessage`, `editMessageReplyMarkup`, `answerCallbackQuery` and
    `setMyCommands`.
  - Every call has a 10 s timeout and 3 retries with backoff (it respects `retry_after` on a 429).
  - Errors are written to the run, with the token scrubbed (the token is part of the URL, so the
    scrub is tested on the URL too).
- **Token:** read only through `keys.ts` (rule 20). It's added to `keys.json` with
  `pauses: ["telegram"]`, so a failing token pauses only Telegram.
- **Route:** `POST /webhooks/telegram`. `/webhooks/` is already public (`public-host.ts`), as for
  Smartlead and Stripe.
- **`notify` job** on the existing `*/5` cron. It sends new decisions, alerts and the digest, and it's
  idempotent on `telegram_messages`.
- **Setup script `pnpm telegram:setup`, run by you on your laptop** (cloud sessions never hold the
  token). It calls:
  - `setWebhook` with the URL, `secret_token`, `allowed_updates ["message","callback_query"]` and
    `drop_pending_updates`;
  - `setMyCommands`;
  - `getWebhookInfo`, and prints the result.
  `pnpm telegram:whoami` prints your chat and user id after you've messaged the bot once.
- **On/off:** a `telegram` switch on Controls. It's off until you've finished setup.

**Files:**
- `packages/ports/src/telegram.ts`
- `packages/infra/src/telegram/{webhook,notify,policy,format}.ts`
- `packages/config/src/telegram.json` (the §2 rules and limits)
- `apps/api/src/telegram-routes.ts`
- `scripts/telegram-setup.ts`
- migration 0050

## 6. Tests and gate (`pnpm gate:core --phase 3`, all on fakes)

**Webhook refusals.** Each of these is refused, and nothing changes:
- a wrong or missing secret;
- the wrong chat, the wrong user, or a group chat;
- a replayed `update_id`;
- a reused, unknown or expired code;
- a code for a decision that is already closed.

**Policy:**
- Every option of every decision type is classified by §2. An unclassified type fails the test.
- Over £50 is refused, while the "no" options are still allowed.
- `spend_tier`, autonomy, and `top_up` options are refused at any amount.

**End to end:**
- Approving a test campaign ticket's decision from a fake Telegram update marks it `approved` on the
  dashboard API.
- The decision shows `channel = telegram` and has an owner approval.
- The card's buttons are removed.

**Ask:** prompt → reply → `question` event → answer sent. The answer is metered and stamped with the
ticket and agent.

**Digest:** sent exactly once per London date at 08:00 on both sides of the clock change (fixed clocks
in late March and late October). Not sent twice when the cron runs every 5 minutes.

**Commands:**
- `/pause` turns the global kill switch on.
- `/resume` un-pauses the queue, and the kill switch and dry run are unchanged.

**Formatting:**
- HTML escaping works.
- The 4,096-character limit is respected.
- No email addresses or named people appear in any message (fixture with planted ones).

**Rate limits:** 1 message a second; a 429 stops the tick and honours `retry_after`.

**Keys:** the token never appears in any log, error, database row or cost row (planted-token test).

**Live step (yours, after review):** create the bot, set the two secrets, run `telegram:setup`, then
approve one test ticket from your phone and see it on the dashboard.

## 7. Cost

- Telegram's Bot API is free for this volume. Paid broadcasts don't apply.
- Asks are about 1p each, on the cost ledger.
- Everything else uses existing D1 rows and the existing cron.

## 8. Decisions for you (my recommendation first)

- **T1. The §2 rules.**
  - *(Recommended)* As written: "no" options always allowed; ≤ £50 for anything that spends or sends;
    budget raises, tiers, autonomy and go-live are dashboard-only. That includes ticket top-ups, even
    under £50.
  - Or: allow ticket top-ups ≤ £50 from Telegram.
- **T2. Is Telegram an "external action" under the kill switch (rule 9)?**
  - *(Recommended)* No. It's your own alert channel. If `/pause` silenced it, you'd lose the alerts
    exactly when they matter. It gets its own Controls switch, off until setup, and can never message
    anyone but your chat id.
  - Or: Telegram is silent whenever the global kill switch is on.
- **T3. Night hours.**
  - *(Recommended)* Decision cards and the digest arrive silently (`disable_notification`) from 22:00
    to 07:00 London time; urgent alerts (cap hit, breaker, key failing) always make a sound.
  - Or: everything makes a sound.
