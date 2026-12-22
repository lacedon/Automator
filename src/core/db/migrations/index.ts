// SQL lives in a TS module (not .sql files) so the Next.js server bundle carries it; versions apply in order.
import type { Database } from '../open';
import { normalizeAgentNames } from '../../agents/agentName';

type Migration = {
  version: number;
  sql: string;
  rebuildsTables?: boolean;
  // TypeScript step that runs inside the migration transaction before `sql`.
  before?: (db: Database) => void;
};

// Gives every Agent a valid, case-insensitively unique name (id order) and records each rename as an alias.
function normalizeAgentNamesStep(db: Database): void {
  const agents = db.prepare('SELECT id, name FROM agents ORDER BY id').all() as { id: number; name: string }[];
  const names = normalizeAgentNames(agents.map((agent) => agent.name));
  const update = db.prepare('UPDATE agents SET name = ? WHERE id = ?');
  const alias = db.prepare('INSERT INTO agent_renames (old_name, new_name, renamed_at) VALUES (?, ?, ?)');
  const held = new Set(names.map((name) => name.toLowerCase()));
  agents.forEach((agent, index) => {
    const next = names[index]!;
    if (next === agent.name) return;
    update.run(next, agent.id);
    // A name that a live Agent still holds (seeded or user duplicates) is ambiguous and never resolves through an
    // alias, so it is neither aliased nor logged.
    const old = agent.name.toLowerCase();
    if (old === next.toLowerCase() || held.has(old)) return;
    alias.run(agent.name, next, Date.now());
    console.info(`migration: renamed Agent #${agent.id} "${agent.name}" to "${next}"`);
  });
}

const agentOf = (table: string) => `(SELECT agents.name FROM agents WHERE agents.id = ${table}.agent_id)`;

// Copies `columns` from `table` into `${table}_new`, turning the agent_id column into the Agent name.
function copyWithAgentName(table: string, columns: string[]): string {
  const target = columns.map((c) => (c === 'agent_id' ? 'agent' : c)).join(', ');
  const source = columns.map((c) => (c === 'agent_id' ? agentOf(table) : c)).join(', ');
  return `INSERT INTO ${table}_new (${target}) SELECT ${source} FROM ${table};`;
}

const WATCH_COLUMNS = [
  'id',
  'kind',
  'target_url',
  'normalized_target',
  'repository',
  'title',
  'state',
  'instructions',
  'interval_ms',
  'model',
  'initial_review',
  'mr_source_branch',
  'cursor_json',
  'next_check_at',
  'check_failures',
  'needs_you_reason',
  'needs_you_since',
  'needs_you_run_id',
  'resolution_note',
  'closed_reason',
  'closed_at',
  'created_at',
  'updated_at',
  'agent_id',
  'owner_user_id',
  'precheck_instructions',
  'precheck_script',
  'precheck_output',
  'precheck_problem',
  'name',
  'last_check_skipped',
  'skipped_check_at',
];
const CHAT_COLUMNS = [
  'id',
  'mode',
  'repository',
  'provider',
  'model',
  'agent_id',
  'provider_session_id',
  'created_at',
  'last_activity_at',
  'close_requested_at',
  'closed_at',
  'process_state',
  'pid',
  'copy_path',
  'mcp_nonce',
  'question_text',
  'question_options_json',
  'question_source',
  'question_request_id',
  'question_run_id',
  'question_asked_at',
  'question_expires_at',
  'question_expired_at',
  'question_answer',
  'timer_fire_at',
  'timer_message',
  'timer_created_at',
];
const RUN_COLUMNS = [
  'id',
  'watch_id',
  'repository',
  'status',
  'trigger',
  'priority',
  'reason',
  'adhoc_prompt',
  'extra_instructions',
  'review_unresolved',
  'model',
  'queued_at',
  'started_at',
  'ended_at',
  'pid',
  'cancel_requested_at',
  'exit_code',
  'result_status',
  'outcome',
  'summary',
  'error_json',
  'interrupted',
  'cursor_candidate_json',
  'branch',
  'prompt_path',
  'transcript_path',
  'result_path',
  'ticket_key',
  'ticket_title',
  'session_id',
  'parent_run_id',
  'workflow_type',
  'provider',
  'agent_id',
  'owner_user_id',
  'isolation',
  'closed_at',
  'branched_from_run_id',
  'branch_context',
  'chat_session_id',
];

