# Go live: from "Gate A complete" to the first campaign launch card

Written 2026-12-13, after Core build Phase 5 was approved. Do the steps **in order**. Each has a time, a
cost and a **✓ You know it worked when** line. If that check fails, stop and send what you see to a Claude
session. Don't skip ahead.

**Where this ends.** The finish line is the first **campaign launch card** on your dashboard. Reaching it
sends **no email**: the campaign is created in Smartlead **paused**, and only your dashboard launch starts
it. Pressing **Launch** is outside this runbook (outbound Phase 9, real sends).

**Words used here.**
- **Default branch** means `main` (it was `claude/nifty-curie-91l1nq` until 2026-12-15). Deploys come
  from `main`.
- **Public host** means the `PUBLIC_BASE_URL` host (the offer-page hostname). It sits outside Access for
  named paths only (`docs/runbooks/deploy.md` → "Public routes and the public host").
- **"Global switch ON"** means "Sending: OFF, dry run". It's the same wording as
  `docs/runbooks/outbound-go-live.md`.

## At a glance

| # | Step | Your time | Waiting | Cost |
|---|---|---|---|---|
| 0 | Check the starting point | 10 min | — | £0 |
| 1 | Note database restore points | 5 min | — | £0 |
| 2 | Put your real company details in the config | 10 min | — | £0 |
| 3 | Run the real-model evals | 10 min | ≈ 30–60 min (estimate) | ≈ £4 |
| 4 | Merge this branch | 10 min | CI ≈ 10 min | £0 |
| 5 | Telegram step 5: give Cloudflare the four values | 5 min | — | £0 |
| 6 | Deploy | 2 min | 5–10 min | £0 |
| 7 | Check the migrations and health | 5 min | — | £0 |
| 8 | Telegram steps 6–8 | 10 min | up to 5 min | £0 (≈ 1p if you try Ask) |
| 9 | Smartlead: key, webhook, inboxes, warm-up | 30 min | — | £0 (your Smartlead plan) |
| 10 | Gemini and NeverBounce keys; switches | 10 min | — | £0 |
| 11 | Run the first research URL | 5 min | 5–15 min | up to £1.25 |
| 12 | Approve one ICP | 5 min | — | £0 |
| 13 | Build and verify its list | 10 min | 15–60 min | ≈ £1.40 for 25 businesses (assumed) |
| 14 | Approve the plan card; drafts appear | 15 min | 15–60 min | included in step 13's figure |
| 15 | Go live and approve ONE draft → launch card | 10 min | up to 10 min | ≈ £0.001 |

**Total.** About 2½ hours of your time over one day, plus waiting. About **£7** in all, almost all of it
the evals (£4) and the research (up to £1.25). Waiting times are estimates: the engine runs every 5
minutes, and model and provider calls add to that. The list and draft costs come from `plan.json`'s
assumed cost per lead (£0.0543), so they're labelled assumed.

---

## 0. Check the starting point (10 minutes, £0)

"Gate A complete" should mean all of these are true. Check each one.

1. **Gate A was reported and you approved it.** PR #6 is merged into the default branch and deployed, and
   mapping has run.
2. **Production is on the post-#6 migrations.** Open `https://engine.ejtech.co.uk/api/health`, logged in.
   It should say core **47**, facts **10**, telemetry **6**.
3. **Telegram steps 1–4 are done** (`docs/runbooks/telegram.md`): the bot exists, and its token, webhook
   secret, chat id and user id are in `.dev.vars` on your laptop.
4. **Every sending inbox has been warming in Smartlead for 4–6 weeks** (`docs/live-cutover.md` Stage 6,
   items 1–5). If it's been less, stop here: launching early hurts the domains.
5. **Google Postmaster Tools** is set up and verified on every sending domain (`docs/live-cutover.md`
   Stage 6, item 7).

✓ **You know it worked when** all five are true. If health shows a number other than 47 / 10 / 6, stop.

## 1. Note database restore points (5 minutes, £0)

Same as `outbound-go-live.md` A2: on the laptop, run these three read-only commands and copy the three
bookmarks and the time into a note outside the repo.

