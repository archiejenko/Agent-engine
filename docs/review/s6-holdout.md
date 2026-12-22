# Review pack: s6.holdout — the random holdout in one paragraph

Prepared by Claude Code, 2026-12-22.

Each time you approve an outreach batch, the engine adds a few extra companies picked **at random** from
everyone eligible, instead of by score: about 15% of the batch (`measurement.holdout_share: 0.15` in
`infra.json`; for 50 ranked companies that's 9 more, `holdoutSize` in `packages/infra/src/cohort.ts`). The
random pick uses a recorded seed, so it can be repeated exactly. Holdout companies go through **exactly the
same** checks (suppression, cooldown, company type, opt-out, sender details) and get the same kind of message;
they look the same in Review, and the holdout is hidden on every company, task and message view (rule 22),
so it can't sway your approvals. It exists so Metrics can answer one question honestly: do the companies the
scoring picks reply and buy more than random ones? Lift is measured on everyone assigned, whether or not
you approved their draft, and rejecting a holdout draft is fine; it's reported separately. Holdout sends
never count towards earning autonomy. The 15% is an assumed number you can change in config.

| # | Question | Yes / No |
|---|---|---|
| 1 | Understood, and happy for about 15% extra companies, picked at random, to be contacted with each approval? | |

Send back: yes or no (and a different share if you want one).
