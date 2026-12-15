# Branch setup: `main`, locked deploys, a bot account, branch protection

**Status:** draft, 2026-12-01. Every step is Archie's, in GitHub (and claude.ai for step 3). Do them in
this order: each step closes a gap the next one would otherwise open.

## Why

Today Claude's cloud sessions act on GitHub **as Archie** (`archiejenko`, an admin). So:
- every pull request is authored by Archie, and GitHub doesn't let an author approve their own PR;
- with bypass allowed, any admin can merge around the rules, and that includes anything acting as
  Archie, this session among them.

If Claude works as a **separate account with Write access only**:
- its PRs need Archie's approval;
- code-owner review bites on the safety layer;
- bypassing can be switched off for everyone.

Claude then can't merge, can't change settings, and can't touch branch protection.

## What the repo looks like (checked 2026-12-01)

- **`.github/CODEOWNERS` exists.** `@archiejenko` owns the safety layer (guardrails, tool registry,
  budgets, keys, controls, autonomy, promotion, compiler, query layer, evals, the architecture test,
  `.github/`). Other paths have no code owner, so they need one approval from anyone with Write access.
  Once Claude is a separate account, that's Archie.
- **Deploy** (`.github/workflows/deploy.yml`) is `workflow_dispatch` only, with **no branch filter in
  the workflow**. It runs from whichever branch is chosen in "Run workflow".
  - **Anyone with Write access can start a workflow on any branch.** That's why production is locked
    to `main` (step 2) *before* the bot gets Write access (step 3).
  - The CI and Deploy workflows name no branch, so the rename needs no workflow change.
  - CODEOWNERS names paths, not branches, so it needs no change either.

## 1. Rename the default branch to `main` (done or pending: see `docs/decisions.md` 2026-12-15)

- Repository → Settings → General → **Default branch** → the pencil icon → rename
  `claude/nifty-curie-91l1nq` to `main` → Rename.
- GitHub moves open pull requests and redirects old links.
- Existing clones see the new name on their next `git fetch`. To follow it on a laptop:
  - `git branch -m claude/nifty-curie-91l1nq main`
  - `git fetch origin`
  - `git branch -u origin/main main`
  - `git remote set-head origin -a`

## 2. Lock production to `main`, with you as the reviewer

Repository → Settings → Environments → `production`:
- **Deployment branches and tags:** "Selected branches and tags" → add `main`. A Deploy run started on
  any other branch is refused before it gets the Cloudflare secrets.
- **Required reviewers:** add `archiejenko`. Every deploy waits for your click.

## 3. A machine account with Write access only

1. **Create the account.**
   - Sign out, sign up at github.com with a new address you control (e.g.
     `agent-engine-bot@ejtech.co.uk`).
   - Pick a name such as `ejtech-agent`.
   - Turn on two-factor authentication.

   GitHub allows one free machine account per person for automation.
2. **Give it Write access, nothing more.** Repository → Settings → Collaborators → Add people →
   `ejtech-agent` → role **Write**. Not Maintain, not Admin. Accept the invite while signed in as the
   bot.
3. **Point Claude at the bot.**
   - Sign in to claude.ai as yourself.
   - Open https://claude.ai/connect-github while signed in to GitHub **as `ejtech-agent`**, and connect
     that account. Confirm the Claude GitHub App is still installed on the repository.
   - *To check before you do it:* how claude.ai treats a second GitHub account (whether it replaces
     your personal link for every session). I can't see that from here; the settings page will say.

## 4. Branch protection on `main`, bypass off

Settings → Branches → Add branch protection rule → branch name pattern `main`, and tick:
- **Require a pull request before merging**, with Require approvals: **1**.
- **Dismiss stale pull request approvals when new commits are pushed.**
- **Require review from Code Owners.**
- **Require status checks to pass before merging**, with "Require branches to be up to date", and
  choose the check **`check`** (GitHub Actions).
- **Require conversation resolution before merging.**
- **Do not allow bypassing the above settings.** This is safe now: the bot isn't an admin, and you
  approve its PRs.
- Leave **Allow force pushes** and **Allow deletions** off.

## 5. Check it works

- Ask Claude for a tiny PR. It should show `ejtech-agent` as author, wait for `check` and your review,
  and refuse to merge until you approve.
- A direct push to `main` should be rejected, yours included.
- A Deploy run started on any branch other than `main` should be refused by the `production`
  environment.

## Optional: belt and braces in the Deploy workflow

A first step in `deploy.yml` that fails unless `github.ref == 'refs/heads/main'` would make the
workflow itself refuse other branches, even if the environment rule were ever loosened. `.github/` is
in the safety layer, which agents may never change (rule 14), so this one is yours to add if you want
it.

## Alternative to step 3: Claude through GitHub Actions

The Claude GitHub Action runs inside your repo's Actions, and its PRs are authored by the app's bot
account (`claude[bot]`), not you.

**Upside:** no extra account.

**Downside:** work starts from GitHub (an issue or comment) instead of this app, and it needs an
Anthropic API key as an Actions secret. I'd only choose it if step 3's claude.ai link doesn't suit.

## After setup

- **I can't change protection settings from a cloud session.** The proxy refuses admin API paths;
  that was tested on 2026-11-30.
- **Code-owner review is required before v4 Phase 4's first real send.** With this done, it's already
  true.
