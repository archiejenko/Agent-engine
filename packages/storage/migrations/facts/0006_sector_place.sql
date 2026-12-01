-- Missions plan §3, country-aware (approved by Archie 2026-12-01): sector and place on every business,
-- in every market (v4 `businesses`). Never on `entities` (Companies House only).
-- sector: a mission sector key, 'other' (industry codes, none of ours) or 'unclassified' (no codes yet).
-- sector_source: the deciding code with its system and pinned version, e.g. sic:2007:86230 or
-- naics:2022:621210. sector_lane: the lane of the codes it came from (open for Companies House).
-- place_code: the UK ONS district (LAD) or the US county as a 5-digit FIPS code.
-- place_source: lad:<code>, zcta:<zip>, zcta-majority:<zip> (a ZCTA across county lines, the largest
-- land overlap taken), or why there is no place. place_approximate = 1 for zcta-majority.
-- Written at ingest and by `pnpm backfill:sector-place`, and sector_map_version says which map set it.
ALTER TABLE businesses ADD COLUMN sector TEXT;
ALTER TABLE businesses ADD COLUMN sector_source TEXT;
ALTER TABLE businesses ADD COLUMN sector_lane TEXT CHECK (sector_lane IN ('open', 'paid_own_use', 'licensed'));
ALTER TABLE businesses ADD COLUMN sector_map_version INTEGER;
ALTER TABLE businesses ADD COLUMN place TEXT;
ALTER TABLE businesses ADD COLUMN place_kind TEXT CHECK (place_kind IN ('borough', 'county'));
ALTER TABLE businesses ADD COLUMN place_code TEXT;
ALTER TABLE businesses ADD COLUMN place_source TEXT;
ALTER TABLE businesses ADD COLUMN place_approximate INTEGER NOT NULL DEFAULT 0;
CREATE INDEX businesses_market_sector_place ON businesses (market, sector, place_code);
