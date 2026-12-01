-- Integrations I1 (2026-12-01): an external call's result keeps its "untrusted" mark. When rule 17 hands
-- back an earlier attempt's result (a retried or resumed step), it comes back marked exactly as the first
-- call was, so an outside response (an x402 body, a GitHub result) never turns trusted on replay.
-- Additive: old rows are 0 (every external tool before this returned trusted results).
ALTER TABLE external_effects ADD COLUMN untrusted INTEGER NOT NULL DEFAULT 0;
