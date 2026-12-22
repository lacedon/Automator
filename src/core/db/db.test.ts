import BetterSqlite3 from 'better-sqlite3';
import type { Database } from './open';
import { afterEach, describe, expect, test } from 'vitest';
import { tempDb } from '../../../test/helpers/db';
import { migrate } from './migrate';
import { migrations } from './migrations';
import { toChatSession, toNeedsYouEvent, toRun, toWatch } from './rows';

const cleanups: (() => void)[] = [];
const workflowTypes = ['mr-watch', 'jira-watch', 'free-watch', 'ticket-adhoc', 'free-adhoc'] as const;

function setup(): Database {
  const t = tempDb();
  cleanups.push(t.cleanup);
  return t.db;
}

function setupVersion3(): Database {
  const db = new BetterSqlite3(':memory:');
  db.pragma('foreign_keys = ON');
  for (const { version, sql } of migrations.filter(({ version }) => version <= 3)) {
    db.exec(sql);
    db.pragma(`user_version = ${version}`);
  }
  cleanups.push(() => db.close());
  return db;
}

function setupVersion4(): Database {
  const db = new BetterSqlite3(':memory:');
  db.pragma('foreign_keys = ON');
  for (const { version, sql } of migrations.filter(({ version }) => version <= 4)) {
    db.exec(sql);
    db.pragma(`user_version = ${version}`);
  }
  cleanups.push(() => db.close());
  return db;
}

