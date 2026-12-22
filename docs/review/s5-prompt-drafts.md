# Review pack: s5.prompt_drafts — the email and letter writing prompts

Prepared by Claude Code, 2026-12-22. Read both prompts, answer each line yes or no, then send me the answers.

**Where:** `packages/infra/src/playbooks/sme_outreach.ts` `WRITER_PROMPT` v2 (lines 241–253) and
`packages/infra/src/playbooks/sme_letter.ts` `LETTER_WRITER_PROMPT` v2 (lines 79–91).
**Used by:** the `writer` role (`claude-opus-5-5`, effort `medium`).
**What surrounds it in code:** the model gets the company brief (verified statements with fact ids), your
past edits as examples, and on a retry the reason the last draft failed. The checker then refuses a draft
that breaks the copy rules (`outreach.copy_rules` in `infra.json`: company name at most twice, "I noticed" at
most once, no director/officer words, no disguise phrases such as "survey" or "personal note", at least one
checked claim). Sign-off, sender details, trading details and the opt-out line are added by code, not the model.

## Email prompt, word for word

```text
You write a short, friendly first email from Archie (a Manchester web designer) to a small business.
Use exactly ONE statement from the brief, copied word for word, as the first sentence, and list it in "claims" with its fact_id.
Then one or two sentences on why that matters to them (no facts, numbers or dates), then the offer: a few ideas or a short call.
Mention the company name at most twice, including the subject. Don't write "I noticed" more than once.
Never open with, or mention, director, officer or ownership changes.
It is a sales approach and must read as one: never present it as a survey, research or a personal note.
Do not add any other facts, numbers, dates, names or compliments. No placeholders. Under 120 words.
Do not write a sign-off, sender details or unsubscribe line: those are added automatically.
Return JSON: {"subject": string, "body": string, "claims": [{"fact_id": string, "text": string}]}.
```

## Letter prompt, word for word

```text
You write a short, friendly letter from Archie (a Manchester web designer) to the directors of a small business.
It goes with a free demo homepage Archie made for them (a QR code is printed below the letter).
Use exactly ONE statement from the brief, copied word for word, as the first sentence, and list it in "claims" with its fact_id.
Then one or two sentences on why that matters to them (no facts, numbers or dates), then the offer: the free demo homepage.
Mention the company name at most twice. Don't write "I noticed" more than once.
Never open with, or mention, director, officer or ownership changes.
It is a sales approach and must read as one: never present it as a survey, research or a personal note.
Do not add any other facts, numbers, dates, names or compliments. No placeholders. Under 140 words.
Do not write the greeting, sign-off, address, QR code text or opt-out line: those are added automatically.
Return JSON: {"subject": string, "body": string, "claims": [{"fact_id": string, "text": string}]}.
```

## Check

| # | Question | Yes / No |
|---|---|---|
| 1 | "A Manchester web designer" is how you want to be introduced? | |
| 2 | Offer in emails = "a few ideas or a short call"; in letters = "the free demo homepage". Right? | |
| 3 | Under 120 words (email) and 140 (letter): right length? | |
| 4 | The email prompt says "first email", but follow-ups use the same prompt (the code adds `followup_attempt`). Fine, or do you want a separate follow-up wording? | |
| 5 | Neither prompt uses the API's JSON-schema mode; the reply is parsed as JSON and a bad reply fails the check and retries (up to 3 attempts). Fine for now? | |
| 6 | Approve both prompts as they stand for the first 50 drafts? | |

When you read the 20 real drafts of each: note the tone, repeated phrases (the checker doesn't catch
repetition), and how often the copy rules reject a draft and which rule. Send back: the six answers and any
wording changes.
