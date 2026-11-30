-- Missions plan M0 (§2.5): one ordered feed of what each agent did, on which company, for which
-- mission, and why. Append-only, written by the graph interpreter and the playbook runner at node
-- start and end. `seq` is the cursor the live stream (/api/live) resumes from.
-- action and reasons are rendered from structured node output (never raw fetched text or raw model
-- reasoning): reasons is a JSON array of up to 3 {code, text} objects, written at step end only.
CREATE TABLE agent_actions (
  seq INTEGER PRIMARY KEY,
  action_id TEXT NOT NULL UNIQUE,
  at TEXT NOT NULL,
  run_id TEXT,
  graph_id TEXT,
  node_id TEXT,
  task_id TEXT,
  mission_id TEXT,
  mission_kind TEXT CHECK (mission_kind IN ('opportunity', 'experiment')),
  entity_id TEXT,
  step TEXT NOT NULL CHECK (step IN ('find', 'read', 'demo', 'contact_email', 'contact_letter', 'reply', 'close')),
  agent TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('start', 'end', 'fail')),
  action TEXT NOT NULL,
  reasons TEXT NOT NULL DEFAULT '[]',
  quote_ref TEXT,
  cost_gbp REAL NOT NULL DEFAULT 0,
  synthetic INTEGER NOT NULL DEFAULT 0,
  dry_run INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX agent_actions_at ON agent_actions (at);
CREATE INDEX agent_actions_mission ON agent_actions (mission_id, at);
CREATE INDEX agent_actions_entity ON agent_actions (entity_id, at);
CREATE INDEX agent_actions_node ON agent_actions (run_id, node_id, phase);
