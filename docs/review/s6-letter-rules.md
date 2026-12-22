# Review pack: s6.letter_rules — letter opt-out and where the engine enforces it

Prepared by Claude Code, 2026-12-22. Not legal advice. Answer each line yes or no, then send me the answers.

**The rule:** post isn't covered by PECR, but UK GDPR's right to object to direct marketing (Article 21(2)–(3))
is: once someone objects, we must stop. Letters are addressed to "the directors" at the registered office.

**Letters are off today:** `send-rules.json` → `letters.allowed: false`, and since 2026-12-13 the demo pages
(`/demo/*`) and the opt-out page (`/stop/*`) are behind the Access login (`apps/api/src/public-host.ts`), so a
recipient can't reach them. They must be made public again (your say-so) before letters go on.

## How a letter recipient opts out, and where it's enforced

| Step | What happens | Code |
|---|---|---|
| Wording on every letter | "Don't want letters from me? Email {email} quoting {code}, or visit {url}" | `infra.json` → `sender.letter_opt_out_text` |
| Short URL | `/stop/<code>` shows "Stop letters to <company>?" and a "Yes, no more letters" button (a click is needed, so link previews can't opt anyone out); works even with the kill switch on | `apps/api/src/letters-route.ts:183–208` |
| By email or post | Recorded through the API route `POST /api/letters/opt-out/<company number>` (behind Access). The dashboard has no button for it yet | `apps/api/src/letters-route.ts:142–153` |
| Recorded as | The company goes on the shared suppression list as `entity:<company number>` | `letterSuppressionKey`, `packages/infra/src/playbooks/sme_letter.ts:230` |
| Checked before printing | A suppressed company is refused before any letter is made | `sme_letter.ts:267–269` |
| Also checked | The 90-day cooldown, the shared-address filter (accountants, formation agents, virtual offices) | `sme_letter.ts:270–276`, `infra.json` → `letters` |

## Check

| # | Question | Yes / No |
|---|---|---|
| 1 | Is the opt-out wording clear, and is the email address it shows one you read? (It's `archie@example.invalid` until you set `sender.from_email`.) | |
| 2 | Is suppressing the whole company (not just letters) on a letter opt-out what you want? | |
| 3 | The demo host (`letters.demo_base_url`, now a placeholder) should be short enough to type. Agreed? | |
| 4 | Happy for `/demo/*` and `/stop/*` to be made public again when you turn letters on? | |
| 5 | Letters don't mention the privacy notice yet. Add "How we use data: <link>" to the letter (a code change)? | |

Send back: the five answers.
