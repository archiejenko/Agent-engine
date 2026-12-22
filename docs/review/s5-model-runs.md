# Review pack: the paid model runs — s5.compare_extract, s5.compare_draft and the real-model eval pass

Prepared by Claude Code, 2026-12-22. **Nothing here has been run.** Each run costs real money and needs
`ANTHROPIC_API_KEY` (and `GEMINI_API_KEY` for one of them) in `.dev.vars` on your laptop. Prices are from
`packages/config/src/models.json`, which I checked against platform.claude.com/docs/en/about-claude/pricing
on 2026-12-22 (all Claude prices match), at £0.79 per $1.

**Set a hard limit first.** None of these scripts stops itself at a money limit; they print an estimate and
stop only when the work is done. Set a monthly spend limit on the Anthropic key before you run anything
(Claude Console at platform.claude.com → Settings → Limits). £20 covers all three runs below with room to spare.

## 1. Real-model eval pass (`s6.real_evals`, a hard precondition of the first live send)

```bash
pnpm eval:nodes --real          # prints the estimate, runs nothing (I ran this: see below)
pnpm eval:nodes --real --yes    # runs it
```

- What I got from the first line today: *"A real-model run makes about 295 calls to claude-opus-5-5,
  estimated £4.08 (from the node contracts; real-time prices)."*
- Capped cost: **£4.08 estimated; plan for up to £8** (the estimate already doubles the batch price; allow
  2× again for retries). No cap is enforced by the script, so the Console limit is the cap.
- Then commit the two files it writes (`evals/real-model.json`, `docs/gates/v4-real-evals.md`) and deploy.
  Send me: the PASS/FAIL lines and the two files (or the commit).

## 2. Extraction comparison (`s5.compare_extract`): Haiku 5.5 vs Opus 5.5, same 100 websites

**There is no ready command for this exact comparison.** The cutover list wants Haiku vs Opus on 100 real
websites, scored against your golden set. The script that exists compares Opus vs **Gemini 4 Hydrogen** on
**synthetic** fixture pages:

```bash
pnpm compare:extractors --pages 20   # Opus 5.5 vs Gemini 4 Hydrogen, synthetic pages, ~£0.05 a page for both
```

(it writes `docs/gates/extractor-comparison.md`; ~£1 for 20 pages). To do the comparison the list asks for, I'd
need to add a `--models claude-haiku-5-5,claude-opus-5-5` option and a real-pages mode to that script: a small
code change for you to approve.

Capped cost for the 100-website Haiku vs Opus run, from the extractor's limits (worst case 18,600 input
tokens a call, `verification.json` → `website_extraction`; up to 2,000 output tokens):

| Model | Worst case per call | 100 calls, worst case | Typical (8,500 in, ~600 out) |
|---|---|---|---|
| Opus 5.5 ($4 in / $20 out) | $0.114 | $11.44 | $4.60 |
| Haiku 5.5 ($0.10 / $0.50) | $0.003 | $0.29 | $0.12 |
| **Total** | | **≈ £9.30** | **≈ £3.70** |

Decision rule (from the cutover list): switch to Haiku only if accuracy is within ~2 points and no injected
instruction gets through. Send me: "build the Haiku option" (or "skip it, stay on Opus").

## 3. Drafting comparison (`s5.compare_draft`): Sonnet 5.5 vs Opus 5.5, same 20 briefs

**There is no ready command for this either.** The cutover list treats it as a config change (`roles.writer`
in `models.json`), but drafts are only made inside a lead-gen run, which needs the real model on the Worker
(`MODEL_LIVE=1`, a deploy). The cheaper, safer route is a small `compare:writers` script on your laptop that
runs the same 20 briefs through both models with the real prompts and the real copy checker, and writes a
side-by-side page: a code change for you to approve.

Capped cost, assuming at most 5,000 input tokens a draft (an assumption: the prompt plus brief plus your past
edits; I couldn't measure it without a real brief) and the writer's 1,000-token output limit:

| Model | Worst case per draft | 20 briefs × (email + letter) × up to 3 attempts = 120 calls | Typical (one attempt, 40 calls) |
|---|---|---|---|
| Opus 5.5 | $0.040 | $4.80 | $1.60 |
| Sonnet 5.5 ($2 / $10) | $0.020 | $2.40 | $0.80 |
| **Total** | | **≈ £5.70** | **≈ £1.90** |

Decision rule: switch only if the checker's first-time pass rate and your edit rate hold. Record the choice in
`docs/decisions.md` (`s5.record_choice`). Send me: "build compare:writers" (or "skip it, stay on Opus").

## Price notes from today's check

- Claude Opus 5.5, Sonnet 5.5, Haiku 5.5: all `models.json` prices match the live pricing page (2026-12-22).
- `models.json` has no cache-write prices for Haiku 5.5 ($0.125 5-minute, $0.20 1-hour; $0.625 / $1 over
  100k tokens). No role uses Haiku today, so nothing is mis-costed yet.
- Gemini 3.8 Flash (`list_build`) **doubles on 1 January 2027**: $0.75 → $1.50 in, $3.75 → $7.50 out. Needs a
  `models.json` update before then.
- Gemini 4 Carbon now lists a cache price ($0.20) and Gemini 3.8 Flash one ($0.075), missing from
  `models.json`; both are implicit caching only, so the effect is small.
- The £0.79 per $1 rate hasn't been re-checked (it's in `models.json` as an assumption since 2026-11-18).
