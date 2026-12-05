---
title: v4 Phase 5 build report (costs per opportunity, price-arm learning, portfolio split, autonomy ladder)
status: approved 2026-12-04; follow-up built (S2 lock + spot-check); gate re-run and passed; new phases PAUSED (live cutover only)
date: 2026-12-04
gate: docs/gates/v4-phase5.md
---

# v4 Phase 5: what was built

Everything ran in dry-run. Nothing external happened, and the kill switch stayed on. Every number below
is worked out in code (SQL or TypeScript), never by a model.

## In plain English

### 1. What each opportunity costs and earns (P&L)

- **Every cost now has a kind and an owner.** Each line on the cost ledger is tagged as one of:
  - **acquisition**: finding and contacting businesses (research, drafting, sending);
  - **serve**: looking after a paying customer;
  - **build**: making the thing being sold;
  - **overhead**: anything else.

  The rules are in `packages/config/src/allocator.json`; the first matching rule wins. Every cost from
  an opportunity's email now also carries that opportunity's id.
- **A P&L per opportunity.** For each opportunity the engine works out:
  - costs, split by kind and by lifecycle stage;
  - revenue (from linked sales only, as built in Phase 4c);
  - margin and margin per £1 spent;
  - cost to win a customer (CAC);
  - cost to serve each paying business per month.

  Test-mode, simulated and holdout sales never count. You can ask for "as it stood on a date", and the
  answer uses only what was recorded by then.
- **Home has a new "Opportunity P&L" panel** listing every opportunity by net money, with simulated ones
  clearly labelled.
- The lifecycle's spend figures now come from this P&L, not from the opportunity row.

### 2. Price-arm learning and arm splitting (inside one opportunity)

- **Which price (and offer) a business is emailed with is now chosen by a learning rule** (a "bandit",
  Thompson sampling) instead of a fixed hash.
  - Each arm's share follows its chance of being the best, based on positive replies so far. Once any arm
    has a real sale, it switches to counting sales.
  - **Every arm keeps at least 10% until it has 30 sends**, so a new price is never starved out by bad
    luck early on.
  - It's seeded, so the same history always gives the same choice (rule 8).
- **What never feeds it:** holdout businesses, simulated rows, dry-run sends, and anything recorded after
  the moment of the choice. Holdout businesses keep the old fixed hash, so the holdout stays a fair
  comparison.
- The tests reproduce hand-computed shares (checked against the textbook formula for "chance B beats
  A").

### 3. Splitting the week's budget across opportunities (portfolio)

- Each week the engine proposes how to split the budget:
  - every live opportunity at its current stage first gets a small floor (£5, assumed);
  - the rest is split **70% to proven earners, 20% to near neighbours, 10% to new bets**. An empty
    group passes its share on;
  - no opportunity gets more than 40% of the week, nor more than its stage cap;
  - opportunities are ranked by margin per £1, plus a capped bonus for re-using things already built.
- **It's advisory for now.** You get one "Budget split" card a week. If you don't answer, last week's
  split stays and it's recorded as "defaulted", not as your approval (rule 19). It only applies itself
  once three real opportunities each have a real sale.
- The week's total is capped by the agent pool's runway and seven days of the global daily cap.
- Simulated opportunities never get a real budget.

### 4. Autonomy ladder per node

- Each node of each opportunity's graph now has a rung: **R0** (research, no autonomy), **D1** (drafts
  for your approval), **S2** (acts, with a sample reviewed afterwards), **V3** (acts on volume).
- Only the **send** node can climb. It starts at D1.
  - **Down is immediate.** Any breach (bounces ≥ 3%, complaints ≥ 0.08%, fact checker under 90% on the
    last 20, or any compliance block) drops it a rung within one tick, with an alert and the evidence.
    This is the gate's main test.
  - **D1 → S2 is automatic** after 30 drafts with ≥ 95% fact-checker passes, ≥ 90% approved without
    edits, and no blocks.
  - **S2 → V3 only with your recorded approval** (a card; a default changes nothing; rule 14).
  - Never above the opportunity's autonomy ceiling.
- Real nodes never move on simulated evidence (rule 10).

## What it doesn't do yet (on purpose)

- **S2 doesn't skip your review yet.** The rung is recorded, but every draft still comes to your Email
  draft card. The after-the-fact 20% sample review that S2 needs isn't built. Until it is, nothing can
  reach V3 in practice. See Questions.
- **The weekly split is advice, not a hard limit.** Spend is still held by the existing caps (per task,
  per playbook, global, stage caps), not by the split.
- **Price-arm learning counts replies until there are sales.** Sales only count when they came through a
  checkout link (`method = offer_link`), so a letter-driven claim doesn't move the email's price arm
  (closes known bias 20).