function setupVersion6(): Database {
  const db = new BetterSqlite3(':memory:');
  db.pragma('foreign_keys = ON');
  for (const { version, sql } of migrations.filter(({ version }) => version <= 6)) {
    db.exec(sql);
    db.pragma(`user_version = ${version}`);
  }
  cleanups.push(() => db.close());
  return db;
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const T = Date.parse('2026-10-21T10:00:00');

function insertWatch(db: Database, state = 'active', target = 'gitlab:gitlab.example.com/g/p!1'): number {
  const info = db
    .prepare(
      `INSERT INTO watches (kind, target_url, normalized_target, repository, title, state, created_at, updated_at)
       VALUES ('mr', 'https://gitlab.example.com/g/p/-/merge_requests/1', ?, 'pages', 'Title', ?, ?, ?)`,
    )
    .run(target, state, T, T);
  return Number(info.lastInsertRowid);
}

function insertRun(db: Database, watchId: number | null, status: string): number {
  const info = db
    .prepare(
      `INSERT INTO runs (watch_id, repository, status, trigger, priority, reason, model, queued_at)
       VALUES (?, 'pages', ?, 'schedule', 1, 'new comment', 'm', ?)`,
    )
    .run(watchId, status, T);
  return Number(info.lastInsertRowid);
}

function insertLegacyRun(db: Database, input: { watchId?: number; ticketKey?: string; parentRunId?: number }): number {
  const info = db
    .prepare(
      `INSERT INTO runs (watch_id, repository, status, trigger, priority, reason, ticket_key, parent_run_id, model, queued_at)
       VALUES (?, 'pages', 'finished', ?, 0, 'old run', ?, ?, 'm', ?)`,
    )
    .run(
      input.watchId ?? null,
      input.watchId === undefined ? 'adhoc' : 'schedule',
      input.ticketKey ?? null,
      input.parentRunId ?? null,
      T,
    );
  return Number(info.lastInsertRowid);
}

function constraintCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

describe('db', () => {
  test('migration 24 renames legacy Copilot Project overrides', () => {
    const db = new BetterSqlite3(':memory:');
    for (const { sql } of migrations.filter(({ version }) => version <= 23)) db.exec(sql);
    const insert = db.prepare('INSERT INTO projects (name, created_at, config_overrides) VALUES (?, 0, ?)');
    insert.run(
      'web',
      JSON.stringify({ copilotBin: '/c', 'runs/defaultModel': 'm', 'runs/models': 'a, b', locale: 'ru' }),
    );
    insert.run('bad', 'not json');
    for (const { sql } of migrations.filter(({ version }) => version === 24)) db.exec(sql);
    const rows = db.prepare('SELECT name, config_overrides FROM projects ORDER BY id').all() as {
      name: string;
      config_overrides: string;
    }[];
    expect(JSON.parse(rows[0]!.config_overrides)).toEqual({
      'providers/copilot/bin': '/c',
      'providers/copilot/defaultModel': 'm',
      'providers/copilot/models': 'a, b',
      locale: 'ru',
    });
    expect(rows[1]!.config_overrides).toBe('not json');
  });

  test('existing Runs migrate to Copilot and provider values round-trip', () => {
    const db = setupVersion6();
    const oldRunId = insertRun(db, null, 'finished');

    migrate(db);

    expect(db.pragma('user_version', { simple: true })).toBe(35);
    expect(toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(oldRunId))).toMatchObject({
      id: oldRunId,
      provider: 'copilot',
    });
    db.prepare("UPDATE runs SET provider = 'pi' WHERE id = ?").run(oldRunId);
    expect(toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(oldRunId)).provider).toBe('pi');
    db.prepare("UPDATE runs SET provider = 'codex' WHERE id = ?").run(oldRunId);
    expect(toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(oldRunId)).provider).toBe('codex');
    expect(constraintCode(() => db.prepare("UPDATE runs SET provider = 'other' WHERE id = ?").run(oldRunId))).toBe(
      'SQLITE_CONSTRAINT_CHECK',
    );
  });

  test('widening the provider constraint keeps Runs, links to them and the id sequence', () => {
    const db = new BetterSqlite3(':memory:');
    db.pragma('foreign_keys = ON');
    const early = [...migrations].filter((m) => m.version < 26);
    db.exec('BEGIN');
    for (const m of early.sort((a, b) => a.version - b.version)) db.exec(m.sql);
    db.pragma('user_version = 25');
    db.exec('COMMIT');
    const watchId = insertWatch(db);
    const parent = insertRun(db, watchId, 'finished');
    const child = insertRun(db, watchId, 'finished');
    db.prepare('UPDATE runs SET parent_run_id = ?, provider = ? WHERE id = ?').run(parent, 'codex', child);
    const dropped = insertRun(db, watchId, 'finished');
    db.prepare('DELETE FROM runs WHERE id = ?').run(dropped);
    db.prepare(
      "INSERT INTO needs_you_events (watch_id, run_id, reason, created_at, teams_status) VALUES (?, ?, 'r', ?, 'pending')",
    ).run(watchId, parent, T);

    migrate(db);

    expect(db.prepare('SELECT id, parent_run_id, provider FROM runs ORDER BY id').all()).toEqual([
      { id: parent, parent_run_id: null, provider: 'copilot' },
      { id: child, parent_run_id: parent, provider: 'codex' },
    ]);
    expect(db.prepare('SELECT run_id FROM needs_you_events').get()).toEqual({ run_id: parent });
    expect(insertRun(db, watchId, 'finished')).toBeGreaterThan(dropped);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  test('migration 27 adds chat_sessions and leaves existing Runs as Follow-up', () => {
    const db = new BetterSqlite3(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec('BEGIN');
    for (const m of [...migrations].filter((m) => m.version < 27).sort((a, b) => a.version - b.version)) db.exec(m.sql);
    db.pragma('user_version = 26');
    db.exec('COMMIT');
    cleanups.push(() => db.close());
    const runId = insertRun(db, null, 'finished');

    migrate(db);

    expect(db.pragma('user_version', { simple: true })).toBe(35);
    expect(db.prepare('SELECT chat_session_id FROM runs WHERE id = ?').get(runId)).toEqual({ chat_session_id: null });
    expect(toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)).chatSessionId).toBeNull();
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  test('migration 29 adds question columns', () => {
    const db = new BetterSqlite3(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec('BEGIN');
    for (const m of [...migrations].filter((m) => m.version < 29).sort((a, b) => a.version - b.version)) db.exec(m.sql);
    db.pragma('user_version = 28');
    db.exec('COMMIT');
    cleanups.push(() => db.close());
    const session = Number(
      db
        .prepare(
          `INSERT INTO chat_sessions (mode, repository, provider, model, created_at, last_activity_at)
           VALUES ('interactive', 'pages', 'pi', 'm', ?, ?)`,
        )
        .run(T, T).lastInsertRowid,
    );

    migrate(db);

    expect(db.pragma('user_version', { simple: true })).toBe(35);
    const row = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(session) as Record<string, unknown>;
    for (const column of [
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
    ]) {
      expect(row).toHaveProperty(column, null);
    }
    expect(() => db.prepare("UPDATE chat_sessions SET question_source = 'bogus' WHERE id = ?").run(session)).toThrow();
    db.prepare(
      `UPDATE chat_sessions SET question_text = 'Q?', question_options_json = '["a","b"]', question_source = 'native',
         question_request_id = 'r', question_asked_at = 1, question_expires_at = 2 WHERE id = ?`,
    ).run(session);
    expect(toChatSession(db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(session)).question).toEqual({
      text: 'Q?',
      options: ['a', 'b'],
      source: 'native',
      requestId: 'r',
      runId: null,
      askedAt: 1,
      expiresAt: 2,
      expiredAt: null,
    });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  test('migration 30 adds timer columns', () => {
    const db = new BetterSqlite3(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec('BEGIN');
    for (const m of [...migrations].filter((m) => m.version < 30).sort((a, b) => a.version - b.version)) db.exec(m.sql);
    db.pragma('user_version = 29');
    db.exec('COMMIT');
    cleanups.push(() => db.close());
    const session = Number(
      db
        .prepare(
          `INSERT INTO chat_sessions (mode, repository, provider, model, created_at, last_activity_at)
           VALUES ('interactive', 'pages', 'pi', 'm', ?, ?)`,
        )
        .run(T, T).lastInsertRowid,
    );

    migrate(db);

    expect(db.pragma('user_version', { simple: true })).toBe(35);
    const row = db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(session) as Record<string, unknown>;
    for (const column of ['timer_fire_at', 'timer_message', 'timer_created_at']) {
      expect(row).toHaveProperty(column, null);
    }
    expect(toChatSession(row).timer).toBeNull();
    db.prepare('UPDATE chat_sessions SET timer_fire_at = 5, timer_message = ?, timer_created_at = 1 WHERE id = ?').run(
      'later',
      session,
    );
    expect(toChatSession(db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(session)).timer).toEqual({
      fireAt: 5,
      message: 'later',
      createdAt: 1,
    });
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ix_chat_sessions_timer'").get(),
    ).toBeDefined();
  });

  test('migration 28 rebuilds runs preserving rows, ids, owners and chat links', () => {
    const db = new BetterSqlite3(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec('BEGIN');
    for (const m of [...migrations].filter((m) => m.version < 28).sort((a, b) => a.version - b.version)) db.exec(m.sql);
    db.pragma('user_version = 27');
    db.exec('COMMIT');
    cleanups.push(() => db.close());
    const watchId = insertWatch(db);
    const session = Number(
      db
        .prepare(
          `INSERT INTO chat_sessions (mode, repository, provider, model, created_at, last_activity_at)
           VALUES ('interactive', 'pages', 'pi', 'm', ?, ?)`,
        )
        .run(T, T).lastInsertRowid,
    );
    const parent = insertRun(db, watchId, 'finished');
    const child = insertRun(db, watchId, 'finished');
    db.prepare('UPDATE runs SET parent_run_id = ?, chat_session_id = ?, owner_user_id = NULL WHERE id = ?').run(
      parent,
      session,
      child,
    );
    const dropped = insertRun(db, watchId, 'finished');
    db.prepare('DELETE FROM runs WHERE id = ?').run(dropped);
    const before = db.prepare('SELECT id, owner_user_id, chat_session_id, parent_run_id FROM runs ORDER BY id').all();

    migrate(db);

    expect(db.pragma('user_version', { simple: true })).toBe(35);
    expect(db.prepare('SELECT id, owner_user_id, chat_session_id, parent_run_id FROM runs ORDER BY id').all()).toEqual(
      before,
    );
    expect(insertRun(db, watchId, 'finished')).toBeGreaterThan(dropped);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'runs'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'ux_run_queued_per_watch',
        'ix_run_queue',
        'ix_run_parent',
        'ix_run_chat_session',
        'runs_default_owner',
      ]),
    );
    // The default-owner trigger still fires on insert.
    const fresh = insertRun(db, null, 'finished');
    expect(db.prepare('SELECT owner_user_id FROM runs WHERE id = ?').get(fresh)).toBeDefined();
    expect(db.pragma('table_info(chat_sessions)')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'process_state', dflt_value: "'stopped'" }),
        expect.objectContaining({ name: 'pid' }),
        expect.objectContaining({ name: 'copy_path' }),
      ]),
    );
  });

  test('runs accept answer/timer/agent triggers and the done outcome', () => {
    const db = setup();
    const id = insertRun(db, null, 'finished');
    for (const trigger of ['answer', 'timer', 'agent']) {
      db.prepare('UPDATE runs SET trigger = ? WHERE id = ?').run(trigger, id);
      expect(toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id)).trigger).toBe(trigger);
    }
    db.prepare("UPDATE runs SET outcome = 'done' WHERE id = ?").run(id);
    expect(toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id)).outcome).toBe('done');
    expect(constraintCode(() => db.prepare("UPDATE runs SET trigger = 'x' WHERE id = ?").run(id))).toBe(
      'SQLITE_CONSTRAINT_CHECK',
    );
    expect(constraintCode(() => db.prepare("UPDATE runs SET outcome = 'x' WHERE id = ?").run(id))).toBe(
      'SQLITE_CONSTRAINT_CHECK',
    );
  });

  test('chat session runtime columns default to a stopped process', () => {
    const db = setup();
    const id = Number(
      db
        .prepare(
          `INSERT INTO chat_sessions (mode, repository, provider, model, created_at, last_activity_at)
           VALUES ('interactive', 'pages', 'pi', 'm', ?, ?)`,
        )
        .run(T, T).lastInsertRowid,
    );
    expect(toChatSession(db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(id))).toMatchObject({
      processState: 'stopped',
      pid: null,
      copyPath: null,
    });
    expect(constraintCode(() => db.prepare("UPDATE chat_sessions SET process_state = 'x' WHERE id = ?").run(id))).toBe(
      'SQLITE_CONSTRAINT_CHECK',
    );
  });

  test('chat session rows round-trip', () => {
    const db = setup();
    const id = Number(
      db
        .prepare(
          `INSERT INTO chat_sessions (mode, repository, provider, model, created_at, last_activity_at)
           VALUES ('interactive', 'pages', 'pi', 'm', ?, ?)`,
        )
        .run(T, T).lastInsertRowid,
    );
    const runId = insertRun(db, null, 'queued');
    db.prepare('UPDATE runs SET chat_session_id = ? WHERE id = ?').run(id, runId);
    expect(toChatSession(db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(id))).toEqual({
      id,
      mode: 'interactive',
      repository: 'pages',
      provider: 'pi',
      model: 'm',
      agent: null,
      providerSessionId: null,
      createdAt: T,
      lastActivityAt: T,
      closeRequestedAt: null,
      closedAt: null,
      processState: 'stopped',
      pid: null,
      copyPath: null,
      mcpNonce: null,
      question: null,
      timer: null,
    });
    expect(toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)).chatSessionId).toBe(id);
    expect(
      constraintCode(() =>
        db
          .prepare(
            "INSERT INTO chat_sessions (mode, repository, provider, model, created_at, last_activity_at) VALUES ('other', 'p', 'pi', 'm', 1, 1)",
          )
          .run(),
      ),
    ).toBe('SQLITE_CONSTRAINT_CHECK');
  });

  test('migration 35 adds the nullable runs.sub_agents_json column', () => {
    const db = setup();
    expect(db.pragma('table_info(runs)')).toContainEqual(
      expect.objectContaining({ name: 'sub_agents_json', notnull: 0 }),
    );
  });

  test('migrate is idempotent and sets user_version 23', () => {
    const db = setup();
    expect(db.pragma('user_version', { simple: true })).toBe(35);
    migrate(db);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(35);
    expect(db.pragma('table_info(repositories)')).toEqual([
      expect.objectContaining({ name: 'name' }),
      expect.objectContaining({ name: 'folder' }),
      expect.objectContaining({ name: 'gitlab' }),
      expect.objectContaining({ name: 'github' }),
      expect.objectContaining({ name: 'jira' }),
      expect.objectContaining({ name: 'validate_json' }),
      expect.objectContaining({ name: 'prompt_addition' }),
    ]);
    expect(db.pragma('table_info(runs)')).toContainEqual(
      expect.objectContaining({ name: 'provider', dflt_value: "'copilot'" }),
    );
    expect(db.pragma('table_info(agents)')).toEqual([
      expect.objectContaining({ name: 'id' }),
      expect.objectContaining({ name: 'name' }),
      expect.objectContaining({ name: 'instructions' }),
      expect.objectContaining({ name: 'created_at' }),
      expect.objectContaining({ name: 'updated_at' }),
      expect.objectContaining({ name: 'allow_all_tools' }),
      expect.objectContaining({ name: 'allowed_tools' }),
      expect.objectContaining({ name: 'blocked_tools' }),
      expect.objectContaining({ name: 'description' }),
    ]);
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .pluck()
      .all();
    expect(tables).toEqual([
      'agent_assignments',
      'agent_renames',
      'agents',
      'api_tokens',
      'app_settings',
      'chat_sessions',
      'meta',
      'needs_you_events',
      'operation_templates',
      'project_repositories',
      'projects',
      'repositories',
      'role_assignments',
      'role_permissions',
      'roles',
      'runs',
      'sessions',
      'telegram_chat_state',
      'telegram_links',
      'telegram_push_log',
      'telegram_state',
      'user_credentials',
      'user_settings',
      'users',
      'watches',
      'worker_lock',
    ]);
  });

  test('migration 4 seeds an empty default Agent for each Workflow type', () => {
    const db = setup();
    const defaults = db
      .prepare(
        `SELECT assignment.workflow_type AS workflowType, agent.name, agent.instructions
         FROM agent_assignments AS assignment
         JOIN agents AS agent ON agent.name = assignment.agent
         WHERE assignment.repository IS NULL ORDER BY assignment.workflow_type`,
      )
      .all();
    expect(defaults).toEqual(
      [...workflowTypes].sort().map((workflowType) => ({
        workflowType,
        name: expect.stringMatching(/^Default(-\d)?$/),
        instructions: '',
      })),
    );
    expect(db.prepare('SELECT name FROM agents ORDER BY id').pluck().all()).toEqual([
      'Default',
      'Default-2',
      'Default-3',
      'Default-4',
      'Default-5',
    ]);
    expect(db.prepare('SELECT COUNT(*) FROM agents').pluck().get()).toBe(workflowTypes.length);
    expect(db.prepare('SELECT workflow_type FROM operation_templates ORDER BY workflow_type').pluck().all()).toEqual(
      [],
    );
  });

  test('assignment slots are unique and a null repository Agent is an explicit override', () => {
    const db = setup();
    const agentName = db
      .prepare("SELECT agent FROM agent_assignments WHERE repository IS NULL AND workflow_type = 'mr-watch'")
      .pluck()
      .get() as string;
    const insertAssignment = db.prepare(
      'INSERT INTO agent_assignments (repository, workflow_type, agent) VALUES (?, ?, ?)',
    );
    expect(constraintCode(() => insertAssignment.run(null, 'mr-watch', agentName))).toBe('SQLITE_CONSTRAINT_UNIQUE');
    expect(() => insertAssignment.run('pages', 'mr-watch', null)).not.toThrow();
    expect(constraintCode(() => insertAssignment.run('pages', 'mr-watch', agentName))).toBe('SQLITE_CONSTRAINT_UNIQUE');
    expect(
      db
        .prepare("SELECT agent FROM agent_assignments WHERE repository = 'pages' AND workflow_type = 'mr-watch'")
        .pluck()
        .get(),
    ).toBeNull();
    db.prepare("DELETE FROM agent_assignments WHERE repository = 'pages' AND workflow_type = 'mr-watch'").run();
    expect(
      db.prepare("SELECT 1 FROM agent_assignments WHERE repository = 'pages' AND workflow_type = 'mr-watch'").get(),
    ).toBeUndefined();
  });

  test('migration 5 preserves Agents and assignments while making Agents workflow-neutral', () => {
    const db = setupVersion4();
    const customAgentId = Number(
      db
        .prepare(
          `INSERT INTO agents (workflow_type, name, instructions, created_at, updated_at)
           VALUES ('mr-watch', 'Custom', 'Keep these instructions', ?, ?)`,
        )
        .run(T, T + 1).lastInsertRowid,
    );
    db.prepare('INSERT INTO agent_assignments (repository, workflow_type, agent_id) VALUES (?, ?, ?)').run(
      'pages',
      'mr-watch',
      customAgentId,
    );
    db.prepare('INSERT INTO agent_assignments (repository, workflow_type, agent_id) VALUES (?, ?, NULL)').run(
      'pages',
      'jira-watch',
    );
    const agentsBefore = db
      .prepare('SELECT id, name, instructions, created_at, updated_at FROM agents ORDER BY id')
      .all();
    const assignmentsBefore = db
      .prepare('SELECT repository, workflow_type, agent_id FROM agent_assignments ORDER BY repository, workflow_type')
      .all();

    for (const { version, sql } of migrations.filter(({ version }) => version === 5)) {
      db.exec(sql);
      db.pragma(`user_version = ${version}`);
    }

    expect(db.pragma('user_version', { simple: true })).toBe(5);
    expect(db.pragma('table_info(agents)')).not.toContainEqual(expect.objectContaining({ name: 'workflow_type' }));
    expect(db.prepare('SELECT id, name, instructions, created_at, updated_at FROM agents ORDER BY id').all()).toEqual(
      agentsBefore,
    );
    expect(
      db
        .prepare('SELECT repository, workflow_type, agent_id FROM agent_assignments ORDER BY repository, workflow_type')
        .all(),
    ).toEqual(assignmentsBefore);
    expect(db.pragma('foreign_key_check')).toEqual([]);

    db.prepare('DELETE FROM agents WHERE id = ?').run(customAgentId);
    expect(
      db
        .prepare("SELECT agent_id FROM agent_assignments WHERE repository = 'pages' AND workflow_type = 'mr-watch'")
        .pluck()
        .get(),
    ).toBeNull();
    expect(
      db
        .prepare('SELECT name FROM sqlite_master WHERE type = ? AND name IN (?, ?) ORDER BY name')
        .all('index', 'ux_agent_assignment_default', 'ux_agent_assignment_repository'),
    ).toEqual([{ name: 'ux_agent_assignment_default' }, { name: 'ux_agent_assignment_repository' }]);
  });

  test('migration 4 backfills Automation, root Ad-hoc, and follow-up Workflow types', () => {
    const db = setupVersion3();
    const watchIdFor = (kind: 'mr' | 'jira' | 'free') =>
      Number(
        db
          .prepare(
            `INSERT INTO watches (kind, target_url, normalized_target, repository, title, state, created_at, updated_at)
             VALUES (?, ?, ?, 'pages', 'Title', 'active', ?, ?)`,
          )
          .run(kind, `url-${kind}`, `target-${kind}`, T, T).lastInsertRowid,
      );
    const mrRun = insertLegacyRun(db, { watchId: watchIdFor('mr') });
    const jiraRun = insertLegacyRun(db, { watchId: watchIdFor('jira') });
    const freeRun = insertLegacyRun(db, { watchId: watchIdFor('free') });
    const ticketRoot = insertLegacyRun(db, { ticketKey: 'ABC-123' });
    const freeRoot = insertLegacyRun(db, {});
    const followUp = insertLegacyRun(db, { parentRunId: ticketRoot });
    const secondFollowUp = insertLegacyRun(db, { parentRunId: followUp });

    migrate(db);

    const workflowTypeFor = (id: number) => toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id)).workflowType;
    expect([
      workflowTypeFor(mrRun),
      workflowTypeFor(jiraRun),
      workflowTypeFor(freeRun),
      workflowTypeFor(ticketRoot),
      workflowTypeFor(freeRoot),
      workflowTypeFor(followUp),
      workflowTypeFor(secondFollowUp),
    ]).toEqual(['mr-watch', 'jira-watch', 'free-watch', 'ticket-adhoc', 'free-adhoc', 'ticket-adhoc', 'ticket-adhoc']);
  });

  test('migration 4 inherits the parent Workflow type even when a child has an Automation', () => {
    const db = setupVersion3();
    const watchId = insertWatch(db);
    const parentId = insertLegacyRun(db, { ticketKey: 'ABC-123' });
    const childId = insertLegacyRun(db, { watchId, parentRunId: parentId });
    const grandchildId = insertLegacyRun(db, { parentRunId: childId });

    migrate(db);

    for (const id of [parentId, childId, grandchildId]) {
      expect(toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id)).workflowType).toBe('ticket-adhoc');
    }
  });

  test('migration 3 adds session and parent columns', () => {
    const db = setup();
    const parentId = insertRun(db, null, 'finished');
    const childId = insertRun(db, null, 'finished');
    db.prepare('UPDATE runs SET parent_run_id = ? WHERE id = ?').run(parentId, childId);
    expect(toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(parentId))).toMatchObject({
      sessionId: null,
      parentRunId: null,
    });
    expect(toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(childId))).toMatchObject({
      sessionId: null,
      parentRunId: parentId,
    });
  });

  test('deleting a parent Run nulls parent_run_id on the child', () => {
    const db = setup();
    const parentId = insertRun(db, null, 'finished');
    const childId = insertRun(db, null, 'finished');
    db.prepare('UPDATE runs SET parent_run_id = ? WHERE id = ?').run(parentId, childId);
    db.prepare('DELETE FROM runs WHERE id = ?').run(parentId);
    expect(db.prepare('SELECT parent_run_id FROM runs WHERE id = ?').pluck().get(childId)).toBeNull();
  });

  test('pragmas applied', () => {
    const db = setup();
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
    expect(db.pragma('synchronous', { simple: true })).toBe(1);
  });

  test('rejects second non-closed watch for same target and repository', () => {
    const db = setup();
    insertWatch(db, 'active');
    expect(constraintCode(() => insertWatch(db, 'paused'))).toBe('SQLITE_CONSTRAINT_UNIQUE');

    const other = setup();
    insertWatch(other, 'closed');
    expect(() => insertWatch(other, 'active')).not.toThrow();
  });

  test('rejects invalid enum values', () => {
    const db = setup();
    expect(constraintCode(() => insertWatch(db, 'bogus'))).toBe('SQLITE_CONSTRAINT_CHECK');
    const watchId = insertWatch(db);
    expect(constraintCode(() => insertRun(db, watchId, 'cancelled'))).toBe('SQLITE_CONSTRAINT_CHECK');
  });

  test('allows only one queued run per watch', () => {
    const db = setup();
    const a = insertWatch(db, 'active', 'a');
    const b = insertWatch(db, 'active', 'b');
    insertRun(db, a, 'queued');
    expect(constraintCode(() => insertRun(db, a, 'queued'))).toBe('SQLITE_CONSTRAINT_UNIQUE');
    expect(() => insertRun(db, b, 'queued')).not.toThrow();
    expect(() => insertRun(db, null, 'queued')).not.toThrow();
    expect(() => insertRun(db, null, 'queued')).not.toThrow();
    expect(() => insertRun(db, a, 'finished')).not.toThrow();
  });

  test('allows several running runs', () => {
    const db = setup();
    const a = insertWatch(db, 'active', 'a');
    const b = insertWatch(db, 'active', 'b');
    insertRun(db, a, 'running');
    expect(() => insertRun(db, b, 'running')).not.toThrow();
    expect(() => insertRun(db, null, 'running')).not.toThrow();
  });

  test('deleting a watch cascades runs and needs_you_events', () => {
    const db = setup();
    const watchId = insertWatch(db);
    const runId = insertRun(db, watchId, 'finished');
    const adhocId = insertRun(db, null, 'finished');
    db.prepare(
      `INSERT INTO needs_you_events (watch_id, run_id, reason, created_at, teams_status) VALUES (?, ?, 'r', ?, 'pending')`,
    ).run(watchId, runId, T);
    db.prepare('DELETE FROM watches WHERE id = ?').run(watchId);
    expect(db.prepare('SELECT id FROM runs').pluck().all()).toEqual([adhocId]);
    expect(db.prepare('SELECT COUNT(*) FROM needs_you_events').pluck().get()).toBe(0);
  });

  test('maps rows to domain objects', () => {
    const db = setup();
    const watchId = insertWatch(db);
    db.prepare(`UPDATE watches SET cursor_json = ?, interval_ms = 60000 WHERE id = ?`).run(
      JSON.stringify({ lastNoteId: 5, handledPipelineId: null, handledConflictSha: null }),
      watchId,
    );
    const watch = toWatch(db.prepare('SELECT * FROM watches WHERE id = ?').get(watchId));
    expect(watch).toMatchObject({
      id: watchId,
      kind: 'mr',
      normalizedTarget: 'gitlab:gitlab.example.com/g/p!1',
      state: 'active',
      intervalMs: 60000,
      model: null,
      cursor: { lastNoteId: 5, handledPipelineId: null, handledConflictSha: null },
      checkFailures: 0,
      createdAt: T,
    });

    const runId = insertRun(db, watchId, 'finished');
    db.prepare(`UPDATE runs SET review_unresolved = 1, error_json = ?, result_status = 'error' WHERE id = ?`).run(
      JSON.stringify({ code: 'TIMEOUT', message: 'took too long' }),
      runId,
    );
    const run = toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(runId));
    expect(run).toMatchObject({
      id: runId,
      watchId,
      status: 'finished',
      reviewUnresolved: true,
      resultStatus: 'error',
      error: { code: 'TIMEOUT', message: 'took too long' },
      cursorCandidate: null,
      outcome: null,
    });

    db.prepare(
      `INSERT INTO needs_you_events (watch_id, run_id, reason, created_at, teams_status) VALUES (?, NULL, 'r', ?, 'disabled')`,
    ).run(watchId, T);
    const event = toNeedsYouEvent(db.prepare('SELECT * FROM needs_you_events').get());
    expect(event).toEqual({
      id: 1,
      watchId,
      runId: null,
      reason: 'r',
      createdAt: T,
      teamsStatus: 'disabled',
      teamsError: null,
    });
  });
});