export const migrations: Migration[] = [
  {
    version: 1,
    sql: `CREATE TABLE watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('mr', 'jira', 'free')),
  target_url TEXT NOT NULL,
  normalized_target TEXT NOT NULL,
  repository TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'needs_you', 'closed')),
  instructions TEXT,
  interval_ms INTEGER,
  model TEXT,
  initial_review TEXT CHECK (initial_review IN ('baseline-only', 'unresolved')),
  mr_source_branch TEXT,
  cursor_json TEXT,
  next_check_at INTEGER,
  check_failures INTEGER NOT NULL DEFAULT 0,
  needs_you_reason TEXT,
  needs_you_since INTEGER,
  needs_you_run_id INTEGER,
  resolution_note TEXT,
  closed_reason TEXT CHECK (closed_reason IN ('merged', 'mr-closed', 'jira-done', 'user')),
  closed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX ux_watch_target ON watches(normalized_target, repository) WHERE state <> 'closed';

CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER REFERENCES watches(id) ON DELETE CASCADE,
  repository TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'finished')),
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'adhoc')),
  priority INTEGER NOT NULL CHECK (priority IN (0, 1)),
  reason TEXT NOT NULL,
  adhoc_prompt TEXT,
  extra_instructions TEXT,
  review_unresolved INTEGER NOT NULL DEFAULT 0 CHECK (review_unresolved IN (0, 1)),
  model TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  pid INTEGER,
  cancel_requested_at INTEGER,
  exit_code INTEGER,
  result_status TEXT CHECK (result_status IN ('success', 'error')),
  outcome TEXT CHECK (outcome IN ('nothing', 'acted', 'needs-you')),
  summary TEXT,
  error_json TEXT,
  interrupted TEXT CHECK (interrupted IN ('timeout', 'cancelled', 'worker-restart')),
  cursor_candidate_json TEXT,
  branch TEXT,
  prompt_path TEXT,
  transcript_path TEXT,
  result_path TEXT
);

CREATE UNIQUE INDEX ux_run_queued_per_watch ON runs(watch_id) WHERE status = 'queued';
CREATE UNIQUE INDEX ux_run_running ON runs(status) WHERE status = 'running';
CREATE INDEX ix_run_queue ON runs(status, priority, queued_at, id);

CREATE TABLE needs_you_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  teams_status TEXT NOT NULL CHECK (teams_status IN ('pending', 'sent', 'failed', 'disabled')),
  teams_error TEXT
);

CREATE INDEX ix_needs_you_events_watch ON needs_you_events(watch_id, id);

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE worker_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  pid INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);
`,
  },
  {
    version: 2,
    sql: `ALTER TABLE runs ADD COLUMN ticket_key TEXT;
ALTER TABLE runs ADD COLUMN ticket_title TEXT;
`,
  },
  {
    version: 3,
    sql: `ALTER TABLE runs ADD COLUMN session_id TEXT;
ALTER TABLE runs ADD COLUMN parent_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL;
CREATE INDEX ix_run_parent ON runs(parent_run_id);
`,
  },
  {
    version: 4,
    sql: `ALTER TABLE runs ADD COLUMN workflow_type TEXT NOT NULL DEFAULT 'free-adhoc'
  CHECK (workflow_type IN ('mr-watch', 'jira-watch', 'free-watch', 'ticket-adhoc', 'free-adhoc'));

UPDATE runs
SET workflow_type = CASE
  WHEN watch_id IS NOT NULL THEN (
    SELECT CASE kind
      WHEN 'mr' THEN 'mr-watch'
      WHEN 'jira' THEN 'jira-watch'
      WHEN 'free' THEN 'free-watch'
    END
    FROM watches
    WHERE watches.id = runs.watch_id
  )
  ELSE CASE WHEN ticket_key IS NOT NULL THEN 'ticket-adhoc' ELSE 'free-adhoc' END
END
WHERE parent_run_id IS NULL;

WITH RECURSIVE inherited(run_id, workflow_type) AS (
  SELECT id, workflow_type FROM runs WHERE parent_run_id IS NULL
  UNION
  SELECT child.id, inherited.workflow_type
  FROM runs AS child
  JOIN inherited ON child.parent_run_id = inherited.run_id
)
UPDATE runs
SET workflow_type = COALESCE((
    SELECT inherited.workflow_type
    FROM inherited
    WHERE inherited.run_id = runs.id
    LIMIT 1
  ), workflow_type)
WHERE parent_run_id IS NOT NULL;

CREATE TABLE agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_type TEXT NOT NULL CHECK (workflow_type IN ('mr-watch', 'jira-watch', 'free-watch', 'ticket-adhoc', 'free-adhoc')),
  name TEXT NOT NULL,
  instructions TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE agent_assignments (
  repository TEXT,
  workflow_type TEXT NOT NULL CHECK (workflow_type IN ('mr-watch', 'jira-watch', 'free-watch', 'ticket-adhoc', 'free-adhoc')),
  agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX ux_agent_assignment_default
  ON agent_assignments(workflow_type) WHERE repository IS NULL;
CREATE UNIQUE INDEX ux_agent_assignment_repository
  ON agent_assignments(repository, workflow_type) WHERE repository IS NOT NULL;

CREATE TABLE operation_templates (
  workflow_type TEXT PRIMARY KEY CHECK (workflow_type IN ('mr-watch', 'jira-watch', 'free-watch', 'ticket-adhoc', 'free-adhoc')),
  instructions TEXT NOT NULL
);

WITH workflows(workflow_type) AS (
  VALUES ('mr-watch'), ('jira-watch'), ('free-watch'), ('ticket-adhoc'), ('free-adhoc')
)
INSERT INTO agents (workflow_type, name, instructions, created_at, updated_at)
SELECT workflow_type, 'Default', '', CAST(strftime('%s', 'now') AS INTEGER) * 1000,
       CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM workflows;

INSERT INTO agent_assignments (repository, workflow_type, agent_id)
SELECT NULL, workflow_type, id FROM agents;
`,
  },
  {
    version: 5,
    sql: `ALTER TABLE agents DROP COLUMN workflow_type;
`,
  },
  {
    version: 6,
    sql: `CREATE TABLE projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE project_repositories (
  repository TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE
);

CREATE INDEX ix_project_repositories_project ON project_repositories(project_id);
`,
  },
  {
    version: 7,
    sql: `CREATE TABLE repositories (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  folder TEXT NOT NULL,
  gitlab TEXT,
  github TEXT,
  jira TEXT,
  validate_json TEXT NOT NULL
);
`,
  },
  {
    version: 8,
    sql: `ALTER TABLE runs ADD COLUMN provider TEXT NOT NULL DEFAULT 'copilot'
  CHECK (provider IN ('copilot', 'claude-code', 'codex', 'opencode'));
`,
  },
  {
    version: 9,
    sql: `ALTER TABLE watches ADD COLUMN agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL;
`,
  },
  {
    version: 10,
    sql: `ALTER TABLE projects ADD COLUMN prompt_addition TEXT NOT NULL DEFAULT '';
ALTER TABLE repositories ADD COLUMN prompt_addition TEXT NOT NULL DEFAULT '';
`,
  },
  {
    version: 11,
    sql: `ALTER TABLE agents ADD COLUMN allow_all_tools INTEGER NOT NULL DEFAULT 1;
ALTER TABLE agents ADD COLUMN allowed_tools TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agents ADD COLUMN blocked_tools TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    version: 12,
    sql: `ALTER TABLE projects ADD COLUMN config_overrides TEXT NOT NULL DEFAULT '{}';
`,
  },
  {
    version: 13,
    sql: `CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX ix_sessions_user ON sessions(user_id);
`,
  },
  {
    version: 14,
    sql: `CREATE TABLE roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE
);

CREATE TABLE role_permissions (
  role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission TEXT NOT NULL CHECK (permission IN ('read', 'write')),
  PRIMARY KEY (role_id, permission)
);

CREATE TABLE role_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX ux_role_assignments ON role_assignments(user_id, role_id, COALESCE(project_id, 0));
`,
  },
  {
    version: 15,
    sql: `ALTER TABLE watches ADD COLUMN owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;

CREATE TRIGGER watches_default_owner AFTER INSERT ON watches WHEN NEW.owner_user_id IS NULL
BEGIN
  UPDATE watches SET owner_user_id = (
    SELECT id FROM users ORDER BY username = 'admin' COLLATE NOCASE DESC, id LIMIT 1
  ) WHERE id = NEW.id;
END;

CREATE TRIGGER runs_default_owner AFTER INSERT ON runs WHEN NEW.owner_user_id IS NULL
BEGIN
  UPDATE runs SET owner_user_id = COALESCE(
    (SELECT owner_user_id FROM watches WHERE id = NEW.watch_id),
    (SELECT id FROM users ORDER BY username = 'admin' COLLATE NOCASE DESC, id LIMIT 1)
  ) WHERE id = NEW.id;
END;
`,
  },
  {
    version: 16,
    sql: `CREATE TABLE api_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_used_at INTEGER
);
CREATE INDEX idx_api_tokens_user ON api_tokens(user_id);
`,
  },
  {
    version: 17,
    sql: `CREATE TABLE user_credentials (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, name)
);
`,
  },
  {
    version: 18,
    sql: `DROP INDEX ux_run_running;
