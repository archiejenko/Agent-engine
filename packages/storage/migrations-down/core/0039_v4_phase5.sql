DROP INDEX IF EXISTS node_autonomy_events_node;
DROP TABLE IF EXISTS node_autonomy_events;
DROP TABLE IF EXISTS node_autonomy;
DROP TABLE IF EXISTS allocation_runs;
ALTER TABLE touches DROP COLUMN arm_policy;
DROP INDEX IF EXISTS cost_events_opportunity;
