import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { tempDb } from '../../../test/helpers/db';
import type { AgentsConfig } from '../config/agents';
import type { AgentAssignment } from '../domain/types';
import { AgentRegistry, type RegisteredAgent } from './agentRegistry';

const cleanups: (() => void)[] = [];
let root: string;
let dir: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-registry-')));
  dir = path.join(root, 'agents');
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(initial: Partial<AgentsConfig> = {}) {
  const t = tempDb();
  cleanups.push(t.cleanup);
  const config: AgentsConfig = { source: 'db', dir, saveTo: 'file', ...initial };
  const registry = new AgentRegistry({ db: t.db, agentsConfig: () => config });
  // Fresh databases seed placeholder Agents; the tests start from an empty set.
  t.db.prepare('DELETE FROM agent_assignments').run();
  t.db.prepare('DELETE FROM agents').run();
  t.db.prepare('DELETE FROM agent_renames').run();
  const ok = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.value;
  };
  return {
    db: t.db,
    config,
    registry,
    putFile(file: string, content: string) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
    },
    file: (name: string) => fs.readFileSync(path.join(dir, name), 'utf8'),
    files: () => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []),
    dbAgent: (name: string, extra: Partial<Parameters<AgentRegistry['create']>[0]> = {}) => {
      const previous = config.source;
      config.source = 'db';
      const created = ok(registry.create({ name, instructions: `db ${name}`, ...extra }));
      config.source = previous;
      return created;
    },
    ok,
  };
}

const names = (agents: RegisteredAgent[]) => agents.map((a) => a.name);
const fileText = (name: string, body = `body of ${name}`, extra = '') => `---\nname: ${name}\n${extra}---\n${body}\n`;

