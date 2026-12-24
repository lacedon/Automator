import BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';
import type { Database } from '../db/open';
import { migrate } from '../db/migrate';
import { migrations } from '../db/migrations';
import { isValidAgentName } from './agentName';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const T = 1_700_000_000_000;
const BEFORE = 31;

function legacyDb(): Database {
  const db = new BetterSqlite3(':memory:');
  db.pragma('foreign_keys = ON');
  for (const { version, sql } of migrations.filter((m) => m.version <= BEFORE)) {
    db.exec(sql);
    db.pragma(`user_version = ${version}`);
  }
  cleanups.push(() => db.close());
  return db;
}

function addAgent(db: Database, name: string): number {
  return Number(
    db
      .prepare('INSERT INTO agents (name, instructions, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(name, `i:${name}`, T, T).lastInsertRowid,
  );
}

describe('agent name migration (AC35-AC37)', () => {
  function seed(db: Database) {
    const seeded = db.prepare('SELECT id, name FROM agents ORDER BY id').all() as { id: number; name: string }[];
    const slash = addAgent(db, 'Default / MR Watch');
    const dupA = addAgent(db, 'Reviewer');
    const dupB = addAgent(db, 'reviewer');
    const dupC = addAgent(db, 'REVIEWER ');
    const messy = addAgent(db, '  ../Weird name!  ');
    const watch = (agent: number | null, target: string) =>
      Number(
        db
          .prepare(
            `INSERT INTO watches (kind, target_url, normalized_target, repository, title, state, created_at, updated_at, agent_id)
             VALUES ('mr', 'u', ?, 'pages', 't', 'active', ?, ?, ?)`,
          )
          .run(target, T, T, agent).lastInsertRowid,
      );
    const w1 = watch(slash, 'a');
    const w2 = watch(null, 'b');
    const w3 = watch(dupC, 'c');
    const run = (watchId: number | null, agent: number | null, status = 'finished') =>
      Number(
        db
          .prepare(
            `INSERT INTO runs (watch_id, repository, status, trigger, priority, reason, model, queued_at, agent_id)
             VALUES (?, 'pages', ?, 'manual', 1, 'r', 'm', ?, ?)`,
          )
          .run(watchId, status, T, agent).lastInsertRowid,
      );
    const r1 = run(w1, slash);
    const r2 = run(w2, null);
    const r3 = run(null, dupB, 'queued');
    const chat = Number(
      db
        .prepare(
          `INSERT INTO chat_sessions (mode, repository, provider, model, agent_id, created_at, last_activity_at)
           VALUES ('interactive', 'pages', 'copilot', 'm', ?, ?, ?)`,
        )
        .run(messy, T, T).lastInsertRowid,
    );
    const chatNull = Number(
      db
        .prepare(
          `INSERT INTO chat_sessions (mode, repository, provider, model, agent_id, created_at, last_activity_at)
           VALUES ('interactive', 'pages', 'copilot', 'm', NULL, ?, ?)`,
        )
        .run(T, T).lastInsertRowid,
    );
    db.prepare('INSERT INTO agent_assignments (repository, workflow_type, agent_id) VALUES (?, ?, ?)').run(
      'pages',
      'mr-watch',
      dupA,
    );
    db.prepare('INSERT INTO agent_assignments (repository, workflow_type, agent_id) VALUES (?, ?, NULL)').run(
      'pages',
      'jira-watch',
    );
    // Dangling assignment: points at an id that no agent has (foreign keys off while seeding it).
    db.pragma('foreign_keys = OFF');
    db.prepare('INSERT INTO agent_assignments (repository, workflow_type, agent_id) VALUES (?, ?, 9999)').run(
      'pages',
      'free-watch',
    );
    db.pragma('foreign_keys = ON');
    return { seeded, slash, dupA, dupB, dupC, messy, w1, w2, w3, r1, r2, r3, chat, chatNull };
  }

  test('keeps the same agent per former id, with normalized unique names and recorded aliases', () => {
    const db = legacyDb();
    const s = seed(db);
    const lines: string[] = [];
    const info = console.info;
    console.info = (m: string) => lines.push(m);
    try {
      migrate(db);
    } finally {
      console.info = info;
    }

    const name = (id: number) => db.prepare('SELECT name FROM agents WHERE id = ?').pluck().get(id) as string;
    // Already valid names are kept as they are; only collisions get a suffix.
    expect(s.seeded.map((a) => name(a.id))).toEqual(['Default', 'Default-2', 'Default-3', 'Default-4', 'Default-5']);
    expect(name(s.slash)).toBe('default-mrWatch');
    expect([name(s.dupA), name(s.dupB), name(s.dupC)]).toEqual(['Reviewer', 'reviewer-2', 'reviewer-3']);
    expect(isValidAgentName(name(s.messy))).toBe(true);
    for (const row of db.prepare('SELECT name FROM agents').all() as { name: string }[]) {
      expect(isValidAgentName(row.name)).toBe(true);
    }

    const ref = (sql: string, id: number) => db.prepare(sql).pluck().get(id);
    expect(ref('SELECT agent FROM watches WHERE id = ?', s.w1)).toBe('default-mrWatch');
    expect(ref('SELECT agent FROM watches WHERE id = ?', s.w2)).toBeNull();
    expect(ref('SELECT agent FROM watches WHERE id = ?', s.w3)).toBe('reviewer-3');
    expect(ref('SELECT agent FROM runs WHERE id = ?', s.r1)).toBe('default-mrWatch');
    expect(ref('SELECT agent FROM runs WHERE id = ?', s.r2)).toBeNull();
    expect(ref('SELECT agent FROM runs WHERE id = ?', s.r3)).toBe('reviewer-2');
    expect(ref('SELECT agent FROM chat_sessions WHERE id = ?', s.chat)).toBe(name(s.messy));
    expect(ref('SELECT agent FROM chat_sessions WHERE id = ?', s.chatNull)).toBeNull();
    const assignment = (workflow: string) =>
      db
        .prepare("SELECT agent FROM agent_assignments WHERE repository = 'pages' AND workflow_type = ?")
        .pluck()
        .get(workflow);
    expect(assignment('mr-watch')).toBe('Reviewer');
    expect(assignment('jira-watch')).toBeNull();
    expect(assignment('free-watch')).toBeNull();
    // Default assignments follow their agents.
    expect(
      db.prepare('SELECT agent FROM agent_assignments WHERE repository IS NULL ORDER BY rowid').pluck().all(),
    ).toEqual(['Default', 'Default-2', 'Default-3', 'Default-4', 'Default-5']);

    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');

    const objects = db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('trigger', 'index')").all() as {
      type: string;
      name: string;
    }[];
    const names = objects.map((o) => o.name);
    for (const expected of [
      'runs_default_owner',
      'watches_default_owner',
      'ux_run_queued_per_watch',
      'ix_run_queue',
      'ix_run_parent',
      'ix_run_chat_session',
      'ix_chat_sessions_timer',
      'ux_watch_target',
      'ux_agent_assignment_default',
      'ux_agent_assignment_repository',
    ]) {
      expect(names).toContain(expected);
    }
    expect(db.pragma('table_info(agents)') as { name: string; dflt_value: string }[]).toContainEqual(
      expect.objectContaining({ name: 'description', dflt_value: "''" }),
    );

    // Renames are recorded and logged.
    const renames = db.prepare('SELECT old_name, new_name FROM agent_renames ORDER BY id').all();
    expect(renames).toContainEqual({ old_name: 'Default / MR Watch', new_name: 'default-mrWatch' });
    // A name a live Agent still holds (or that several Agents shared) is not aliased: it would never resolve.
    expect(renames.filter((r) => (r as { old_name: string }).old_name.toLowerCase() === 'reviewer')).toEqual([]);
    expect(renames.filter((r) => (r as { old_name: string }).old_name.toLowerCase() === 'default')).toEqual([]);
    expect(lines.some((l) => l.includes('Default / MR Watch') && l.includes('default-mrWatch'))).toBe(true);
    expect(lines.some((l) => l.includes('"Default"'))).toBe(false);
  });

  test('a fresh install (seeded duplicates only) logs nothing and records no aliases', () => {
    const db = legacyDb();
    const lines: string[] = [];
    const info = console.info;
    console.info = (m: string) => lines.push(m);
    try {
      migrate(db);
    } finally {
      console.info = info;
    }
    expect(lines).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) FROM agent_renames').pluck().get()).toBe(0);
  });

  test('an Agent named README is renamed so its file is never skipped', () => {
    const db = legacyDb();
    const id = addAgent(db, 'README');
    migrate(db);
    expect(db.prepare('SELECT name FROM agents WHERE id = ?').pluck().get(id)).toBe('readme-agent');
  });

  test('a foreign key violation names the offending rows', () => {
    const db = legacyDb();
    db.pragma('foreign_keys = OFF');
    db.prepare('CREATE TABLE parent_t (id INTEGER PRIMARY KEY)').run();
    db.prepare('CREATE TABLE child_t (p INTEGER REFERENCES parent_t(id))').run();
    db.prepare('INSERT INTO child_t (p) VALUES (5)').run();
    expect(() => migrate(db)).toThrow(/child_t/);
  });

  test('resets in-flight Telegram wizard state, whose agent choice used ids (AC15)', () => {
    const db = legacyDb();
    db.prepare(
      'INSERT INTO telegram_chat_state (chat_id, wizard_json, updated_at) VALUES (1, \'{"step":"options","agentId":3}\', 1), (2, NULL, 1)',
    ).run();
    migrate(db);
    expect(db.prepare('SELECT chat_id, wizard_json FROM telegram_chat_state ORDER BY chat_id').all()).toEqual([
      { chat_id: 1, wizard_json: null },
      { chat_id: 2, wizard_json: null },
    ]);
  });

  test('Runs record the resolved Agent name, source and content hash; old Runs keep NULL (AC16)', () => {
    const db = legacyDb();
    db.prepare(
      `INSERT INTO runs (repository, status, trigger, priority, reason, model, queued_at)
       VALUES ('pages', 'finished', 'manual', 1, 'r', 'm', ?)`,
    ).run(T);
    migrate(db);
    const columns = db.pragma('table_info(runs)') as { name: string }[];
    expect(columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(['resolved_agent', 'agent_source', 'agent_hash']),
    );
    expect(db.prepare('SELECT resolved_agent, agent_source, agent_hash FROM runs').get()).toEqual({
      resolved_agent: null,
      agent_source: null,
      agent_hash: null,
    });
    expect(() => db.prepare("UPDATE runs SET agent_source = 'elsewhere'").run()).toThrow();
    expect(() =>
      db.prepare("UPDATE runs SET resolved_agent = 'x', agent_source = 'file', agent_hash = 'h'").run(),
    ).not.toThrow();
  });

  test('names are unique case-insensitively after migration', () => {
    const db = legacyDb();
    migrate(db);
    db.prepare('INSERT INTO agents (name, instructions, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
      'Abc',
      '',
      T,
      T,
    );
    expect(() =>
      db
        .prepare('INSERT INTO agents (name, instructions, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run('aBC', '', T, T),
    ).toThrow(/UNIQUE/);
  });

  test('rebuilt runs table still fires the owner trigger and keeps ids and sequence', () => {
    const db = legacyDb();
    const s = seed(db);
    migrate(db);
    const next = Number(
      db
        .prepare(
          `INSERT INTO runs (watch_id, repository, status, trigger, priority, reason, model, queued_at, agent)
           VALUES (?, 'pages', 'finished', 'manual', 1, 'r', 'm', ?, 'x')`,
        )
        .run(s.w1, T).lastInsertRowid,
    );
    expect(next).toBe(s.r3 + 1);
  });
});
