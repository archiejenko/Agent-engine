-- Down for 0035_effect_untrusted: drop the column (SQLite 3.35+ / D1 support DROP COLUMN).
ALTER TABLE external_effects DROP COLUMN untrusted;
