# A bot identity for Claude's pull requests (so branch protection can't be bypassed)

**Status:** draft, 2026-12-01. Nothing here has been done yet; every step is Archie's, in GitHub and
claude.ai.

## Why

Today Claude's cloud sessions act on GitHub **as Archie** (`archiejenko`, an admin). So:
- every pull request is authored by Archie, and GitHub doesn't let an author approve their own PR;
- with "Do not allow bypassing" switched off, any admin can merge around the rules, and that includes
  anything acting as Archie, this session among them.

If Claude works as a **separate account with Write access only**:
- its PRs need Archie's approval;
- code-owner review bites on the safety layer (`.github/CODEOWNERS`);
- bypassing can be switched off for everyone.

Claude then can't merge, can't change settings, and can't touch branch protection.

## What the repo looks like today (checked 2026-12-01)

- **Default branch:** `claude/nifty-curie-91l1nq`.
- **`.github/CODEOWNERS` exists.** `@archiejenko` owns the safety layer (guardrails, tool registry,
  budgets, keys, controls, autonomy, promotion, compiler, query layer, evals, the architecture test and
  `.github/`). Other paths have no code owner, so they need one approval from anyone with Write access.
  Once Claude is a separate account, that's Archie.
- **Deploy** (`.github/workflows/deploy.yml`) is `workflow_dispatch` only, with **no branch filter in
  the workflow**. It runs from whichever branch is chosen in "Run workflow"; every run so far used the
  default branch.
  - Its secrets live on the `production` environment.
  - **Anyone with Write access can start a workflow on any branch.** So before a bot gets Write access,
    restrict the `production` environment to the default branch (step 4), or the bot could deploy an
    unmerged branch.

## Option A (recommended): a machine account

GitHub allows one free machine account per person, used for automation.

1. **Create the account.**
   - Sign out, sign up at github.com with a new address you control (e.g.
     `agent-engine-bot@ejtech.co.uk`).
   - Pick a name such as `ejtech-agent`.
   - Turn on two-factor authentication.
2. **Give it Write access, nothing more.** Repository → Settings → Collaborators → Add people →
   `ejtech-agent` → role **Write**. Not Maintain, not Admin. Accept the invite while signed in as the
   bot.
3. **Point Claude at the bot.**
   - Sign in to claude.ai as yourself.
   - Open https://claude.ai/connect-github while signed in to GitHub **as `ejtech-agent`**, and connect
     that account. Confirm the Claude GitHub App is still installed on the repository.
   - *To check before you do it:* how claude.ai treats a second GitHub account (whether it replaces
     your personal link for every session). I can't see that from here; the settings page will say.
4. **Lock deploys to the default branch.** Repository → Settings → Environments → `production`:
   - **Deployment branches and tags:** "Selected branches and tags" → add `claude/nifty-curie-91l1nq`.
   - **Required reviewers:** add `archiejenko`, so every deploy waits for your click.
5. **Turn branch protection on** for `claude/nifty-curie-91l1nq` (Settings → Branches → Add branch
   protection rule), and tick:
   - Require a pull request before merging, with Require approvals: **1**.
   - Dismiss stale pull request approvals when new commits are pushed.
   - Require review from Code Owners.
   - Require status checks to pass, with "Require branches to be up to date", and choose the check
     **`check`** (GitHub Actions).
   - Require conversation resolution before merging.
   - **Do not allow bypassing the above settings** (now safe: the bot isn't an admin, and you approve
     its PRs).
   - Leave "Allow force pushes" and "Allow deletions" **off**.
6. **Check it works.**
   - Ask Claude for a tiny PR. It should show `ejtech-agent` as author, wait for `check` and your
     review, and refuse to merge until you approve.
   - A direct push to the default branch should be rejected.

## Option B: Claude through GitHub Actions

The Claude GitHub Action runs inside your repo's Actions, and its PRs are authored by the app's bot
account (`claude[bot]`), not you.

**Upside:** no extra account.

**Downside:** work starts from GitHub (an issue or comment) instead of this app, and it needs an
Anthropic API key as an Actions secret. It's a different way of working, so I'd only choose it if
Option A's claude.ai link doesn't suit.

## After either option

- **I can't change protection settings from a cloud session.** The proxy refuses admin API paths; that
  was tested on 2026-11-30.
- **The Phase 4 reminder still stands.** Code-owner review is required before the first real send.
  With this done, it's already true.
