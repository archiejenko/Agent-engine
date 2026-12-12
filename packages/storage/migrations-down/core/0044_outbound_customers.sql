-- Reverses 0044_outbound_customers (local and test use only).
DROP INDEX IF EXISTS candidate_icps_status;
DROP TABLE IF EXISTS candidate_icps;
DROP TABLE IF EXISTS cross_sell_log;
