import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { tempDb } from '../../../test/helpers/db';
import { AgentRegistry } from './agentRegistry';

// Lets a test make the file step fail after the file was already renamed.
const fail = vi.hoisted(() => ({ write: false }));
vi.mock('./files/fileAgentStore', async (original) => {
  const actual = await original<typeof import('./files/fileAgentStore')>();
  return {
    ...actual,
    writeAgentFile: (...args: Parameters<typeof actual.writeAgentFile>) => {
      if (fail.write) throw new actual.FileAgentError('INVALID_FILE', 'disk full');
      return actual.writeAgentFile(...args);
    },
  };
});

let root: string;
let cleanup: () => void;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-registry-rename-')));
  fail.write = false;
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  cleanup();
});

test('a failure in the file step after the rename restores references, drops the alias and renames the file back (B1, B2)', () => {
  const t = tempDb();
  cleanup = t.cleanup;
  const dir = path.join(root, 'agents');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'old.md'), '---\nname: old\n---\nkeep me\n');
  const registry = new AgentRegistry({
    db: t.db,
    agentsConfig: () => ({ source: 'files', dir, saveTo: 'file' }),
  });
  t.db.prepare('DELETE FROM agent_renames').run();
  registry.assign('pages', 'mr-watch', 'old');
  fail.write = true;
  const result = registry.update('old', { name: 'new', instructions: 'changed' });
  expect(result.ok).toBe(false);
  expect(fs.readdirSync(dir)).toEqual(['old.md']);
  expect(fs.readFileSync(path.join(dir, 'old.md'), 'utf8')).toContain('keep me');
  expect(fs.readFileSync(path.join(dir, 'old.md'), 'utf8')).toContain('name: old');
  expect(registry.listAssignments().find((a) => a.repository === 'pages')?.agent).toBe('old');
  expect(t.db.prepare('SELECT COUNT(*) FROM agent_renames').pluck().get()).toBe(0);
  expect(registry.find('old')).toMatchObject({ name: 'old' });
});

// A deleted Agent's name must not resolve to an unrelated Agent created later (the backward alias self-healing).
test.each(['db', 'files'] as const)(
  'deleting an Agent drops the aliases that point to it, so a later Agent cannot inherit them (%s)',
  (source) => {
    const t = tempDb();
    cleanup = t.cleanup;
    const dir = path.join(root, 'agents');
    fs.mkdirSync(dir);
    const registry = new AgentRegistry({
      db: t.db,
      agentsConfig: () => ({ source, dir, saveTo: source === 'db' ? 'db' : 'file' }),
    });
    t.db.prepare('DELETE FROM agent_renames').run();
    expect(registry.create({ name: 'A', instructions: 'a' }).ok).toBe(true);
    expect(registry.update('A', { name: 'B', instructions: 'a' }).ok).toBe(true);
    expect(registry.find('A')).toMatchObject({ name: 'B' });
    expect(registry.delete('B').ok).toBe(true);
    expect(t.db.prepare('SELECT COUNT(*) FROM agent_renames').pluck().get()).toBe(0);
    expect(registry.create({ name: 'A', instructions: 'unrelated' }).ok).toBe(true);
    expect(registry.find('B')).toBeNull();
    expect(registry.find('A')).toMatchObject({ name: 'A', instructions: 'unrelated' });
  },
);

test('deleting the last Agent of a rename chain drops the whole chain (A -> B -> C)', () => {
  const t = tempDb();
  cleanup = t.cleanup;
  const registry = new AgentRegistry({ db: t.db, agentsConfig: () => ({ source: 'db', dir: root, saveTo: 'db' }) });
  t.db.prepare('DELETE FROM agent_renames').run();
  registry.create({ name: 'A', instructions: 'a' });
  registry.update('A', { name: 'B', instructions: 'a' });
  registry.update('B', { name: 'C', instructions: 'a' });
  registry.delete('C');
  registry.create({ name: 'B', instructions: 'unrelated' });
  expect(registry.find('A')).toBeNull();
});

test('aliases survive while another source still holds the deleted name', () => {
  const t = tempDb();
  cleanup = t.cleanup;
  const dir = path.join(root, 'agents');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'B.md'), '---\nname: B\n---\nfile B\n');
  const registry = new AgentRegistry({ db: t.db, agentsConfig: () => ({ source: 'both', dir, saveTo: 'db' }) });
  t.db.prepare('DELETE FROM agent_renames').run();
  t.db.prepare("INSERT INTO agents (name, instructions, created_at, updated_at) VALUES ('B', 'db B', 1, 1)").run();
  t.db.prepare("INSERT INTO agent_renames (old_name, new_name, renamed_at) VALUES ('Old', 'B', 1)").run();
  expect(registry.delete('B', { source: 'file' }).ok).toBe(true); // the DB twin still holds B
  expect(t.db.prepare('SELECT COUNT(*) FROM agent_renames').pluck().get()).toBe(1);
  expect(registry.delete('B').ok).toBe(true); // now the DB agent goes
  expect(t.db.prepare('SELECT COUNT(*) FROM agent_renames').pluck().get()).toBe(0);
});
