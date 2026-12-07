-- Reverses 0046_outbound_address_basis (local and test use only).
ALTER TABLE touches DROP COLUMN domain_provenance;
ALTER TABLE touches DROP COLUMN address_basis;
