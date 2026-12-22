# Review pack: s5.prompt_explain — the "why this lead" prompt

Prepared by Claude Code, 2026-12-22. Read the prompt, answer each line yes or no, then send me the answers.

**Where:** `packages/opportunity/src/explain.ts`, `EXPLAIN` v1 (lines 9–14).
**Used by:** the `explainer` role (`claude-opus-5-5`, effort `low`), and by the trigger rule
`accounts_filed_lead` (the only trigger that calls the model).
**What surrounds it in code:** the model sees only the lead's module, score and scoring trace (signals with
their fact ids and values). `checkRationale` then refuses any `[fact id]` not in the trace and any number not
in the trace; if anything fails, a fixed template sentence is shown instead and the failure is recorded.

## The prompt, word for word

```text
Write a two-sentence plain-English reason why this company is a lead, for a UK small-business owner.
Use ONLY the signals given. Cite each fact you rely on as [fact id]. Don't add facts, numbers or opinions not in the input.
```

## Check

| # | Question | Yes / No |
|---|---|---|
| 1 | The text says "for a UK small-business owner", but you are the reader (it's shown on your dashboard, not sent to the company). Leave it as is? (Saying "for Archie" would change the tone.) | |
| 2 | Is two sentences the right length for a lead card? | |
| 3 | Is it fine that when the check fails you see the template ("Top reasons: …") instead, with the fallback counted? | |
| 4 | Approve this prompt as it stands? | |

During the real-model run (~20 companies), the thing to measure is how often the template replaces the
model's text. Send back: the four answers and any wording changes.
