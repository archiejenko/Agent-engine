# Go-live checklist on the Hub: gate note

Archie's request (2026-12-21): extend the Hub's "Blocked by you" card into an ordered go-live list. It
shows every step of `docs/live-cutover.md`, whether it's done (read from config and storage), what it
needs from Archie in one line, and which steps block the first real send. Read-only, no new behaviour.
Plan approved with five changes (all built).

## What changed

| Where | What |
|---|---|
| `packages/config/src/golive.json` | 101 steps, one per tick box (or numbered item) in the cutover doc, in the doc's stage order: stage, title, one-line ask, check (or none), `blocks` (first_send / first_sale), optional `lead_time` |
| `packages/config/src/golive-confirmed.json` | Archie's hand confirmations, `{ step_id, confirmed_on, note }`. Empty today. Read-only to the app; Archie edits it by PR |
| `packages/config/src/golive.ts` | Zod schemas and loaders. The confirmed list refuses an unknown step_id, a step listed twice, a bad date, and a step that has a record |
| `apps/api/src/golive.ts` | One read-only check per step that has a record; builds the view |
| `apps/api/src/hub.ts`, `app.ts` | `GET /api/hub` gains `golive`; `blocked` is unchanged. `mountHub` gets the key store so it can ask whether each key is saved |
| `apps/dashboard/src/pages/Hub.tsx`, `os/os.css` | The card: "Before the first real send", the role-only line, a summary line, then every stage (collapsed, "N of M done"); Stages 7, 8 and Ongoing are one line each |
| `docs/live-cutover.md` | Added: Article 14 notice page (Stage 0), booking link and campaign launch card (Stage 6); prices step names `offers.json` too (6b) |
| `scripts/screens/ui-phase.ts` | `--phase golive` screenshots (can click summaries open first) |

Nothing writes: no migration, no new write route, no change to `send-rules.json`, the kill switch,
the restore points or the engine pause.

## How each step's status is decided

- **Done / Not done:** the step's check reads its record. Examples:
  - `send-rules.json` (LIA, notice page, booking link, letters);
  - `infra.json` (trading details, from address and postcode, demo host, footer wording);
  - `offers.json` / `products.json` (assumed price, draft terms);
  - Worker vars (Access, `MODEL_LIVE`, both graph flags, Secrets Store IDs);
  - keys saved (Keys page view, names only);
  - inboxes and their Smartlead links;
  - launched campaigns;
  - opportunity #1's signature and prices;
  - the Stripe wire test (`salesLinkage`);
  - the real-model evals (the same check the sender runs);
  - migrations;
  - heartbeats;
  - the global kill switch.
- **You confirm (grey):** nothing records the step, for example the ICO fee, domains, DNS or warm-up.
  It never counts as done unless it's in `golive-confirmed.json`. Then it shows "Done · you confirmed on
  <date>". A step that has a record can't be confirmed by hand, so the list never says done while the
  engine would still refuse.
- **Before the first real send:** open steps tagged `first_send`, ordered by lead time (the doc's 4–6
  week warm-up: domains and Smartlead warm-up), then cutover order. Today: 14 steps.
- **Role-only line:** "First sends go to role addresses only until the LIA and notice page are set."
  The LIA and notice page block named-person emails, not the first send.
- **Paused engine:** the runtime-health step reads "not run in the last 10 minutes … paused by you
  (engine pause)" while the engine is paused.

## Judgement calls to check

- **Opportunity #1** (changed in review, Archie 2026-12-21): done for the first send once it's signed. If
  it's signed but not priced it shows Done with a second line, "Price not set · blocks first sale", and
  counts in the first-sale total until P1, P2 and the setup fee are set. Still one step, as in the doc.
- **Smartlead key step** covers both `SMARTLEAD_API_KEY` and `SMARTLEAD_WEBHOOK_SECRET`, because it's
  one tick box in the doc. Only the API key is enforced by the sender itself.
- **Real sender details** needs a from address not on `.invalid` and a UK postcode in the postal
  address. Today's `"Manchester, UK"` has no postcode, so it reads not done.
- **"Sending domain you own"** repeats the sending-domains step; only the first carries the tag.

## Tests

- `apps/api/src/golive.test.ts` (16 tests):
  - drift: every tick box in an unfolded stage maps to exactly one step and back;
  - stage order;
  - folded stages' tick-box counts;
  - lead times quote the doc;
  - every `golive-confirmed.json` step_id exists, and bad entries are refused;
  - nothing unrecorded counts as done;
  - first-send ordering;
  - a confirmed step shows its date;
  - opportunity #1: unsigned, signed without prices (Done plus the first-sale line), signed and priced;
  - each check flips on its record;
  - "paused by you";
  - the five settings keep their leads and the holdout never counts;
  - config, not hardcoded values;
  - only listed vars are read;
  - no key value reaches `/api/hub`.
- `tests/os-shell.test.ts`, browser at 390 px:
  - the first-send list starts with the warm-up lead time;
  - the role-only line is shown;
  - stages appear in order;
  - an unrecorded step is grey "You confirm";
  - the booking link is tagged "Blocks first sale";
  - nothing overflows sideways.
- `pnpm check`: see the PR.

## Screenshots

In `docs/screens/`:
- `uigolive-hub-390.png`, `uigolive-hub-1440.png`: card closed, seeded.
- `uigolive-hub-stages-open-390.png`, `uigolive-hub-stages-open-1440.png`: Stages 0 and 6 open.
- `-empty` and `-sample` variants of each.
