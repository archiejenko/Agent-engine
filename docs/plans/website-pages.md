# Plan: /privacy, /notice and /bot on ejtech.co.uk (plan only, nothing changed)

Found 2026-12-22 with read-only checks.

## Where the site lives

- **Hosting**: a Cloudflare Worker called **`agent-house`** in the same Cloudflare account as the engine. Its
  custom domains are `www.ejtech.co.uk` and `ejtech.co.uk` (Workers custom domains API). There is no Vercel or
  Pages project behind it (the `apps/web/vercel.json` file is only for an optional demo build).
- **Source**: GitHub **`archiejenko/Advisory`**, branch `main`. The live version's deploy message is commit
  `a5677282`, which is that repo's latest commit ("Integrate all work into main…", #2). It was last deployed on
  2026-10-26.
- **Build and deploy**: `apps/web/build.mjs` builds a React single-page app into `apps/web/dist/index.html`,
  which the Worker (`apps/api/src/index.ts`) serves as static assets. Its `Deploy` workflow runs after CI
  passes on a push to `main` (or by hand), bookmarks the database, deploys and checks `/api/version`.
- **Why /bot and /privacy say "Page not found"**: the site routes after a `#`. The Worker turns any unknown path
  into `/#/<path>` (`apps/api/src/index.ts` lines 82–93), and the app's route table (`apps/web/src/App.jsx`,
  from line 27) has no `/privacy`, `/notice` or `/bot`, so its 404 page shows.

## How I'd add the three pages

**Recommended: plain static HTML files**, not app routes. The build would also write
`dist/privacy.html`, `dist/notice.html` and `dist/bot.html`. The Worker asks the static assets first, and
Cloudflare serves `privacy.html` at `/privacy`, so the pages load at their real address with no `#`. That
matters because:

- the email footer, letters and the crawler's User-Agent need a stable, plain URL;
- the notice and privacy pages should open without JavaScript (mail clients, screen readers, the ICO);
- the bot page is read by website owners checking their logs, often with curl.

Steps (in the Advisory repo, by PR):

1. Add `apps/web/static/privacy.md`, `notice.md` and `bot.md`. Their text comes from
   `docs/legal/privacy-notice.md` and `docs/legal/article14-notice.md` here once you've approved them, plus a
   short bot page: what EJTECH-verification-bot is, that it reads only public pages, respects robots.txt, how to
   block it, and a contact address.
2. In `apps/web/build.mjs`, turn each into a small HTML page with the site's header styling and write it to
   `dist/<name>.html`. Add a footer link to `/privacy` in `apps/web/src/layout.jsx`.
3. A test in that repo that `/privacy`, `/notice` and `/bot` return 200 with their headings, and the Deploy
   workflow's page check to include them.
4. Merge, and the Deploy workflow publishes them. Then in this repo: `send-rules.json` →
   `named_person.notice_url` = `https://www.ejtech.co.uk/notice` (you do that by PR) and the footer link change.

The alternative, three routes in `App.jsx`, is fewer lines but leaves the pages at `/#/privacy`, rendered only
by JavaScript.

## Also worth knowing

- The site now presents Agent House (the business OS, agents, x402 tools), which collects its own personal data
  (sign-in, workspace). The privacy notice drafted here covers only the outreach engine. The published
  privacy notice needs a section for Agent House too, or a separate notice per product.
- That repo isn't attached to this session for writing. I read it through an anonymous clone only.
