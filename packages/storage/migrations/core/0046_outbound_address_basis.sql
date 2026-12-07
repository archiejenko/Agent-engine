-- Decisions D10 (Archie, 2026-12-07): every outbound touch records WHY its address may be written to:
-- `business_controlled_domain` (the business's website, or the domain of an email/website it publishes on
-- its own Maps/Facebook listing) or `business_published_address` (a US business's own published free-mail
-- address), and the provenance of that domain or listing as JSON {domain, source, field, fetched_at}.
-- Null on older touches. The legal basis (`basis`) is unchanged.
ALTER TABLE touches ADD COLUMN address_basis TEXT CHECK (address_basis IS NULL OR address_basis IN ('business_controlled_domain', 'business_published_address'));
ALTER TABLE touches ADD COLUMN domain_provenance TEXT;