ALTER TABLE runs ADD COLUMN isolation TEXT NOT NULL DEFAULT 'shared' CHECK (isolation IN ('shared', 'copy'));
`,
  },
  {
    version: 19,
    sql: `ALTER TABLE runs ADD COLUMN closed_at INTEGER;
`,
  },
  {
    version: 20,
    sql: `ALTER TABLE watches ADD COLUMN precheck_instructions TEXT;
ALTER TABLE watches ADD COLUMN precheck_script TEXT;
ALTER TABLE watches ADD COLUMN precheck_output TEXT;
ALTER TABLE watches ADD COLUMN precheck_problem TEXT;
`,
  },
  {
    version: 21,
    sql: `ALTER TABLE watches ADD COLUMN name TEXT;
`,
  },
  {
    version: 22,
    sql: `CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE user_settings (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);
`,
  },
  {
    version: 23,
    sql: `ALTER TABLE runs ADD COLUMN branched_from_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN branch_context TEXT;
`,
  },
  {
    version: 24,
    sql: `UPDATE projects
SET config_overrides = json_remove(json_set(config_overrides, '$."providers/copilot/bin"', json_extract(config_overrides, '$."copilotBin"')), '$."copilotBin"')
WHERE CASE WHEN json_valid(config_overrides) THEN json_type(config_overrides, '$."copilotBin"') = 'text' ELSE 0 END;
UPDATE projects
SET config_overrides = json_remove(json_set(config_overrides, '$."providers/copilot/defaultModel"', json_extract(config_overrides, '$."runs/defaultModel"')), '$."runs/defaultModel"')
WHERE CASE WHEN json_valid(config_overrides) THEN json_type(config_overrides, '$."runs/defaultModel"') = 'text' ELSE 0 END;
UPDATE projects
SET config_overrides = json_remove(json_set(config_overrides, '$."providers/copilot/models"', json_extract(config_overrides, '$."runs/models"')), '$."runs/models"')
WHERE CASE WHEN json_valid(config_overrides) THEN json_type(config_overrides, '$."runs/models"') = 'text' ELSE 0 END;
`,
  },
  {
    version: 25,
    sql: `ALTER TABLE watches ADD COLUMN last_check_skipped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE watches ADD COLUMN skipped_check_at INTEGER;