```bash
pnpm --filter @ae/api exec wrangler d1 time-travel info agent-engine
pnpm --filter @ae/api exec wrangler d1 time-travel info agent-engine-facts
pnpm --filter @ae/api exec wrangler d1 time-travel info agent-engine-telemetry
```

✓ **You know it worked when** you have three bookmarks written down. Rolling back is in A2 of that
runbook; only do it if you and a Claude session decide to.

## 2. Put your real company details in the config (10 minutes, £0)

Real sends refuse to run while these still hold placeholders. Every email footer prints them.

1. On the laptop, get the build branch:

   ```bash
   git fetch origin claude/agent-engine-core-bx9mjs && git switch claude/agent-engine-core-bx9mjs && git pull && pnpm install
   ```
2. Open `packages/config/src/infra.json`.
   1. In `sender.legal`, set:
      - `company_number`: EJTECH's real number, replacing `00000000`;
      - `registered_office`: the exact registered office, replacing the placeholder.

      Check `registered_name` is exactly as at Companies House.
   2. In `sender`, check the from address and the postal address are right.
3. Don't commit yet; step 3 commits everything together.

✓ **You know it worked when** `grep -n "00000000\|placeholder" packages/config/src/infra.json` prints
nothing from the `sender` block.

## 3. Run the real-model evals (10 minutes of yours, ≈ 30–60 minutes running, ≈ £4)

The Worker refuses **every** live send until each eval set has passed on the real model at its current
version (`docs/live-cutover.md` Stage 6, item 9). There's no real-model result in the repo yet.

1. Put `ANTHROPIC_API_KEY=<key>` in `.dev.vars` if it isn't there already. `.dev.vars` is git-ignored.
2. See the estimate first. This runs nothing:

   ```bash
   pnpm eval:nodes --real
   ```

   Expected: about 295 calls, about £4.
3. Run it:

   ```bash
   caffeinate -dimsu pnpm eval:nodes --real --yes
   ```
4. Commit the files it wrote, together with step 2's change, and push to the build branch:

   ```bash
   git add evals/real-model.json docs/gates/v4-real-evals.md packages/config/src/infra.json
   git commit -m "Real-model eval pass; real company details for the footer"
   git push
   ```

✓ **You know it worked when** `docs/gates/v4-real-evals.md` shows every set as passed. If a set fails,
stop: a failed set means a node isn't good enough on the real model, and sending would be blocked anyway.
Send the report to a Claude session.

## 4. Merge this branch (10 minutes, plus CI ≈ 10 minutes, £0)

This branch holds core build Phases 1–5 (tickets, Telegram, analytics, watcher and fixer, paused
campaigns) and adds core migrations **0048 to 0053**.

1. GitHub → **Pull requests** → **New pull request**.
2. Base: **`main`**. Compare: **`claude/agent-engine-core-bx9mjs`**.
3. Title: "Core build Phases 1–5". **Create pull request**.
4. Wait for the checks to go green (they run `pnpm check`: typecheck, lint, about 1,800 tests).
5. **Merge pull request** → **Confirm merge**.

✓ **You know it worked when** the PR shows "Merged" and the default branch's latest commit is the merge.
If a check is red, don't merge; send the failing check's log to a Claude session.

## 5. Telegram step 5: give Cloudflare the four values (5 minutes, £0)

Do this the same day as the deploy. Follow `docs/runbooks/telegram.md` → **Step 5**: four `wrangler
secret put` commands, for `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_CHAT_ID` and
`TELEGRAM_USER_ID`.

✓ **You know it worked when** each prints `✨ Success! Uploaded secret …`, and

```bash
pnpm --filter @ae/api exec wrangler secret list
```

lists all four names. The values are never shown.

## 6. Deploy (2 minutes, plus 5–10 minutes running, £0)

1. GitHub → **Actions** → **Deploy** → **Run workflow**.
2. Branch: **`main`**.
3. Press **Run workflow**.

Before touching production, the deploy rehearses the new migrations on a copy of the production
databases. If the rehearsal fails, nothing is deployed.

✓ **You know it worked when** the run has a green tick and the **Deploy to Cloudflare** step's log shows:
- `ok Secrets Store: …`;
- the rehearsal: **core migrations 47 → 53**, facts 10, telemetry 6, "foreign-key check: 0 violations",
  and that the deploy may go ahead;
