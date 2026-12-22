# Review pack: s4.triggers — which Companies House changes make the engine act

Prepared by Claude Code, 2026-12-22. Answer each line yes or no, then send me the answers.

**Where:** `packages/config/src/triggers.json` (config, not code: changing it needs no code change).
**How it works:** every change-feed or polling event is checked by a cheap, fixed filter (event kind, which
companies, simple field matches). Only matching events act, and only rules marked `model: true` may call the
model. If the change feed goes quiet for 30 minutes, the engine polls 50 companies at a time instead. At most
500 events are handled per batch.

## The rules

| Rule | When | Which companies | What happens | Calls the model? |
|---|---|---|---|---|
| `accounts_filed` | A company files accounts | Everyone in the universe (Greater Manchester, 5–100 staff) | Re-check its facts | No |
| `office_moved` | Registered office address changes | Universe | Re-check its facts | No |
| `status_changed` | Status becomes liquidation, administration, dissolved or receivership | Companies you watch, or that are a live lead | Re-check and alert you | No |
| `officer_change_lead` | Any officer change | Live leads only | Re-check its facts | No |
| `accounts_filed_lead` | A live lead files accounts | Live leads only | Rewrite "why this lead" (action `explain`) | **Yes** (one short explainer call each) |

## Check

| # | Question | Yes / No |
|---|---|---|
| 1 | Is "a lead filed accounts" the only event worth spending model money on? | |
| 2 | Should a status change to liquidation etc. alert you only for watched companies and live leads (not the whole universe)? | |
| 3 | An officer change on a live lead only re-checks facts. Messages never mention it (copy rule). Agreed? | |
| 4 | Is a 30-minute quiet feed the right point to fall back to polling? | |
| 5 | Approve these rules as they stand? | |

Send back: the five answers and any rule you want added, removed or changed.