`,
  },
  {
    version: 26,
    // SQLite cannot alter a column CHECK in place, so runs is rebuilt (the runner turns foreign keys off for this).
    rebuildsTables: true,
    sql: `CREATE TABLE runs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER REFERENCES watches(id) ON DELETE CASCADE,
  repository TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'finished')),
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'adhoc')),
  priority INTEGER NOT NULL CHECK (priority IN (0, 1)),
  reason TEXT NOT NULL,
  adhoc_prompt TEXT,
  extra_instructions TEXT,
  review_unresolved INTEGER NOT NULL DEFAULT 0 CHECK (review_unresolved IN (0, 1)),
  model TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  pid INTEGER,
  cancel_requested_at INTEGER,
  exit_code INTEGER,
  result_status TEXT CHECK (result_status IN ('success', 'error')),
  outcome TEXT CHECK (outcome IN ('nothing', 'acted', 'needs-you')),
  summary TEXT,
  error_json TEXT,
  interrupted TEXT CHECK (interrupted IN ('timeout', 'cancelled', 'worker-restart')),
  cursor_candidate_json TEXT,
  branch TEXT,
  prompt_path TEXT,
  transcript_path TEXT,
  result_path TEXT,
  ticket_key TEXT,
  ticket_title TEXT,
  session_id TEXT,
  parent_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  workflow_type TEXT NOT NULL DEFAULT 'free-adhoc'
    CHECK (workflow_type IN ('mr-watch', 'jira-watch', 'free-watch', 'ticket-adhoc', 'free-adhoc')),
  provider TEXT NOT NULL DEFAULT 'copilot'
    CHECK (provider IN ('copilot', 'claude-code', 'codex', 'opencode', 'pi')),
  agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  isolation TEXT NOT NULL DEFAULT 'shared' CHECK (isolation IN ('shared', 'copy')),
  closed_at INTEGER,
  branched_from_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  branch_context TEXT
);
INSERT INTO runs_new (id, watch_id, repository, status, trigger, priority, reason, adhoc_prompt, extra_instructions, review_unresolved, model, queued_at, started_at, ended_at, pid, cancel_requested_at, exit_code, result_status, outcome, summary, error_json, interrupted, cursor_candidate_json, branch, prompt_path, transcript_path, result_path, ticket_key, ticket_title, session_id, parent_run_id, workflow_type, provider, agent_id, owner_user_id, isolation, closed_at, branched_from_run_id, branch_context)
  SELECT id, watch_id, repository, status, trigger, priority, reason, adhoc_prompt, extra_instructions, review_unresolved, model, queued_at, started_at, ended_at, pid, cancel_requested_at, exit_code, result_status, outcome, summary, error_json, interrupted, cursor_candidate_json, branch, prompt_path, transcript_path, result_path, ticket_key, ticket_title, session_id, parent_run_id, workflow_type, provider, agent_id, owner_user_id, isolation, closed_at, branched_from_run_id, branch_context FROM runs;
