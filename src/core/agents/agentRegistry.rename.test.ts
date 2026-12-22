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
