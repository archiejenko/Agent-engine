-- Reverses 0041_outbound_cells (local and test use only).
DROP TABLE IF EXISTS cell_rejections;
DROP INDEX IF EXISTS plan_proposals_status;
DROP TABLE IF EXISTS plan_proposals;
DROP INDEX IF EXISTS market_cell_runs_cell;
DROP TABLE IF EXISTS market_cell_runs;
DROP INDEX IF EXISTS market_cells_market;
DROP TABLE IF EXISTS market_cells;