DELETE FROM sqlite_sequence WHERE name = 'runs_new';
INSERT INTO sqlite_sequence (name, seq) SELECT 'runs_new', seq FROM sqlite_sequence WHERE name = 'runs';
DROP TABLE runs;
ALTER TABLE runs_new RENAME TO runs;
CREATE UNIQUE INDEX ux_run_queued_per_watch ON runs(watch_id) WHERE status = 'queued';
CREATE INDEX ix_run_queue ON runs(status, priority, queued_at, id);
CREATE INDEX ix_run_parent ON runs(parent_run_id);
CREATE TRIGGER runs_default_owner AFTER INSERT ON runs WHEN NEW.owner_user_id IS NULL
BEGIN
  UPDATE runs SET owner_user_id = COALESCE(
    (SELECT owner_user_id FROM watches WHERE id = NEW.watch_id),
    (SELECT id FROM users ORDER BY username = 'admin' COLLATE NOCASE DESC, id LIMIT 1)
  ) WHERE id = NEW.id;
END;
`,
  },
  {
    version: 27,
    sql: `CREATE TABLE chat_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Only 'interactive' rows are written: a Run with chat_session_id IS NULL is a Follow-up Chat Run.
  mode TEXT NOT NULL CHECK (mode IN ('follow-up', 'interactive')),
  repository TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('copilot', 'claude-code', 'codex', 'opencode', 'pi')),
  model TEXT NOT NULL,
  agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL,
  provider_session_id TEXT,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  close_requested_at INTEGER,
  closed_at INTEGER
);
ALTER TABLE runs ADD COLUMN chat_session_id INTEGER REFERENCES chat_sessions(id);
CREATE INDEX ix_run_chat_session ON runs(chat_session_id);
`,
  },
  {
    version: 28,
    // Rebuilds runs to widen the trigger and outcome CHECKs (SQLite cannot alter them in place) and keep chat_session_id.
    rebuildsTables: true,
    sql: `CREATE TABLE runs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER REFERENCES watches(id) ON DELETE CASCADE,
  repository TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'finished')),
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'adhoc', 'answer', 'timer', 'agent')),
  priority INTEGER NOT NULL CHECK (priority IN (0, 1)),
  reason TEXT NOT NULL,
  adhoc_prompt TEXT,
  extra_instructions TEXT,
  review_unresolved INTEGER NOT NULL DEFAULT 0 CHECK (review_unresolved IN (0, 1)),
  model TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  pid INTEGER,
  cancel_requested_at INTEGER,
  exit_code INTEGER,
  result_status TEXT CHECK (result_status IN ('success', 'error')),
  outcome TEXT CHECK (outcome IN ('nothing', 'acted', 'needs-you', 'done')),
  summary TEXT,
  error_json TEXT,
  interrupted TEXT CHECK (interrupted IN ('timeout', 'cancelled', 'worker-restart')),
  cursor_candidate_json TEXT,
  branch TEXT,
  prompt_path TEXT,
  transcript_path TEXT,
  result_path TEXT,
  ticket_key TEXT,
  ticket_title TEXT,
  session_id TEXT,
  parent_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  workflow_type TEXT NOT NULL DEFAULT 'free-adhoc'
    CHECK (workflow_type IN ('mr-watch', 'jira-watch', 'free-watch', 'ticket-adhoc', 'free-adhoc')),
  provider TEXT NOT NULL DEFAULT 'copilot'
    CHECK (provider IN ('copilot', 'claude-code', 'codex', 'opencode', 'pi')),
  agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  isolation TEXT NOT NULL DEFAULT 'shared' CHECK (isolation IN ('shared', 'copy')),
  closed_at INTEGER,
  branched_from_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  branch_context TEXT,
  chat_session_id INTEGER REFERENCES chat_sessions(id)
);
INSERT INTO runs_new (id, watch_id, repository, status, trigger, priority, reason, adhoc_prompt, extra_instructions, review_unresolved, model, queued_at, started_at, ended_at, pid, cancel_requested_at, exit_code, result_status, outcome, summary, error_json, interrupted, cursor_candidate_json, branch, prompt_path, transcript_path, result_path, ticket_key, ticket_title, session_id, parent_run_id, workflow_type, provider, agent_id, owner_user_id, isolation, closed_at, branched_from_run_id, branch_context, chat_session_id)
  SELECT id, watch_id, repository, status, trigger, priority, reason, adhoc_prompt, extra_instructions, review_unresolved, model, queued_at, started_at, ended_at, pid, cancel_requested_at, exit_code, result_status, outcome, summary, error_json, interrupted, cursor_candidate_json, branch, prompt_path, transcript_path, result_path, ticket_key, ticket_title, session_id, parent_run_id, workflow_type, provider, agent_id, owner_user_id, isolation, closed_at, branched_from_run_id, branch_context, chat_session_id FROM runs;