- `wrangler d1 migrations apply` listing **core 0048 to 0053** (6 files) and no facts or telemetry files;
- **Check the site is still behind Access** green.

If the Access check is red, follow `docs/runbooks/deploy.md` at once.

## 7. Check the migrations and health (5 minutes, £0)

1. Open `https://engine.ejtech.co.uk/api/health` in a private window and log in.

   Expected:

   ```json
   "storage": { "ok": true, "migrations": 53, "databases": { "core": 53, "facts": 10, "telemetry": 6 } }
   ```
2. **Controls → Runtime health.** Expected: a recent beat from the loop and from **watcher**, nothing
   stuck, no dead letters.
3. **Controls.** Expected: the switches are as you left them after Gate A, and **Telegram: off**.
4. **Tickets** page. It opens; it may be empty.

✓ **You know it worked when** health says 53 / 10 / 6 and Runtime health shows a watcher beat within
the last 15 minutes. If health shows 47, the migrations didn't apply: stop, and don't use the bookmarks
without a Claude session.

## 8. Telegram steps 6–8 (10 minutes, plus up to 5 minutes waiting, £0)

Follow `docs/runbooks/telegram.md`:
- **Step 6:** `pnpm telegram:setup --url https://<public host>`.
- **Step 7:** Controls → **Telegram: off** → **Turn on**.
- **Step 8:** `/status`, then `/test`, then approve the £0 test card.

✓ **You know it worked when**:
- step 6 prints `✓ Webhook: https://<public host>/webhooks/telegram` and `Updates waiting: 0`;
- `/status` answers;
- the test card's buttons change to "Decided by archie (telegram) …", and the card shows as decided on
  the dashboard.

## 9. Smartlead: key, webhook, inboxes, warm-up (30 minutes, £0 beyond your Smartlead plan)

1. **Keys.** Controls → **Keys** → save `SMARTLEAD_API_KEY`, then `SMARTLEAD_WEBHOOK_SECRET`.
   Expected for each: "saved, not used yet".
2. **Webhook.** In Smartlead, point its webhook at `https://<public host>/webhooks/smartlead`, signed with
   the same secret. That's how replies, bounces and opt-outs come back. `/webhooks/smartlead` is on the
   Access Bypass list (`deploy.md`, the public routes table).
