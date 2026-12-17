DROP TRIGGER IF EXISTS dept_run_steps_no_delete;
DROP TRIGGER IF EXISTS dept_run_steps_no_update;
DROP TABLE IF EXISTS dept_run_steps;
DROP INDEX IF EXISTS dept_runs_department;
DROP TABLE IF EXISTS dept_runs;
DROP INDEX IF EXISTS events_run;
DROP INDEX IF EXISTS events_pending;
DROP TABLE IF EXISTS events;
