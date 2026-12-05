DROP INDEX IF EXISTS offer_links_business;
ALTER TABLE offer_links DROP COLUMN revoked_at;
ALTER TABLE offer_links DROP COLUMN used_at;