3. **For every sending inbox, in Smartlead:**
   - warm-up is **on** and has run **4 weeks or more**;
   - Smartlead's warm-up health or reputation shows no problems;
   - **open and click tracking are off** (the engine refuses a campaign with either on, and the launch card
     checks it again);
   - the unsubscribe text is the settled wording ("…just reply 'stop' or 'no thanks' and I won't contact
     you again.").
4. **In the engine:** Controls → **Inboxes**. Each inbox must be listed (address, market, warm-up start)
   and **linked** to its Smartlead account ("Show Smartlead accounts" → pick the one with the same
   address). An unlinked inbox sends nothing.
5. **DNS.** SPF, DKIM and DMARC (`p=none` to start) are set on every sending domain, and Postmaster Tools
   is verified (step 0).

✓ **You know it worked when**:
- Controls → Inboxes shows every inbox linked, with a daily limit: the lower of ours (`guardrails.json`:
  10 a day to start) and Smartlead's;
- Smartlead's inbox page shows warm-up running with no warnings.

**How much will go out at first.** At most 10 emails a day per inbox to start, rising only while bounces
and complaints stay low. Changing that is your call; tell a Claude session if you want different numbers.

## 10. Gemini and NeverBounce keys; switches (10 minutes, £0)

1. Controls → **Keys** → save `GEMINI_API_KEY` and `NEVERBOUNCE_API_KEY`, if they aren't there since
   `outbound-go-live.md` → "Later". Expected: "saved, not used yet".
2. Controls → playbook table. Turn **on** (press **Turn on**, pill "On"):
   - `icp_research`;
   - `list_build`;
   - `lead_enrich`.

   Leave **`sme_outreach` stopped** until step 15.
3. Leave the **global switch ON** ("Sending: OFF, dry run") until step 15.

✓ **You know it worked when** those three pills say "On", `sme_outreach` says "Stopped", and the top
banner says "Sending: OFF, dry run".

> **Check before step 11:** if research or list building still refuses with the global switch ON, the
> switches table in `outbound-go-live.md` D4 is the order that worked at Gate A. Don't change anything
> else; send what the Research page says to a Claude session.

## 11. Run the first research URL (5 minutes, plus 5–15 minutes, up to £1.25)

1. Dashboard → **Map** → **Research** (`#/map/research`).
2. Paste the https address of your offer page (the website-build page) → **Research it**.
3. **Needs you** now shows a research card. Choose **research**. That one answer opens the research
   ticket and approves it, with a cap of **£1.25** (5 calls × £0.25, assumed).
4. Wait for the next one to three scheduled passes.

✓ **You know it worked when**:
- the Research page shows your URL, the quotes it kept from the page, and up to 10 ICPs;
- **Needs you** (and **Tickets**) shows one **idea** card per ICP, with its market size, cost to serve
  (£40, assumed) and cost to acquire (estimated);
- **More → Analytics** shows the Gemini spend against the research ticket, under £1.25.

If nothing appears after 15 minutes, check Controls → Runtime health for an error and **Tickets** for a
failed research ticket.

## 12. Approve one ICP (5 minutes, £0)

1. Read the ICP idea cards. Pick **one** for the first campaign. The best start is a UK one that fits the
   website-build offer.
2. On its card (titled "Idea: …"), choose **approve**. Leave the others, or reject them. A card left
   unanswered for 72 hours defaults to **send back**, which builds nothing and spends nothing.

✓ **You know it worked when** that idea ticket moves on from "awaiting approval", and the others are
unchanged.

## 13. Build and verify its list (10 minutes, plus 15–60 minutes, ≈ £1.40 for 25, assumed)

1. **Build.** On the next pass, `list_build` builds a list of up to **25 businesses** for the approved ICP
   (about £0.006 of Gemini). Only the ICP you approved gets a list.
2. **Check it by hand.** On the Research page, open the ICP's list. Spot-check 5 businesses:
   - they are real;
   - they match the ICP;
   - they're UK companies (with a Companies House match where shown);
   - they have their own website.
3. **Verify.** Verification runs in the enrichment queue once the businesses are allocated to a campaign
   (step 14). Each business gets a contact lookup (£0.005, assumed) and a NeverBounce check (£0.0063).
   Only addresses NeverBounce calls **valid** go on. Free-mail addresses, sole traders and unknown
   recipient types are blocked by the UK rules.

✓ **You know it worked when** the ICP shows a list of up to 25, and the idea ticket is **done**. The
verification numbers show after step 14: **More → Analytics** gives listed, verified, and cost per
verified lead for this ICP.

## 14. Approve the plan card; drafts appear (15 minutes, plus 15–60 minutes)

1. **Needs you** shows the **plan card** (it runs every 5 minutes). It lists an **ICP campaign** for your
   ICP: its businesses, expected margin and spend cap.
   - If an older plan card is still open from Gate A, answer it first. A new plan is only drawn up once
     the open one is closed.
2. Choose **approve**. Expected: a **campaign** ticket opens under the ICP's idea ticket, and its
   businesses are allocated.
3. The enrichment queue verifies contacts (step 13.3). Then the writer drafts one email per verified
   business (£0.03 each, assumed). The checker confirms every claim against a verified fact.
4. Each draft waits on **Needs you** as an **Email draft** card: the exact email with its footer, the
   recipient and the compliance result. **Don't approve any yet.**

✓ **You know it worked when**:
- the campaign ticket exists;
- More → Analytics shows verified leads and spend for the ICP;
- at least one Email draft card is waiting;
- the drafts' footer shows your real company number and registered office (step 2).

## 15. Go live and approve ONE draft → the launch card (10 minutes, plus up to 10 minutes, ≈ £0.001)

**This is the first step that talks to Smartlead.** It creates a campaign there, **paused**. Nothing is
sent.

> **Hard prerequisite (Archie, 2026-12-16): PR #8 (department policy) is deployed and a dry run shows
> policy verdicts in the run log.** Check it with `docs/runbooks/dept-step2-deploy.md` (checks 1–5). The
> dashboard enforces it: until a dry run has recorded a verdict, **Go live (allow sending)** refuses with
> "PR #8 (department policy) must be deployed…" and the banner stays "Sending: OFF, dry run". Don't work
> around that message; finish the step 2 checklist first.

1. Controls → playbook table → **`sme_outreach`** → **Turn on**.
2. Controls → top banner → **Go live (allow sending)**. Expected: "Sending: LIVE".
3. Read one Email draft card carefully, then **approve** it.
4. Within one or two passes, the send step:
   - picks an inbox;
   - creates that inbox's Smartlead campaign **paused**;
   - sets the sequence, plain text, stop-on-reply, opt-out line and tracking off;
   - reads it back from Smartlead.

   Instead of sending, it stops with "paused until you launch it on the dashboard" and opens the launch
   card.

✓ **You know it worked when**:
- **Needs you** shows a **campaign launch** card. Its summary lists each check as "OK · …":
  - not sending yet;
  - sequence copy (with the actual subject and body);
  - plain text, stop on reply, opt-out line;
  - tracking off;
  - the sending inbox;
  - the daily send limit;
- the card offers **Launch** and **Stay paused**. Launch is only offered when every check passes; on
  Telegram the card can't be launched, by design;
- in Smartlead the campaign shows as **Draft** or **Paused**, with **0 sent**;
- the approved email shows as **blocked** (not sent), with the reason above.

**STOP HERE.** Don't press Launch as part of this runbook. Pressing it starts real sends, which is
outbound Phase 9 and needs its own go-ahead. Until then:
- the card stays open;
- if it reaches its deadline it defaults to **Stay paused**, which starts nothing;
- the watcher checks every 15 minutes that Smartlead still shows the campaign as not sending. If it ever
  does, it pauses it there and sends you an urgent incident on Telegram.

**After you press Launch (later, outbound Phase 9): the held email needs approving again.** It does
**not** send by itself. Launch starts the campaign and sends nothing on its own; at the same moment, the
email that was held for the launch goes back to **Needs you** as a fresh **Email draft** card showing the
same text. Approve it and it sends (once); reject it, or let it reach its deadline, and nothing is sent.
Why: you approved that email before the campaign existed, possibly days earlier, and pressing Launch
approves the campaign, not any one email. (Tested: `smartlead.test.ts`, "the held first email after
Launch".)

**Pausing and resuming.** Any pause (yours, a breaker, the watcher or the fixer) pauses the campaign in
Smartlead too and reads its status back; if Smartlead doesn't confirm it, you get an urgent incident that
says what Smartlead reports. A paused campaign sends nothing, first emails or follow-ups. To resume,
launch it again from its card on the dashboard.

---

## If something goes wrong

| What you see | What it means | What to do |
|---|---|---|
| Deploy red at the rehearsal | A migration wouldn't apply to a copy of production | Nothing changed. Send the log to a Claude session |
| Health shows 47 after a green deploy | Migrations didn't apply | Stop; Claude session; the bookmarks are the last resort |
| Telegram `Last error from Telegram` in step 8 | The secrets from step 5 hadn't reached the Worker | Wait a minute, run step 6 again |
| Research card never appears | The URL wasn't https, or the research cap is used up for that URL (5 calls per 30 days) | Read the Research page's message |
| Draft blocked with "no live send until every node's eval set has passed on the real model…" | Step 3 wasn't committed, or a prompt changed after it (the message names the missing sets) | Re-run step 3, commit, deploy |
| Draft blocked with "has no Smartlead account" | The inbox isn't linked (step 9.4) | Link it; approve again |
| Draft blocked with "every inbox is at its daily limit" | Warm-up limit reached today | Wait until tomorrow |
| Launch card shows a ✗ line and no Launch option | A Smartlead setting is wrong (usually tracking) | Fix it in Smartlead; the next sweep re-checks and opens a fresh card |
| Urgent Telegram "URGENT, fixer acted: …" | The watcher paused the whole queue or a domain's inboxes | Read the incident ticket; resume from the dashboard only when you're happy |

## Related

- `docs/runbooks/telegram.md`: Telegram steps 1–8.
- `docs/runbooks/deploy.md`: deploy, rollback, public routes.
- `docs/runbooks/outbound-go-live.md`: the Gate A path (sections A–D) this runbook follows on from.
- `docs/live-cutover.md` Stage 6: domains, inboxes, warm-up, evals, opportunity settings.