DELETE FROM sqlite_sequence WHERE name = 'runs_new';
INSERT INTO sqlite_sequence (name, seq) SELECT 'runs_new', seq FROM sqlite_sequence WHERE name = 'runs';
DROP TABLE runs;
ALTER TABLE runs_new RENAME TO runs;
CREATE UNIQUE INDEX ux_run_queued_per_watch ON runs(watch_id) WHERE status = 'queued';
CREATE INDEX ix_run_queue ON runs(status, priority, queued_at, id);
CREATE INDEX ix_run_parent ON runs(parent_run_id);
CREATE INDEX ix_run_chat_session ON runs(chat_session_id);
CREATE TRIGGER runs_default_owner AFTER INSERT ON runs WHEN NEW.owner_user_id IS NULL
BEGIN
  UPDATE runs SET owner_user_id = COALESCE(
    (SELECT owner_user_id FROM watches WHERE id = NEW.watch_id),
    (SELECT id FROM users ORDER BY username = 'admin' COLLATE NOCASE DESC, id LIMIT 1)
  ) WHERE id = NEW.id;
END;
ALTER TABLE chat_sessions ADD COLUMN process_state TEXT NOT NULL DEFAULT 'stopped' CHECK (process_state IN ('stopped', 'starting', 'idle', 'busy'));
ALTER TABLE chat_sessions ADD COLUMN pid INTEGER;
ALTER TABLE chat_sessions ADD COLUMN copy_path TEXT;
`,
  },
  {
    version: 29,
    sql: `ALTER TABLE chat_sessions ADD COLUMN mcp_nonce TEXT;
ALTER TABLE chat_sessions ADD COLUMN question_text TEXT;
ALTER TABLE chat_sessions ADD COLUMN question_options_json TEXT;
ALTER TABLE chat_sessions ADD COLUMN question_source TEXT CHECK (question_source IN ('automator', 'native'));
ALTER TABLE chat_sessions ADD COLUMN question_request_id TEXT;
ALTER TABLE chat_sessions ADD COLUMN question_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL;
ALTER TABLE chat_sessions ADD COLUMN question_asked_at INTEGER;
ALTER TABLE chat_sessions ADD COLUMN question_expires_at INTEGER;
ALTER TABLE chat_sessions ADD COLUMN question_expired_at INTEGER;
ALTER TABLE chat_sessions ADD COLUMN question_answer TEXT;
`,
  },
  {
    version: 30,
    sql: `ALTER TABLE chat_sessions ADD COLUMN timer_fire_at INTEGER;
