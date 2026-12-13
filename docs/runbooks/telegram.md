# Telegram approvals: setting up the bot

Core build Phase 3. Your phone gets the decisions queue, alerts and an 08:00 digest. Buttons can say no
to anything, approve spends up to £50, and approve later send batches of a campaign that is already
sending (up to £50 and 100 contacts). In total, approvals from Telegram can't pass £100 in any rolling 24
hours (assumed figure, set in `telegram.json`). After that, Telegram can still say no; approvals go to the
dashboard. Going live, first launches, budget raises (even small top-ups),
spend tiers and autonomy stay on the dashboard. The full rules are in
`brain/build-reports/core-phase3-telegram-plan.md` and `packages/config/src/telegram.json`.

**Time needed:** about 15 minutes. **Cost:** £0 (Telegram's Bot API is free; an Ask costs about 1p).

## Before you start: what you can do now, and what waits for the deploy

Decision A stands: nothing reaches `main` until Gate A is done. You do **not** need to merge anything to
start.

| Steps | When | Why |
|---|---|---|
| 1–4 (create the bot, save the token, make the secret, find your ids) | **Now** | Only Telegram and your laptop. Nothing touches Cloudflare or `main`. |
| 5 (give the four values to Cloudflare) | **With the post-Gate-A deploy** (recommended) | `wrangler secret put` redeploys the live Worker at once (same code, plus the secret). The live code ignores these names, so it's harmless, but it is still a change to production. Do it the same day as the deploy. |
| 6–8 (point Telegram at the engine, switch on, test) | **After the post-Gate-A deploy, once the public host is live** | The webhook route and migrations 0050/0051 only exist after the deploy, and Telegram needs the public host (below). |

Steps 2 and 4 use scripts that are only on the build branch for now. To run them **without merging**,
check the branch out on your laptop, then switch back:

```bash
git fetch origin claude/agent-engine-core-bx9mjs
git switch claude/agent-engine-core-bx9mjs
pnpm install
# ... steps 2 and 4 ...
git switch main
```

`.dev.vars` is git-ignored, so the token and secret stay put when you switch back.

**The public host** (needed from step 6). This is the `PUBLIC_BASE_URL` host (the offer-page
hostname). Telegram can't log in to Cloudflare Access, so `https://<public host>/webhooks/telegram`
must be on the Access **Bypass** app. Since follow-up 2 (2026-12-13) that Bypass lists **paths only** (the
offer pages and three webhooks). Never bypass the whole host: the deploy refuses it. Setup steps:
`docs/runbooks/deploy.md` → "Public routes and the public host". `engine.ejtech.co.uk` won't work: Access is
in front of it.

You need your laptop, in the repo folder.

## Step 1: create the bot (in Telegram)

1. Open Telegram and search for **@BotFather**. Check it has the blue tick.
2. Send `/newbot`.
3. Choose a display name, for example `EJTECH Engine`.
4. Choose a username. It must end in `bot`, for example `ejtech_engine_bot`.
5. BotFather replies with a **token**: a long line like `123456789:AA…`. This is a password for the bot.
   **Don't paste it into a chat, a ticket or a commit.**
6. Recommended: send `/setjoingroups`, pick your bot, choose **Disable**. Then nobody can add the bot to a
   group. The engine ignores groups anyway.

## Step 2: save the token and make a webhook secret (laptop)

1. Open `.dev.vars` in the repo root. This file is git-ignored. Add one line:
   ```
   TELEGRAM_BOT_TOKEN=<the token from BotFather>
   ```
2. Run:
   ```bash
   pnpm telegram:secret
   ```
   It prints a new random secret. Add it to `.dev.vars` as a second line:
   ```
   TELEGRAM_WEBHOOK_SECRET=<the printed secret>
   ```

## Step 3: say hello to your bot (in Telegram)

Open your bot (search for its username, or open `t.me/<username>`) and press **Start**. Nothing will
come back yet. That's expected.

## Step 4: find your chat id and user id (laptop)

```bash
pnpm telegram:whoami
```

It prints the bot's name, then a line like:

```
chat id 123456789 (private) · user id 123456789  ← use these two
```

In a private chat the two numbers are usually the same. Use the line marked `← use these two`. If it
says "No messages yet", do step 3 again and wait a few seconds.

## Step 5: give the four values to Cloudflare (laptop, with the post-Gate-A deploy)

From the repo root:

```bash
cd apps/api
npx wrangler secret put TELEGRAM_BOT_TOKEN        # paste the BotFather token
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET   # paste the secret from step 2
npx wrangler secret put TELEGRAM_CHAT_ID          # paste the chat id from step 4
npx wrangler secret put TELEGRAM_USER_ID          # paste the user id from step 4
cd ../..
```

- The bot token and webhook secret can also be saved on **Controls → Keys** instead of the first two
  commands. Either works: the key ring reads a Secrets Store value or a Worker secret of the same name.
- The chat and user ids are Worker secrets, so they stay out of git.
- The Worker picks up new values within a minute.

## Step 6: point Telegram at the engine (laptop, after the deploy)

Use your public host (the `PUBLIC_BASE_URL` value):

```bash
pnpm telegram:setup --url https://<public host>
```

It does three things:
- tells Telegram to send updates to `https://<public host>/webhooks/telegram`, with your secret;
- registers the commands (`/status /pending /spend /pause /resume /test /help`);
- prints what Telegram now has.

You should see `✓ Webhook: https://<public host>/webhooks/telegram` and `Updates waiting: 0`. If it shows
a "Last error from Telegram", it's usually because step 5 hasn't reached the Worker yet. Wait a minute and
run the command again.

## Step 7: turn it on (dashboard)

Go to **Controls**. Next to "Task queue", find **Telegram: off** and click **Turn on**. Telegram is off
until you do this, and you can turn it off there at any time. It is a separate switch from the kill
switch (decision T2): `/pause` stops sending, but it doesn't silence Telegram.

## Step 8: check it works (phone)

1. Send `/status`. You should get the sending state, the queue state and today's spend.
2. Send `/test`. Within 5 minutes a **£0 test card** arrives with buttons. Tap **Approve**:
   - the phone shows "Done: Approve";
   - the card's buttons change to "Decided by archie (telegram) …";
   - on the dashboard, the card leaves **Needs you** and shows as decided.

   Approving it starts nothing.
3. Optional: tap **Ask** on any card, reply with a question, and an answer arrives (about 1p, on the cost
   ledger).

## What to expect

- **Cards** arrive for every open decision, at most 20 every 5 minutes. When you first switch on, cards
  for decisions already waiting arrive over the first few ticks. A card you can't fully decide from
  Telegram still shows, with "Dashboard only: …" and a link.
- **Quiet hours:** from 22:00 to 07:00 London, cards and the digest arrive silently. Urgent alerts (cap
  hit, kill switch, key failing, breaches) always make a sound.
- **No timeouts at night:** a decision whose deadline falls between 22:00 and 07:00 London now waits until
  09:00 London.
- **Digest:** once a day at 08:00 London. It covers yesterday's spend by agent, what happened, and what's
  waiting.
- **`/pause`** turns the global kill switch on (all sending stops). Only the dashboard turns it back on.
- **`/resume`** only un-pauses the task queue. It never turns sending on.

## If something goes wrong

- **The bot doesn't answer.** Check that Controls shows **Telegram: on**. Then run
  `pnpm telegram:setup --url …` again and read "Last error from Telegram":
  - "401" means the secret in Cloudflare doesn't match `.dev.vars`;
  - "403" means Access is blocking the host (it needs the Bypass app).
- **You think the token leaked.** In @BotFather send `/revoke` and pick your bot. Then redo steps 2, 5
  and 6 with the new token. The old token stops working at once.
- **You lost your phone.** Turn Telegram off in Controls. Anyone holding your phone can, at most, approve
  up to £50 per decision and £100 in total over 24 hours. They can never go live, raise a budget or
  change autonomy.
- **You want to stop Telegram completely.** Turn it off in Controls (nothing is sent and buttons do
  nothing). To cut the bot off for good, send `/revoke` (or `/deletebot`) to @BotFather.
