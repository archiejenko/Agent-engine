-- Reverses 0006_sector_place (local and test use only).
DROP INDEX entities_sector_place;
ALTER TABLE entities DROP COLUMN place_source;
ALTER TABLE entities DROP COLUMN sector_map_version;
ALTER TABLE entities DROP COLUMN place_kind;
ALTER TABLE entities DROP COLUMN place;
ALTER TABLE entities DROP COLUMN sector;
