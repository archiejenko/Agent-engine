-- Reverses 0008_outbound_cell_members (local and test use only).
DROP INDEX IF EXISTS cell_members_run;
DROP INDEX IF EXISTS cell_members_business;
DROP TABLE IF EXISTS cell_members;
