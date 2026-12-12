-- Decision D12 (Archie, 2026-12-07): a US named contact from a people finder is emailed only when the
-- finder says it checked the mailbox (treg's routed `output.verified`), its confidence (already stored, now
-- the provider's own 0..1 score) is at or above the pack's threshold, NeverBounce says valid and its
-- provenance is recorded. 1 = the finder checked it, 0 = it didn't (pattern-guessed), NULL = not a finder
-- result or not said. Older rows stay NULL, so they are refused (unknown means no).
ALTER TABLE contacts ADD COLUMN provider_verified INTEGER CHECK (provider_verified IS NULL OR provider_verified IN (0, 1));