ALTER TABLE chat_sessions ADD COLUMN timer_message TEXT;
ALTER TABLE chat_sessions ADD COLUMN timer_created_at INTEGER;
CREATE INDEX ix_chat_sessions_timer ON chat_sessions(timer_fire_at) WHERE timer_fire_at IS NOT NULL AND closed_at IS NULL;
`,
  },
  {
    version: 31,
    sql: `CREATE TABLE telegram_links (
  telegram_user_id INTEGER PRIMARY KEY,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_fingerprint TEXT NOT NULL,
  linked_at INTEGER NOT NULL
);
CREATE INDEX ix_telegram_links_user ON telegram_links(user_id);
CREATE TABLE telegram_chat_state (
  chat_id INTEGER PRIMARY KEY,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  current_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  wizard_json TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE telegram_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE telegram_push_log (
  kind TEXT NOT NULL CHECK (kind IN ('needs_you', 'chat_finished', 'run_failed')),
  ref_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (kind, ref_id, chat_id)
);
`,
  },
  {
    version: 32,
    sql: `ALTER TABLE agents ADD COLUMN description TEXT NOT NULL DEFAULT '';
CREATE TABLE agent_renames (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  old_name TEXT NOT NULL COLLATE NOCASE,
  new_name TEXT NOT NULL COLLATE NOCASE,
  renamed_at INTEGER NOT NULL
);
CREATE INDEX ix_agent_renames_old ON agent_renames(old_name);
`,
  },
  {
    version: 33,
    // Agents are referenced by name (a DB Agent today, a file Agent later), so the references lose their foreign keys.
    // Rebuilds watches, chat_sessions, runs and agent_assignments to replace agent_id with the agent name.
    rebuildsTables: true,
    before: normalizeAgentNamesStep,
    sql: `DROP TRIGGER runs_default_owner;
-- In-flight Telegram wizards remember an Agent id; they start over.
UPDATE telegram_chat_state SET wizard_json = NULL;
CREATE UNIQUE INDEX ux_agents_name ON agents(name COLLATE NOCASE);

CREATE TABLE watches_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('mr', 'jira', 'free')),
  target_url TEXT NOT NULL,
  normalized_target TEXT NOT NULL,
  repository TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'needs_you', 'closed')),
  instructions TEXT,
  interval_ms INTEGER,
  model TEXT,
  initial_review TEXT CHECK (initial_review IN ('baseline-only', 'unresolved')),
  mr_source_branch TEXT,
  cursor_json TEXT,
  next_check_at INTEGER,
  check_failures INTEGER NOT NULL DEFAULT 0,
  needs_you_reason TEXT,
  needs_you_since INTEGER,
  needs_you_run_id INTEGER,
  resolution_note TEXT,
  closed_reason TEXT CHECK (closed_reason IN ('merged', 'mr-closed', 'jira-done', 'user')),
  closed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  agent TEXT,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  precheck_instructions TEXT,
  precheck_script TEXT,
  precheck_output TEXT,
  precheck_problem TEXT,
  name TEXT,
  last_check_skipped INTEGER NOT NULL DEFAULT 0,
  skipped_check_at INTEGER
);
${copyWithAgentName('watches', WATCH_COLUMNS)}
DELETE FROM sqlite_sequence WHERE name = 'watches_new';
INSERT INTO sqlite_sequence (name, seq) SELECT 'watches_new', seq FROM sqlite_sequence WHERE name = 'watches';
DROP TABLE watches;
ALTER TABLE watches_new RENAME TO watches;
CREATE UNIQUE INDEX ux_watch_target ON watches(normalized_target, repository) WHERE state <> 'closed';
CREATE TRIGGER watches_default_owner AFTER INSERT ON watches WHEN NEW.owner_user_id IS NULL
BEGIN
  UPDATE watches SET owner_user_id = (
    SELECT id FROM users ORDER BY username = 'admin' COLLATE NOCASE DESC, id LIMIT 1
  ) WHERE id = NEW.id;
END;

CREATE TABLE chat_sessions_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Only 'interactive' rows are written: a Run with chat_session_id IS NULL is a Follow-up Chat Run.
  mode TEXT NOT NULL CHECK (mode IN ('follow-up', 'interactive')),
  repository TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('copilot', 'claude-code', 'codex', 'opencode', 'pi')),
  model TEXT NOT NULL,
  agent TEXT,
  provider_session_id TEXT,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  close_requested_at INTEGER,
  closed_at INTEGER,
  process_state TEXT NOT NULL DEFAULT 'stopped' CHECK (process_state IN ('stopped', 'starting', 'idle', 'busy')),
  pid INTEGER,
  copy_path TEXT,
  mcp_nonce TEXT,
  question_text TEXT,
  question_options_json TEXT,
  question_source TEXT CHECK (question_source IN ('automator', 'native')),
  question_request_id TEXT,
  question_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  question_asked_at INTEGER,
  question_expires_at INTEGER,
  question_expired_at INTEGER,
  question_answer TEXT,
  timer_fire_at INTEGER,
  timer_message TEXT,
  timer_created_at INTEGER
);
${copyWithAgentName('chat_sessions', CHAT_COLUMNS)}
DELETE FROM sqlite_sequence WHERE name = 'chat_sessions_new';
INSERT INTO sqlite_sequence (name, seq) SELECT 'chat_sessions_new', seq FROM sqlite_sequence WHERE name = 'chat_sessions';
DROP TABLE chat_sessions;
ALTER TABLE chat_sessions_new RENAME TO chat_sessions;
CREATE INDEX ix_chat_sessions_timer ON chat_sessions(timer_fire_at) WHERE timer_fire_at IS NOT NULL AND closed_at IS NULL;

