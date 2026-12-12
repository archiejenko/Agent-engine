-- Reverses 0040_outbound_offers (local and test use only).
ALTER TABLE segments DROP COLUMN label;
ALTER TABLE segments DROP COLUMN offer_research_id;
DROP INDEX IF EXISTS offer_research_url;
DROP TABLE IF EXISTS offer_research;
DROP TABLE IF EXISTS offers;
