---
type: build-report
date: 2026-11-30
status: approved 2026-12-01 (C1, C3, C4, C5; C2 with the Census check). Built; gate docs/gates/os-m0b.md
plan: brain/build-reports/os-missions-plan.md (M0 approved 2026-11-30)
---

# Sector and place for every country (before M1)

> **Approved and built (2026-12-01).** Archie's additions: NAICS 2022 is pinned, with the version
> stored on every code; counties are 5-digit FIPS; ZIP → county uses the Census ZCTA–county file, with
> the largest overlap taken and flagged approximate, and a ZCTA is never treated as the ZIP; the Census
> files are committed as versioned fixtures and tests make no network calls; UK parity must pass before
> the gate. All 13 NAICS codes are on the Census list. See `docs/decisions.md` (2026-12-01).

**The ask.** M0 gives every UK company a sector (from its 5-digit SIC code) and a place (its Greater
Manchester borough). US companies must fit alongside, on the same radar and the same missions, using
NAICS codes and US geography, without changing anything for the UK.

**The short answer.**
- Keep the **same six sectors** (same keys and inks).
- Give each sector a **code list per country**: SIC 2007 for the UK, NAICS 2022 for the US.
- Give each country its own **place ladder**: borough or county for the UK; county within a state for
  the US.
- Store the result on v4's **`businesses`** table, which already holds every country, instead of
  `entities`, which only holds Companies House companies.
- **Nothing changes for UK results.** A test proves M0's answers are identical.

---

## 1. What's different about the US (and why it matters)

| | UK (today) | US (from v4 Phase 6, Florida first) |
|---|---|---|
| Company registry | Companies House: every company, with its SIC codes (statutory, tier 1) | Florida Sunbiz: identity and address only. **As far as I know there's no industry code in the bulk file**; I'll check the file layout in Phase 6 |
| Industry codes | SIC 2007, 5 digits, on every company | NAICS 2022, 6 digits, **only from other sources**: NPPES (healthcare, e.g. dentists), SAM.gov (federal contractors), SEC EDGAR (public companies, old 4-digit SIC), or the company's own website (tier 5) |
| Place | ONS district (LAD) from the registered postcode | County (5-digit FIPS code) from the ZIP code, inside a state |
| Region | Nation (England…) | State (FL) |

So in the US, many companies will at first have **no industry code at all**. That's a different thing
from "known, and not one of our six sectors", and the screens shouldn't blur the two.

## 2. The approach

### 2.1 One classifier, inputs per country

`classify(business)` takes:
- the business's `market`;
- its **industry codes**, each tagged with its system: `{system: "sic2007" | "naics2022", code}`;
- its **place code**: a LAD or a county FIPS.

It returns:
- the sector key, or `other` (has codes, none of ours), or **`unclassified`** (no code yet);
- the sector's source, e.g. `naics2022:621210`;
- the place name, kind and code;
- the map version.

It's deterministic, in code, with no model (CLAUDE.md rule 4).

**Where the codes come from:**
- **UK:** Companies House SIC codes, as today.
- **US:** a verified fact `industry_codes`, from whichever source the opportunity connected (NPPES,
  SAM.gov, EDGAR, or website extraction with evidence). It's read through `getVerifiedFacts`, so lanes
  and confidence apply as everywhere else.
  - A sector inferred from a `paid_own_use` source inherits that lane. The sector is used only on your
    dashboard and in your own targeting, never in an x402 response; a test checks this.

### 2.2 Config (no code change to add a country)

`sic-sectors.json → mission_sectors` gains a code list per system, under the same keys:

