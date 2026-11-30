-- Missions plan M0 (brain/build-reports/os-missions-plan.md §3): sector and place on every company.
-- sector: the mission sector key from packages/config/src/sic-sectors.json → mission_sectors (5-digit
-- SIC, first matching code), 'other' when none match. place: the borough (Greater Manchester) or county
-- name for the registered office's ONS LAD code, and NULL when there is no LAD (never guessed).
-- Written at ingest and by `pnpm backfill:sector-place`, and sector_map_version says which map set it.
ALTER TABLE entities ADD COLUMN sector TEXT;
ALTER TABLE entities ADD COLUMN place TEXT;
ALTER TABLE entities ADD COLUMN place_kind TEXT CHECK (place_kind IN ('borough', 'county'));
ALTER TABLE entities ADD COLUMN sector_map_version INTEGER;
ALTER TABLE entities ADD COLUMN place_source TEXT;
CREATE INDEX entities_sector_place ON entities (sector, place);
