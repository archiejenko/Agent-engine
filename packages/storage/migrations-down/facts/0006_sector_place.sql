-- Reverses 0006_sector_place (local and test use only).
DROP INDEX businesses_market_sector_place;
ALTER TABLE businesses DROP COLUMN place_approximate;
ALTER TABLE businesses DROP COLUMN place_source;
ALTER TABLE businesses DROP COLUMN place_code;
ALTER TABLE businesses DROP COLUMN place_kind;
ALTER TABLE businesses DROP COLUMN place;
ALTER TABLE businesses DROP COLUMN sector_map_version;
ALTER TABLE businesses DROP COLUMN sector_lane;
ALTER TABLE businesses DROP COLUMN sector_source;
ALTER TABLE businesses DROP COLUMN sector;
