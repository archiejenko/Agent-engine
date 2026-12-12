-- Reverses 0009_outbound_us_contacts (local and test use only).
ALTER TABLE contacts DROP COLUMN provider_verified;