CREATE TABLE runs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER REFERENCES watches(id) ON DELETE CASCADE,
  repository TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'finished')),
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'adhoc', 'answer', 'timer', 'agent')),
  priority INTEGER NOT NULL CHECK (priority IN (0, 1)),
  reason TEXT NOT NULL,
  adhoc_prompt TEXT,
  extra_instructions TEXT,
  review_unresolved INTEGER NOT NULL DEFAULT 0 CHECK (review_unresolved IN (0, 1)),
  model TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  pid INTEGER,
  cancel_requested_at INTEGER,
  exit_code INTEGER,
  result_status TEXT CHECK (result_status IN ('success', 'error')),
  outcome TEXT CHECK (outcome IN ('nothing', 'acted', 'needs-you', 'done')),
  summary TEXT,
  error_json TEXT,
  interrupted TEXT CHECK (interrupted IN ('timeout', 'cancelled', 'worker-restart')),
  cursor_candidate_json TEXT,
  branch TEXT,
  prompt_path TEXT,
  transcript_path TEXT,
  result_path TEXT,
  ticket_key TEXT,
  ticket_title TEXT,
  session_id TEXT,
  parent_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  workflow_type TEXT NOT NULL DEFAULT 'free-adhoc'
    CHECK (workflow_type IN ('mr-watch', 'jira-watch', 'free-watch', 'ticket-adhoc', 'free-adhoc')),
  provider TEXT NOT NULL DEFAULT 'copilot'
    CHECK (provider IN ('copilot', 'claude-code', 'codex', 'opencode', 'pi')),
  agent TEXT,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  isolation TEXT NOT NULL DEFAULT 'shared' CHECK (isolation IN ('shared', 'copy')),
  closed_at INTEGER,
  branched_from_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  branch_context TEXT,
  chat_session_id INTEGER REFERENCES chat_sessions(id)
);
${copyWithAgentName('runs', RUN_COLUMNS)}
DELETE FROM sqlite_sequence WHERE name = 'runs_new';
INSERT INTO sqlite_sequence (name, seq) SELECT 'runs_new', seq FROM sqlite_sequence WHERE name = 'runs';
DROP TABLE runs;
ALTER TABLE runs_new RENAME TO runs;
CREATE UNIQUE INDEX ux_run_queued_per_watch ON runs(watch_id) WHERE status = 'queued';
CREATE INDEX ix_run_queue ON runs(status, priority, queued_at, id);
CREATE INDEX ix_run_parent ON runs(parent_run_id);
CREATE INDEX ix_run_chat_session ON runs(chat_session_id);
CREATE TRIGGER runs_default_owner AFTER INSERT ON runs WHEN NEW.owner_user_id IS NULL
BEGIN
  UPDATE runs SET owner_user_id = COALESCE(
    (SELECT owner_user_id FROM watches WHERE id = NEW.watch_id),
    (SELECT id FROM users ORDER BY username = 'admin' COLLATE NOCASE DESC, id LIMIT 1)
  ) WHERE id = NEW.id;
END;

CREATE TABLE agent_assignments_new (
  repository TEXT,
  workflow_type TEXT NOT NULL CHECK (workflow_type IN ('mr-watch', 'jira-watch', 'free-watch', 'ticket-adhoc', 'free-adhoc')),
  agent TEXT
);
INSERT INTO agent_assignments_new (repository, workflow_type, agent)
  SELECT repository, workflow_type, ${agentOf('agent_assignments')} FROM agent_assignments ORDER BY rowid;
DROP TABLE agent_assignments;
ALTER TABLE agent_assignments_new RENAME TO agent_assignments;
CREATE UNIQUE INDEX ux_agent_assignment_default
  ON agent_assignments(workflow_type) WHERE repository IS NULL;
CREATE UNIQUE INDEX ux_agent_assignment_repository
  ON agent_assignments(repository, workflow_type) WHERE repository IS NOT NULL;
`,
  },
  {
    version: 34,
    // A Run records which Agent it resolved to (name, source and content hash) at start, since file Agents can change.
    sql: `ALTER TABLE runs ADD COLUMN resolved_agent TEXT;
ALTER TABLE runs ADD COLUMN agent_source TEXT CHECK (agent_source IN ('db', 'file'));
ALTER TABLE runs ADD COLUMN agent_hash TEXT;
`,
  },
  {
    version: 35,
    // What the sub-agent materializer reported for a Run (exposed, withheld, warnings, notes), as JSON.
    sql: `ALTER TABLE runs ADD COLUMN sub_agents_json TEXT;
`,
  },
];