| Sector | UK SIC 2007 (approved, on the CH list) | US NAICS 2022 (**draft, to check and for you to approve**) |
|---|---|---|
| Dental | 86230 | 621210 Offices of Dentists |
| Joinery | 16230, 43320 | 321911 Wood Window and Door Manufacturing; 321918 Other Millwork; 238350 Finish Carpentry Contractors |
| Plumbing | 43220 | 238220 Plumbing, Heating, and Air-Conditioning Contractors (same scope as 43220) |
| Electrical | 43210 | 238210 Electrical Contractors and Other Wiring Installation Contractors |
| Cafes | 56102 | 722515 Snack and Nonalcoholic Beverage Bars (coffee shops). Restaurants (722511, 722513) stay out, as in the UK |
| Accountants | 69201, 69202, 69203 | 541211 Offices of CPAs; 541213 Tax Preparation; 541219 Other Accounting Services. Payroll (541214) stays out unless you want it |

The NAICS codes are written from memory and stay **labelled assumed** until two things happen:
1. The official Census NAICS 2022 list is checked into the repo (`naics-2022.json`), with the same
   "fails if a code is missing" test as the Companies House list.
2. You approve the mapping.

Every code must be on its official list.

`places.json` becomes per country:
- **UK:** as today (LAD → borough, and county outside GM).
- **US:** county FIPS → county name, only for states whose pack is enabled (Florida's 67 counties when
  `us-fl@1` lands), from the Census county gazetteer.
- **ZIP to county:** uses the Census ZIP-to-county relationship file. A ZIP that spans counties takes
  the county holding most of it, and is flagged (`place_source: zcta-majority`). That's a known bias,
  logged.
- **A mission's place:** one county ("Miami-Dade County"), the whole state ("Florida"), or "3 places".

### 2.3 Storage: move the columns to `businesses`

M0 put `sector` and `place` on `entities`. **M0 isn't merged or deployed yet**, so I'd change facts
migration `0006` in place (no production data is affected). `businesses` gets these columns, with an
index on `(market, sector, place_code)`:
- `sector`, `sector_source`, `sector_map_version`;
- `place`, `place_kind` (`borough` | `county`), `place_code`, `place_source`.

`entities` goes back to how it was.

**Why `businesses`:** it's v4's one table for every company in every country. It already has `market`
and `region`, and US companies will only ever be there. One place to read means the radar and the
missions don't stitch two tables together.

**UK ingest:** the universe step already feeds `businesses` through v4's backfill. Classification runs
in that same step, so "set at ingest" still holds. `pnpm backfill:sector-place` works on `businesses`
for both countries: resumable, idempotent, with a dry run, as in M0.

### 2.4 On screen

- **Same six wedges for every country.** A market filter (UK / US / both) sits on the radar and the
  missions list.
- **Unclassified companies** are counted beside the radar ("412 not yet classified"), not drawn as a
  seventh wedge. Each comes with an action: "Classify 412 Florida companies from NPPES and websites
  (est. £x)".
- **Money is shown in each country's own currency.** No conversion appears on a scorecard.

## 3. Scope and order (before M1)

**Built now:**
- the migration change;
- the per-country classifier and config (UK filled in; US mapped, labelled assumed until checked);
- the backfill on `businesses`;
- the market filter in the mission read model;
- tests.

**Not built now** (it's v4 Phase 6): US ingestion, the NPPES/SAM/EDGAR adapters and the Florida pack.
US behaviour is proven on **fixtures only**.

**Gate (`pnpm gate:os --phase M0b`):**
- UK answers identical to M0 on the synthetic world (every company, same sector and place);
- US fixtures classify correctly, including `unclassified` vs `other` and a ZIP that spans counties;
- every code is on its official list;
- the lane rule holds;
- `pnpm check` green.

## 4. Decisions for you (my recommendation first)

| # | Decision | Recommendation |
|---|---|---|
| C1 | Where sector and place live | On `businesses` (every country), moving M0's columns off `entities` before M0 merges |
| C2 | The US NAICS mapping in §2.2 | Approve it as a draft; I check every code against the Census list before it's used |
| C3 | US place granularity | County within state (cities overlap counties and change; ZIP is too fine for a map) |
| C4 | Companies with no industry code yet | A separate `unclassified` count with a "classify these" action, never folded into `other` |
| C5 | Network access to `www.census.gov` | Allow it, to fetch the NAICS 2022 list, the county gazetteer and the ZIP-to-county file, as was done for Companies House |
