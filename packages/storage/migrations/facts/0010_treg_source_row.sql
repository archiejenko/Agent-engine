-- Go-live (Archie, 2026-12-12): production's source registry is never synced from sources.json outside a
-- gate, so the Maps source had no row and could never be connected. This seeds exactly that row, NOT
-- connected: Archie connects it on Controls → Sources (typed confirmation), and the Phase 8 preflight reads
-- it. The values are sources.json's `treg_local_business` entry; config_hash is the registry's own
-- configVersion of it (a test pins both). INSERT OR IGNORE: a row a sync already wrote is kept as it is.
INSERT OR IGNORE INTO sources (
  source_id, name, market, region, kind, tier, lane, retention, cost_model, freshness_target_h,
  reliability, health, schema_hash, connected, connected_at, connected_for, terms_url, terms_checked_at,
  used_by, config_hash, updated_at, retain_days
) VALUES (
  'treg_local_business', 'MapsData Google Maps business listings (via treg)', 'UK', NULL, 'vendor', 4,
  'paid_own_use', 'full', '{"kind":"per_record","gbp":0.0015,"assumed":false}', 720,
  NULL, 'ok', NULL, 0, NULL, NULL, 'https://mapsdata.ai/terms', '2026-12-05',
  '[]', '5c7778008f9c', '2026-12-12T00:00:00.000Z', 365
);