describe('modes (AC29, AC32)', () => {
  test('db: lists DB agents and never reads or writes the folder', () => {
    const s = setup({ source: 'db' });
    s.putFile('filey.md', fileText('filey'));
    s.putFile('broken.md', '---\nname: [unclosed\n---\nx');
    s.dbAgent('dbby');
    expect(names(s.registry.list())).toEqual(['dbby']);
    expect(s.registry.list()[0]).toMatchObject({ source: 'db', shadowed: false });
    expect(s.registry.problems()).toEqual([]);
    expect(s.registry.find('filey')).toBeNull();
    s.ok(s.registry.create({ name: 'another', instructions: 'x' }));
    expect(s.files()).toEqual(['broken.md', 'filey.md']);
  });

  test('db: a missing folder is not created', () => {
    const s = setup({ source: 'db', saveTo: 'file' });
    s.ok(s.registry.create({ name: 'x', instructions: 'x' }));
    expect(fs.existsSync(dir)).toBe(false);
  });

  test('files: lists file agents only; DB agents are neither listed, found nor writable', () => {
    const s = setup({ source: 'files' });
    s.dbAgent('dbby');
    s.putFile('filey.md', fileText('filey'));
    expect(names(s.registry.list())).toEqual(['filey']);
    expect(s.registry.list()[0]).toMatchObject({ source: 'file', shadowed: false, path: path.join(dir, 'filey.md') });
    expect(s.registry.find('dbby')).toBeNull();
    expect(s.registry.update('dbby', { name: 'dbby', instructions: 'z' })).toEqual({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
    expect(s.registry.delete('dbby')).toEqual({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(s.db.prepare("SELECT COUNT(*) FROM agents WHERE name = 'dbby'").pluck().get()).toBe(1);
  });

  test('files: new agents are always written to the folder, whatever saveTo says', () => {
    const s = setup({ source: 'files', saveTo: 'db' });
    const created = s.ok(s.registry.create({ name: 'fresh', instructions: 'Hello', description: 'd' }));
    expect(created).toMatchObject({ source: 'file', name: 'fresh', instructions: 'Hello', description: 'd' });
    expect(s.files()).toEqual(['fresh.md']);
    expect(s.db.prepare("SELECT COUNT(*) FROM agents WHERE name = 'fresh'").pluck().get()).toBe(0);
  });

  test('both: lists the union, files win clashes and the shadowed DB agent is marked', () => {
    const s = setup({ source: 'both' });
    s.dbAgent('Clash', { instructions: 'from db' });
    s.dbAgent('only-db');
    s.putFile('clash.md', fileText('clash', 'from file'));
    s.putFile('only-file.md', fileText('only-file'));
    const list = s.registry.list();
    expect(list.map((a) => [a.name, a.source, a.shadowed])).toEqual([
      ['clash', 'file', false],
      ['only-file', 'file', false],
      ['Clash', 'db', true],
      ['only-db', 'db', false],
    ]);
    expect(s.registry.find('CLASH')).toMatchObject({ source: 'file', instructions: 'from file' });
    expect(names(s.registry.selectable())).toEqual(['clash', 'only-file', 'only-db']);
  });

  test('switching the source applies at once, without a new registry', () => {
    const s = setup({ source: 'db' });
    s.dbAgent('dbby');
    s.putFile('filey.md', fileText('filey'));
    expect(names(s.registry.list())).toEqual(['dbby']);
    s.config.source = 'both';
    expect(names(s.registry.list())).toEqual(['filey', 'dbby']);
    s.config.source = 'files';
    expect(names(s.registry.list())).toEqual(['filey']);
  });

  test('an empty-body file agent is listed and resolves with empty instructions', () => {
    const s = setup({ source: 'files' });
    s.putFile('empty.md', '---\nname: empty\n---\n');
    expect(s.registry.list()).toHaveLength(1);
    expect(s.registry.resolve('pages', 'mr-watch', 'empty').agent).toMatchObject({ name: 'empty', instructions: '' });
  });

  test('invalid and duplicate files are exposed as problems and are not selectable (files, both)', () => {
    for (const source of ['files', 'both'] as const) {
      const s = setup({ source });
      s.putFile('good.md', fileText('good'));
      s.putFile('broken.md', '---\nname: [unclosed\n---\nx');
      s.putFile('one.md', fileText('twin'));
      s.putFile('two.md', fileText('Twin'));
      expect(names(s.registry.list())).toEqual(['good']);
      expect(s.registry.find('twin')).toBeNull();
      const problems = s.registry.problems();
      expect(problems).toContainEqual(expect.objectContaining({ kind: 'invalid', path: path.join(dir, 'broken.md') }));
      expect(problems).toContainEqual({
        kind: 'duplicate',
        name: expect.stringMatching(/twin/i) as string,
        paths: [path.join(dir, 'one.md'), path.join(dir, 'two.md')],
      });
      cleanups.pop()!();
    }
  });

  test('a duplicated name also blocks a DB agent of that name instead of silently falling back to it', () => {
    const s = setup({ source: 'both' });
    s.dbAgent('twin');
    s.putFile('one.md', fileText('twin'));
    s.putFile('two.md', fileText('twin'));
    expect(s.registry.find('twin')).toBeNull();
    expect(s.registry.list().find((a) => a.source === 'db')).toMatchObject({ name: 'twin', shadowed: true });
  });

  test('content hash: file hash for files, a stable content hash for DB agents', () => {
    const s = setup({ source: 'both' });
    s.putFile('f.md', fileText('f'));
    const file = s.registry.find('f')!;
    expect(file.hash).toBe(crypto256(fs.readFileSync(path.join(dir, 'f.md'))));
    const db = s.dbAgent('d');
    expect(db.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.registry.find('d')!.hash).toBe(db.hash);
    s.ok(s.registry.update('d', { name: 'd', instructions: 'changed' }));
    expect(s.registry.find('d')!.hash).not.toBe(db.hash);
  });
});

function crypto256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('resolution by name (AC10-AC13)', () => {
  test('resolves a chosen name from whichever source holds it, case-insensitively', () => {
    const s = setup({ source: 'both' });
    s.dbAgent('dbby');
    s.putFile('filey.md', fileText('filey'));
    expect(s.registry.resolve('pages', 'mr-watch', 'DBBY').agent).toMatchObject({ name: 'dbby', source: 'db' });
    expect(s.registry.resolve('pages', 'mr-watch', 'filey').agent).toMatchObject({ name: 'filey', source: 'file' });
  });

  test('a chosen name no source holds is reported as missing and never falls back to assignments', () => {
    const s = setup({ source: 'both' });
    const fallback = s.dbAgent('fallback');
    s.registry.assign(null, 'mr-watch', fallback.name);
    expect(s.registry.resolve('pages', 'mr-watch', 'ghost')).toMatchObject({ agent: null, missingAgent: 'ghost' });
    expect(s.registry.resolve('pages', 'mr-watch').agent?.name).toBe('fallback');
  });

  test('a file-only name is missing after switching to db mode', () => {
    const s = setup({ source: 'both' });
    s.putFile('filey.md', fileText('filey'));
    expect(s.registry.resolve('pages', 'mr-watch', 'filey').missingAgent).toBeNull();
    s.config.source = 'db';
    expect(s.registry.resolve('pages', 'mr-watch', 'filey')).toMatchObject({ agent: null, missingAgent: 'filey' });
  });

  test('assignments resolve to file agents; an assignment naming a missing agent is blocked', () => {
    const s = setup({ source: 'files' });
    s.putFile('filey.md', fileText('filey'));
    s.registry.assign('pages', 'jira-watch', 'FILEY');
    expect(s.registry.listAssignments()).toContainEqual({
      repository: 'pages',
      workflowType: 'jira-watch',
      agent: 'filey',
    });
    expect(s.registry.resolve('pages', 'jira-watch')).toMatchObject({
      assignmentScope: 'repository',
      agent: { name: 'filey', source: 'file' },
    });
    fs.rmSync(path.join(dir, 'filey.md'));
    expect(s.registry.resolve('pages', 'jira-watch')).toMatchObject({ agent: null, assignmentScope: 'blocked' });
  });

  test('a renamed file agent is found through its alias (follow-ups and wake-ups keep working)', () => {
    const s = setup({ source: 'files' });
    s.putFile('old.md', fileText('old'));
    s.ok(s.registry.update('old', { name: 'new', instructions: 'x' }));
    expect(s.registry.find('old')).toMatchObject({ name: 'new', source: 'file' });
    expect(s.registry.resolve('pages', 'mr-watch', 'old').agent?.name).toBe('new');
  });

  test('a live agent holding the old name wins over the alias, in any source', () => {
    const s = setup({ source: 'both' });
    s.putFile('old.md', fileText('old'));
    s.ok(s.registry.update('old', { name: 'new', instructions: 'x' }));
    const reborn = s.dbAgent('old');
    expect(s.registry.find('old')).toMatchObject({ source: 'db', id: reborn.id });
  });

  test('checkRef validates against the active sources and returns the stored spelling', () => {
    const s = setup({ source: 'both' });
    s.putFile('Filey.md', fileText('Filey'));
    s.dbAgent('dbby');
    expect(s.registry.checkRef('filey')).toEqual({ name: 'Filey' });
    expect(s.registry.checkRef('DBBY')).toEqual({ name: 'dbby' });
    expect(s.registry.checkRef('ghost')).toMatchObject({ error: { code: 'INVALID_INPUT', field: 'agent' } });
    s.config.source = 'db';
    expect(s.registry.checkRef('filey')).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  });
});

describe('saving (AC20, AC21)', () => {
  test.each([
    ['both', 'file', 'file'],
    ['both', 'db', 'db'],
    ['db', 'file', 'db'],
    ['files', 'db', 'file'],
  ] as const)('new agent in %s mode with saveTo %s goes to the %s source', (source, saveTo, expected) => {
    const s = setup({ source, saveTo });
    expect(s.ok(s.registry.create({ name: 'fresh', instructions: 'Hi' })).source).toBe(expected);
    expect(s.files()).toEqual(expected === 'file' ? ['fresh.md'] : []);
  });

  test('existing agents save in place, whatever saveTo says', () => {
    const s = setup({ source: 'both', saveTo: 'file' });
    s.dbAgent('dbby');
    s.putFile('filey.md', fileText('filey', 'old body', 'model: gpt-x\n'));
    const savedDb = s.ok(s.registry.update('dbby', { name: 'dbby', instructions: 'new db', description: 'd' }));
    expect(savedDb).toMatchObject({ source: 'db', instructions: 'new db' });
    expect(s.files()).toEqual(['filey.md']);
    const savedFile = s.ok(s.registry.update('filey', { name: 'filey', instructions: 'new body' }));
    expect(savedFile).toMatchObject({ source: 'file', instructions: 'new body' });
    expect(s.file('filey.md')).toContain('new body');
    expect(s.file('filey.md')).toContain('model: gpt-x');
  });

  test('file agent tool policy is written to frontmatter', () => {
    const s = setup({ source: 'files' });
    s.ok(
      s.registry.create({
        name: 'tools',
        instructions: 'x',
        allowAllTools: false,
        allowedTools: ['Read'],
        blockedTools: ['Bash'],
      }),
    );
    expect(s.registry.find('tools')).toMatchObject({
      allowAllTools: false,
      allowedTools: ['Read'],
      blockedTools: ['Bash'],
    });
  });

  test('an invalid name is rejected', () => {
    const s = setup({ source: 'files' });
    expect(s.registry.create({ name: 'a b', instructions: 'x' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', field: 'name' },
    });
  });
});

describe('NAME_TAKEN across sources (AC25)', () => {
  test('creating in either source fails when the other holds the name (case-insensitive)', () => {
    const s = setup({ source: 'both', saveTo: 'db' });
    s.putFile('filey.md', fileText('filey'));
    s.dbAgent('dbby');
    expect(s.registry.create({ name: 'FILEY', instructions: 'x' })).toEqual({
      ok: false,
      error: { code: 'NAME_TAKEN', name: 'FILEY' },
    });
    s.config.saveTo = 'file';
    expect(s.registry.create({ name: 'DBBY', instructions: 'x' })).toEqual({
      ok: false,
      error: { code: 'NAME_TAKEN', name: 'DBBY' },
    });
    expect(s.files()).toEqual(['filey.md']);
  });

  test('shadowed DB agents, duplicate file names and invalid-file stems also hold their names', () => {
    const s = setup({ source: 'both', saveTo: 'file' });
    s.dbAgent('shadowed');
    s.putFile('shadowed.md', fileText('shadowed'));
    s.putFile('d1.md', fileText('twin'));
    s.putFile('d2.md', fileText('twin'));
    s.putFile('broken.md', '---\nname: [unclosed\n---\nx');
    for (const name of ['SHADOWED', 'Twin', 'broken']) {
      for (const saveTo of ['file', 'db'] as const) {
        s.config.saveTo = saveTo;
        expect(s.registry.create({ name, instructions: 'x' })).toMatchObject({
          ok: false,
          error: { code: 'NAME_TAKEN' },
        });
      }
    }
  });

  test('renaming across sources fails with NAME_TAKEN and changes nothing', () => {
    const s = setup({ source: 'both' });
    s.putFile('filey.md', fileText('filey'));
    s.dbAgent('dbby');
    expect(s.registry.update('dbby', { name: 'Filey', instructions: 'x' })).toMatchObject({
      ok: false,
      error: { code: 'NAME_TAKEN' },
    });
    expect(s.registry.update('filey', { name: 'DBBY', instructions: 'x' })).toMatchObject({
      ok: false,
      error: { code: 'NAME_TAKEN' },
    });
    expect(s.files()).toEqual(['filey.md']);
    expect(s.registry.find('dbby')?.name).toBe('dbby');
  });
});

describe('renaming a file agent (AC26, AC27)', () => {
  function references(s: ReturnType<typeof setup>, name: string) {
    s.registry.assign('pages', 'mr-watch', name);
    s.db
      .prepare(
        `INSERT INTO watches (kind, target_url, normalized_target, repository, title, state, created_at, updated_at, agent)
         VALUES ('mr', 'u', 'n', 'pages', 't', 'active', 1, 1, ?)`,
      )
      .run(name);
    s.db
      .prepare(
        `INSERT INTO chat_sessions (mode, repository, provider, model, agent, created_at, last_activity_at)
         VALUES ('interactive', 'pages', 'copilot', 'm', ?, 1, 1)`,
      )
      .run(name);
    s.db
      .prepare(
        `INSERT INTO runs (repository, status, trigger, priority, reason, model, queued_at, agent)
         VALUES ('pages', 'queued', 'manual', 1, 'r', 'm', 1, ?), ('pages', 'finished', 'manual', 1, 'r', 'm', 1, ?)`,
      )
      .run(name, name);
  }
  const refs = (s: ReturnType<typeof setup>) => ({
    assignment: s.db.prepare("SELECT agent FROM agent_assignments WHERE repository = 'pages'").pluck().get(),
    watch: s.db.prepare('SELECT agent FROM watches').pluck().get(),
    chat: s.db.prepare('SELECT agent FROM chat_sessions').pluck().get(),
    runs: s.db.prepare('SELECT agent FROM runs ORDER BY id').pluck().all(),
  });

  test('renames the file when its stem equalled the name, moves references and records an alias', () => {
    const s = setup({ source: 'both' });
    s.putFile('old.md', fileText('old'));
    references(s, 'old');
    const saved = s.ok(s.registry.update('old', { name: 'new', instructions: 'new body', description: 'd' }));
    expect(saved).toMatchObject({ name: 'new', source: 'file', instructions: 'new body' });
    expect(s.files()).toEqual(['new.md']);
    expect(refs(s)).toEqual({ assignment: 'new', watch: 'new', chat: 'new', runs: ['new', 'old'] });
    expect(s.db.prepare('SELECT old_name, new_name FROM agent_renames').all()).toEqual([
      { old_name: 'old', new_name: 'new' },
    ]);
  });

  test('keeps the file name when the stem differs from the agent name', () => {
    const s = setup({ source: 'files' });
    s.putFile('custom-file.md', fileText('old'));
    references(s, 'old');
    s.ok(s.registry.update('old', { name: 'new', instructions: 'x' }));
    expect(s.files()).toEqual(['custom-file.md']);
    expect(s.registry.find('new')?.path).toBe(path.join(dir, 'custom-file.md'));
    expect(refs(s).assignment).toBe('new');
  });

  test('chains aliases over several renames (AC24)', () => {
    const s = setup({ source: 'files' });
    s.putFile('a.md', fileText('a'));
    s.ok(s.registry.update('a', { name: 'b', instructions: 'x' }));
    s.ok(s.registry.update('b', { name: 'c', instructions: 'x' }));
    expect(s.registry.find('a')?.name).toBe('c');
  });

  test('a case-only rename records no alias', () => {
    const s = setup({ source: 'files' });
    s.putFile('old.md', fileText('old'));
    s.ok(s.registry.update('old', { name: 'Old', instructions: 'x' }));
    expect(s.db.prepare('SELECT COUNT(*) FROM agent_renames').pluck().get()).toBe(0);
  });

  test('if the file rename fails nothing changes: no references, alias, or content', () => {
    const s = setup({ source: 'files' });
    s.putFile('old.md', fileText('old', 'keep me'));
    fs.mkdirSync(path.join(dir, 'new.md')); // not an agent, but the file name is taken
    references(s, 'old');
    const before = refs(s);
    const result = s.registry.update('old', { name: 'new', instructions: 'changed' });
    expect(result.ok).toBe(false);
    expect(refs(s)).toEqual(before);
    expect(s.db.prepare('SELECT COUNT(*) FROM agent_renames').pluck().get()).toBe(0);
    expect(s.file('old.md')).toContain('keep me');
    expect(s.registry.find('old')?.name).toBe('old');
  });

  test('renaming a shadowing file agent moves its references; the DB twin then holds the old name (B3)', () => {
    const s = setup({ source: 'both' });
    s.dbAgent('old');
    s.putFile('old.md', fileText('old'));
    references(s, 'old');
    s.ok(s.registry.update('old', { name: 'new', instructions: 'x' }));
    expect(refs(s).assignment).toBe('new');
    expect(s.db.prepare('SELECT old_name, new_name FROM agent_renames').all()).toEqual([
      { old_name: 'old', new_name: 'new' },
    ]);
    // The live holder of the old name (the DB twin) beats the alias.
    expect(s.registry.find('old')).toMatchObject({ source: 'db' });
    expect(s.registry.find('new')).toMatchObject({ source: 'file' });
  });

  test('renaming a DB agent in both mode moves references and records an alias (shared logic)', () => {
    const s = setup({ source: 'both' });
    s.dbAgent('old');
    references(s, 'old');
    s.ok(s.registry.update('old', { name: 'new', instructions: 'x' }));
    expect(refs(s).assignment).toBe('new');
    expect(s.registry.find('old')?.name).toBe('new');
  });
});

describe('deleting (AC28)', () => {
  test('deleting a file agent removes the file and clears the assignments that named it', () => {
    const s = setup({ source: 'files' });
    s.putFile('gone.md', fileText('gone'));
    s.registry.assign('pages', 'mr-watch', 'gone');
    const cleared = s.ok(s.registry.delete('gone'));
    expect(cleared).toEqual<AgentAssignment[]>([{ repository: 'pages', workflowType: 'mr-watch', agent: 'gone' }]);
    expect(s.files()).toEqual([]);
    expect(s.registry.listAssignments().find((a) => a.repository === 'pages')?.agent).toBeNull();
  });

  test('keeps references whose name another source still holds', () => {
    const s = setup({ source: 'both' });
    s.dbAgent('twin');
    s.putFile('twin.md', fileText('twin'));
    s.registry.assign('pages', 'mr-watch', 'twin');
    expect(s.ok(s.registry.delete('twin'))).toEqual([]);
    expect(s.files()).toEqual([]);
    expect(s.registry.listAssignments().find((a) => a.repository === 'pages')?.agent).toBe('twin');
    expect(s.registry.find('twin')).toMatchObject({ source: 'db' });
    // Now the DB agent is the last holder: deleting it clears the reference.
    expect(s.ok(s.registry.delete('twin'))).toHaveLength(1);
    expect(s.registry.listAssignments().find((a) => a.repository === 'pages')?.agent).toBeNull();
  });

  test('deleting a shadowed DB agent leaves the file agent and references untouched', () => {
    const s = setup({ source: 'both' });
    s.dbAgent('twin');
    s.putFile('twin.md', fileText('twin'));
    s.registry.assign('pages', 'mr-watch', 'twin');
    expect(s.ok(s.registry.delete('twin', { source: 'db' }))).toEqual([]);
    expect(s.files()).toEqual(['twin.md']);
    expect(s.registry.listAssignments().find((a) => a.repository === 'pages')?.agent).toBe('twin');
    expect(s.db.prepare("SELECT COUNT(*) FROM agents WHERE name = 'twin'").pluck().get()).toBe(0);
  });

  test('a missing agent is NOT_FOUND', () => {
    const s = setup({ source: 'both' });
    expect(s.registry.delete('nope')).toEqual({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('Export to file (AC23)', () => {
  test.each(['db', 'both'] as const)('copies a DB agent to the folder in %s mode and keeps the DB row', (source) => {
    const s = setup({ source });
    s.dbAgent('Exportee', {
      description: 'Does things',
      instructions: 'Do them well',
      allowAllTools: false,
      allowedTools: ['Read'],
      blockedTools: ['Bash'],
    });
    const exported = s.ok(s.registry.exportToFile('exportee'));
    expect(exported).toMatchObject({
      source: 'file',
      name: 'Exportee',
      description: 'Does things',
      instructions: 'Do them well',
    });
    expect(s.files()).toEqual(['Exportee.md']);
    expect(s.file('Exportee.md')).toContain('description: Does things');
    expect(s.db.prepare("SELECT COUNT(*) FROM agents WHERE name = 'Exportee'").pluck().get()).toBe(1);
    s.config.source = 'both';
    expect(s.registry.find('Exportee')).toMatchObject({
      source: 'file',
      allowedTools: ['Read'],
      blockedTools: ['Bash'],
    });
    expect(s.registry.list().find((a) => a.source === 'db')).toMatchObject({ shadowed: true });
  });

  test('honours allowAllTools as stored: no tool keys even with a hidden allow-list', () => {
    const s = setup({ source: 'db' });
    s.dbAgent('wide', { allowAllTools: true, allowedTools: ['Read'], blockedTools: ['Bash'] });
    s.ok(s.registry.exportToFile('wide'));
    const text = s.file('wide.md');
    expect(text).not.toContain('allowedTools');
    expect(text).not.toContain('tools:');
    expect(text).toContain('blockedTools');
  });

  test('is unavailable in files mode', () => {
    const s = setup({ source: 'files' });
    s.dbAgent('x');
    expect(s.registry.exportToFile('x')).toMatchObject({ ok: false });
    expect(s.files()).toEqual([]);
  });

  test('fails when the file or the name already exists; nothing is overwritten', () => {
    const s = setup({ source: 'both' });
    s.dbAgent('taken');
    s.putFile('taken.md', 'precious');
    expect(s.registry.exportToFile('taken')).toMatchObject({ ok: false, error: { code: 'NAME_TAKEN' } });
    expect(s.file('taken.md')).toBe('precious');
    s.dbAgent('other');
    s.putFile('whatever.md', fileText('OTHER'));
    expect(s.registry.exportToFile('other')).toMatchObject({ ok: false, error: { code: 'NAME_TAKEN' } });
    expect(s.db.prepare('SELECT COUNT(*) FROM agents').pluck().get()).toBe(2);
  });

  test('an unknown agent is NOT_FOUND', () => {
    const s = setup({ source: 'db' });
    expect(s.registry.exportToFile('ghost')).toEqual({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('conflicts with edits made outside Automator (AC20)', () => {
  test('update with the loaded hash fails with CONFLICT when the file changed since, leaving it untouched', () => {
    const s = setup({ source: 'files' });
    s.putFile('filey.md', fileText('filey', 'original'));
    const loaded = s.registry.get('filey')!;
    fs.writeFileSync(path.join(dir, 'filey.md'), fileText('filey', 'edited by hand'));
    const result = s.registry.update('filey', { name: 'filey', instructions: 'mine' }, { expectedHash: loaded.hash });
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(s.file('filey.md')).toContain('edited by hand');
  });

  test('a rename with a stale hash also conflicts and changes nothing', () => {
    const s = setup({ source: 'files' });
    s.putFile('old.md', fileText('old'));
    s.registry.assign('pages', 'mr-watch', 'old');
    const loaded = s.registry.get('old')!;
    fs.writeFileSync(path.join(dir, 'old.md'), fileText('old', 'edited'));
    const result = s.registry.update('old', { name: 'new', instructions: 'x' }, { expectedHash: loaded.hash });
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(s.files()).toEqual(['old.md']);
    expect(s.registry.listAssignments().find((a) => a.repository === 'pages')?.agent).toBe('old');
    expect(s.db.prepare('SELECT COUNT(*) FROM agent_renames').pluck().get()).toBe(0);
  });

  test('the current hash saves normally, and no hash keeps the old behaviour', () => {
    const s = setup({ source: 'files' });
    s.putFile('filey.md', fileText('filey', 'original'));
    const loaded = s.registry.get('filey')!;
    s.ok(s.registry.update('filey', { name: 'filey', instructions: 'one' }, { expectedHash: loaded.hash }));
    s.ok(s.registry.update('filey', { name: 'filey', instructions: 'two' }));
    expect(s.file('filey.md')).toContain('two');
  });

  test('DB agents honour expectedHash too', () => {
    const s = setup({ source: 'db' });
    const created = s.dbAgent('dbby');
    s.ok(s.registry.update('dbby', { name: 'dbby', instructions: 'other' }));
    expect(
      s.registry.update('dbby', { name: 'dbby', instructions: 'mine' }, { expectedHash: created.hash }),
    ).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
  });
});

describe('rename ordering: DB first, then the file (B1, B2)', () => {
  const refs = (s: ReturnType<typeof setup>) => ({
    assignment: s.db.prepare("SELECT agent FROM agent_assignments WHERE repository = 'pages'").pluck().get(),
    aliases: s.db.prepare('SELECT COUNT(*) FROM agent_renames').pluck().get(),
  });

  test('an abort in the DB step leaves the file and references untouched', () => {
    const s = setup({ source: 'files' });
    s.putFile('old.md', fileText('old', 'keep'));
    s.registry.assign('pages', 'mr-watch', 'old');
    s.db.exec("CREATE TRIGGER fail_alias BEFORE INSERT ON agent_renames BEGIN SELECT RAISE(ABORT, 'no alias'); END");
    expect(s.registry.update('old', { name: 'new', instructions: 'x' }).ok).toBe(false);
    expect(s.files()).toEqual(['old.md']);
    expect(s.file('old.md')).toContain('keep');
    expect(refs(s)).toEqual({ assignment: 'old', aliases: 0 });
  });

  test('a failed commit leaves the file and references untouched', () => {
    const s = setup({ source: 'files' });
    s.putFile('old.md', fileText('old'));
    s.registry.assign('pages', 'mr-watch', 'old');
    s.db.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TABLE child (p INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER bad_commit AFTER INSERT ON agent_renames BEGIN INSERT INTO child VALUES (42); END;`);
    expect(s.registry.update('old', { name: 'new', instructions: 'x' }).ok).toBe(false);
    expect(s.files()).toEqual(['old.md']);
    expect(refs(s)).toEqual({ assignment: 'old', aliases: 0 });
  });

  test('a crash between the DB step and the file step is safe: the old name still resolves, the new one once renamed', () => {
    const s = setup({ source: 'files' });
    s.putFile('old.md', fileText('old'));
    // Step (a) committed, the process died before step (b).
    s.db.prepare("INSERT INTO agent_renames (old_name, new_name, renamed_at) VALUES ('old', 'new', 1)").run();
    expect(s.registry.find('old')).toMatchObject({ name: 'old', source: 'file' });
    expect(s.registry.find('new')).toMatchObject({ name: 'old' }); // via the reverse alias
    // The file is renamed later (by retrying the save).
    fs.renameSync(path.join(dir, 'old.md'), path.join(dir, 'new.md'));
    fs.writeFileSync(path.join(dir, 'new.md'), fileText('new'));
    expect(s.registry.find('new')).toMatchObject({ name: 'new' });
    expect(s.registry.find('old')).toMatchObject({ name: 'new' });
  });
});

describe('self-healing after an interrupted rename (NEW-2, NEW-4)', () => {
  const alias = (s: ReturnType<typeof setup>, from: string, to: string) =>
    s.db.prepare('INSERT INTO agent_renames (old_name, new_name, renamed_at) VALUES (?, ?, 1)').run(from, to);

  test('with only step (a) done, the new name resolves to the file still named by the old one', () => {
    const s = setup({ source: 'files' });
    s.putFile('a.md', fileText('a'));
    s.registry.assign('pages', 'mr-watch', 'b');
    alias(s, 'a', 'b');
    expect(s.registry.find('b')).toMatchObject({ name: 'a', source: 'file' });
    expect(s.registry.resolve('pages', 'mr-watch').agent).toMatchObject({ name: 'a' });
    expect(s.registry.resolve('pages', 'mr-watch', 'b').missingAgent).toBeNull();
  });

  test('once the rename completes (a retry), resolution is normal and the live holder wins', () => {
    const s = setup({ source: 'files' });
    s.putFile('a.md', fileText('a'));
    alias(s, 'a', 'b');
    s.ok(s.registry.update('a', { name: 'b', instructions: 'x' }));
    expect(s.registry.find('b')).toMatchObject({ name: 'b' });
    expect(s.registry.find('a')).toMatchObject({ name: 'b' });
    expect(s.files()).toEqual(['b.md']);
  });

  test('a live holder of the new name is never replaced by the reverse alias', () => {
    const s = setup({ source: 'both' });
    s.putFile('a.md', fileText('a'));
    s.dbAgent('b');
    alias(s, 'a', 'b');
    expect(s.registry.find('b')).toMatchObject({ name: 'b', source: 'db' });
  });

  test('stays fail-closed when several different live agents are old names of it', () => {
    const s = setup({ source: 'files' });
    s.putFile('a.md', fileText('a'));
    s.putFile('c.md', fileText('c'));
    alias(s, 'a', 'b');
    alias(s, 'c', 'b');
    expect(s.registry.find('b')).toBeNull();
  });

  test('a rename whose compensation failed still resolves (references on the new name, file on the old)', () => {
    const s = setup({ source: 'files' });
    s.putFile('old.md', fileText('old'));
    s.registry.assign('pages', 'mr-watch', 'old');
    // Step (a) committed; step (b) and the compensation never ran.
    s.db.prepare("UPDATE agent_assignments SET agent = 'new' WHERE repository = 'pages'").run();
    alias(s, 'old', 'new');
    expect(s.registry.resolve('pages', 'mr-watch').agent).toMatchObject({ name: 'old', source: 'file' });
  });

  test('undoing a failed rename does not touch a dangling reference that already named the target', () => {
    const s = setup({ source: 'files' });
    s.putFile('old.md', fileText('old'));
    fs.mkdirSync(path.join(dir, 'new.md')); // makes the file step fail after step (a)
    s.registry.assign('pages', 'mr-watch', 'old');
    s.registry.assign('pages', 'jira-watch', 'new'); // dangling: no agent called new
    expect(s.registry.update('old', { name: 'new', instructions: 'x' }).ok).toBe(false);
    const agents = Object.fromEntries(s.registry.listAssignments().map((a) => [a.workflowType, a.agent]));
    expect(agents['mr-watch']).toBe('old');
    expect(agents['jira-watch']).toBe('new');
  });
});