- **The region arm is fixed per company** (a business's region doesn't change), so only the price/offer
  arm is really learned.

## Numbers that are assumed (please set)

All in `packages/config/src/allocator.json`, labelled assumed:

| Setting | Now | What it means |
|---|---|---|
| `portfolio.weekly_total_gbp` | £70 | the most the split hands out a week |
| `portfolio.stage_floor_gbp` | £5 | the floor each live opportunity gets |
| `ranking.reuse_cost_gbp` | per asset kind | what re-using an existing asset is worth |
| `ranking` prior | 1 sale in 300 sends (Archie, 2026-12-04) | used before an opportunity has data |
| `bandit` prior | Beta(1, 1) | "no idea yet" for each price arm |

First-year value of a customer = setup fee + 12 × the average monthly price.

## Gate

`pnpm gate:v4 --phase 5` → `docs/gates/v4-phase5.md`: config check, checks 1–7 and the safety layer
all passed. `pnpm check` was green before the commit.

New safety-layer files (CODEOWNERS, read-only to agents): `allocator.json`, `allocate.ts`,
`portfolio.ts`, `infra/ladder.ts`, `allocation.ts`, `ladder-job.ts`, `v4p5.ts`.

## Questions for Archie

1. **Should S2 skip per-draft review?** If yes, I'd build the after-the-fact sample review (20% of S2
   sends, chosen at random, on a "Sample review" card), and only then let S2 send without your card.
   Your call; until then S2 is a label.
2. **Weekly total, floor and reuse values**: please give real numbers (table above).
3. **Should the split ever be enforced on spend** (a per-opportunity weekly cap), or stay advisory once it
   applies itself?

## Your live steps (carried from Phase 4c, still open)

1. Pick the public hostname for offer pages; set `PUBLIC_BASE_URL` and the route in `wrangler.jsonc`, and
   `base_url` in `products.json`.
2. In Cloudflare Zero Trust, add an Access app for that hostname with a **Bypass – Everyone** policy.
3. Add the "Access: Apps and Policies Read" permission to the deploy token (the deploy check reads it).
4. Review the reply wording in `offer-copy.json` → `replies`.
5. Stage 6b and set prices; then run the wire test (`docs/runbooks/sales-link.md`).
6. New: set the assumed numbers above in `allocator.json`.

## Follow-up after Archie's approval (2026-12-04)

Archie approved Phase 5 with four items. All four are done; the gate was re-run (now 10 criteria, all
passed).

1. **The 20% post-send spot-check, with S2 locked.**
   - **Locked until:** 50 real sends, at most 10% of Archie's approvals edited, and zero comply,
     fact-check or complaint breaches. The earlier "approved without edit ≥ 90%" rule also stays, so a
     high reject rate keeps it locked too. These limits are enforced by the config schema, so the config
     can only make them stricter.
   - **Real sends only.** Promotion evidence never counts synthetic, dry-run, sandbox, probe or holdout
     sends. A send counts only if its task ran on a live graph run; anything it can't place doesn't count.
     A gate test puts 60 flawless sends of each excluded kind on the ledgers and the node stays at D1;
     then 49 real sends keep it locked and the 50th unlocks it.
   - **At S2:** a draft that comply allowed and the fact checker passed is sent without the Email draft
     card. It's recorded as "sent without review", never as Archie's approval. Holdout touches,
     interested replies, sandbox runs and anything comply or the checker flagged still go to the card.
   - **The spot-check:** a seeded 20% of those sends (the same send is always picked the same way) get a
     **Sample review** card *after* sending, showing exactly what went out. Answers: "Looks right",
     "Something's wrong" (an alert at once; below 85% passed, the node drops back to drafts on the next
     tick) or "Skip". A card that defaults counts for nothing (rule 19).
   - While dry-run stays on (rule 9) no send is real, so S2 can't open before the live step.
2. **Ranking prior is now 1 sale in 300 sends.** The weekly total is Archie's to set; the floor and reuse
   values stay placeholders. The config notes that the split is moot until there's a second opportunity.
3. **The split stays advice only until at least two real opportunities have real revenue** (was: three
   with a sale). Also enforced by the config schema (at least 2).
4. **New phases are paused.** Next work is only what the live cutover needs (Stages 6 and 6b, and the
   offer-page hostname), so the first 50 real sends can go out as soon as warm-up finishes.

### Addition (2026-12-05)

- **Unanswered samples:** if fewer than half of the Sample review cards that closed in any rolling 7 days
  were answered, the sending step drops back to drafts on the next check, with one alert saying why
  (gate check 9). "Skip" counts as answered; a card left to default doesn't.
- The "approved without edit ≥ 90%" rule stays (Archie).
