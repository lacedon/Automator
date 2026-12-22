import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createCore, type Core } from '@core/index';
import { fakeClock } from '../../test/helpers/clock';
import { testConfig } from '../../test/helpers/config';

const holder = vi.hoisted(() => ({ core: null as unknown }));
vi.mock('../lib/core', () => ({ getCore: () => holder.core }));
vi.mock('../lib/guard', () => {
  // A signed-in user without administrator rights.
  const denied = async () => ({ ok: false as const, error: { code: 'FORBIDDEN' as const } });
  return {
    requireAdmin: denied,
    requireWriteOnRepository: denied,
    requireWriteOnWatch: denied,
    requireWriteOnRun: denied,
  };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const { saveAgent, deleteAgent, exportAgentToFile, agentDeletionImpact, assignAgent, saveTemplate } =
  await import('./agents');

let core: Core;
let dir: string;

beforeEach(() => {
  const config = testConfig();
  dir = path.join(config.configDir, 'agent-files');
  config.agents = { source: 'both', dir, saveTo: 'db' };
  core = createCore(
    config,
    { clock: fakeClock(), notifier: { async notifyNeedsYou() {} } },
    { repositories: config.repositories },
  );
  holder.core = core;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'filey.md'), '---\nname: filey\n---\nOriginal\n');
  core.agents.create({ name: 'dbby', instructions: 'x' });
  config.agents.saveTo = 'file';
});
afterEach(() => core.close());

const form = (fields: Record<string, string>): FormData => {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
};
const FORBIDDEN = { ok: false, error: { code: 'FORBIDDEN' } };
const files = () => fs.readdirSync(dir).sort();

// AC28: writing to `agents.dir` needs global administrator rights, checked by every action that can write there.
test('a non-administrator cannot create, edit, delete or export an Agent file', async () => {
  const before = fs.readFileSync(path.join(dir, 'filey.md'), 'utf8');

  expect(await saveAgent(null, form({ name: 'fresh', instructions: 'New' }))).toMatchObject(FORBIDDEN);
  expect(await saveAgent(null, form({ originalName: 'filey', name: 'filey', instructions: 'Hacked' }))).toMatchObject(
    FORBIDDEN,
  );
  expect(await saveAgent(null, form({ originalName: 'filey', name: 'renamed', instructions: 'x' }))).toMatchObject(
    FORBIDDEN,
  );
  expect(await deleteAgent('filey')).toMatchObject(FORBIDDEN);
  expect(await deleteAgent('filey', 'file')).toMatchObject(FORBIDDEN);
  expect(await exportAgentToFile('dbby')).toMatchObject(FORBIDDEN);

  expect(files()).toEqual(['filey.md']);
  expect(fs.readFileSync(path.join(dir, 'filey.md'), 'utf8')).toBe(before);
  expect(core.agents.get('dbby')).not.toBeNull();
});

test('a non-administrator cannot read deletion impact or change assignments and templates', async () => {
  expect(await agentDeletionImpact('filey')).toMatchObject(FORBIDDEN);
  expect(await assignAgent(null, 'mr-watch', 'filey')).toMatchObject(FORBIDDEN);
  expect(await saveTemplate(null, form({ workflowType: 'mr-watch', instructions: 'T' }))).toMatchObject(FORBIDDEN);
});
