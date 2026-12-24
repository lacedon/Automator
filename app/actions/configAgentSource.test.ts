import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createCore, readEditableConfig, type Core } from '@core/index';
import { fakeClock } from '../../test/helpers/clock';
import { testConfig } from '../../test/helpers/config';
import { insertWatch } from '../../test/helpers/db';

const holder = vi.hoisted(() => ({ core: null as unknown, admin: true }));
vi.mock('../lib/core', () => ({ getCore: () => holder.core }));
vi.mock('../lib/guard', () => ({
  requireAdmin: async () => (holder.admin ? { ok: true, userId: 1 } : { ok: false, error: { code: 'FORBIDDEN' } }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const { saveConfig, agentSourceChangeImpact } = await import('./config');

let core: Core;
let configPath: string;

const base = {
  dataDir: './data',
  providers: { copilot: { bin: 'copilot', defaultModel: 'claude-sonnet-4.5', models: ['claude-sonnet-4.5'] } },
  repositories: { pages: { folder: './pages', gitlab: 'corp', jira: 'corp', validate: [] } },
  gitlab: { corp: { host: 'https://gitlab.example.com', tokenEnv: 'GITLAB_TOKEN' } },
  jira: { enabled: false, connections: {} },
  agents: { source: 'db', dir: '~/.agents/agents', saveTo: 'db' },
};

beforeEach(() => {
  holder.admin = true;
  const config = testConfig();
  core = createCore(
    config,
    { clock: fakeClock(), notifier: { async notifyNeedsYou() {} } },
    { repositories: config.repositories },
  );
  holder.core = core;
  configPath = path.join(config.configDir, 'automator.config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({ ...base, agents: { ...base.agents, dir: path.join(config.configDir, 'agents') } }),
  );
  vi.stubEnv('AUTOMATOR_CONFIG', configPath);
  // One Agent each of a Automation, an assignment and an open Chat, all resolving through the DB today.
  core.db.prepare('DELETE FROM agent_assignments').run();
  core.db.prepare('DELETE FROM agents').run();
  core.agents.create({ name: 'alpha', instructions: 'x' });
  core.agents.assign(null, 'mr-watch', 'alpha');
  const id = insertWatch(core.db, {});
  core.db.prepare('UPDATE watches SET agent = ? WHERE id = ?').run('alpha', id);
  core.db
    .prepare(
      `INSERT INTO chat_sessions (mode, repository, provider, model, agent, created_at, last_activity_at)
       VALUES ('interactive', 'pages', 'claude-code', 'm', 'alpha', 1, 1)`,
    )
    .run();
});
afterEach(() => {
  core.close();
  vi.unstubAllEnvs();
});

const submit = (source: string, confirmed = false): FormData => {
  const values = readEditableConfig(configPath);
  const data = new FormData();
  data.set('config', JSON.stringify({ ...values, agents: { ...values.agents!, source } }));
  if (confirmed) data.set('confirmAgentSource', 'yes');
  return data;
};

test('previewing a changed source reports what would no longer resolve (AC34)', async () => {
  const values = readEditableConfig(configPath);
  expect(await agentSourceChangeImpact({ ...values.agents!, source: 'files' })).toEqual({
    ok: true,
    value: { automations: 1, assignments: 1, chats: 1 },
  });
});

test('previewing an unchanged source has nothing to confirm', async () => {
  const values = readEditableConfig(configPath);
  expect(await agentSourceChangeImpact(values.agents!)).toEqual({ ok: true, value: null });
});

test('saveConfig refuses a changed source until the impact is confirmed, naming the counts', async () => {
  const before = fs.readFileSync(configPath, 'utf8');
  const result = await saveConfig(null, submit('files'));
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT', field: 'agents.source' },
  });
  // A coded message, so the error box can translate it.
  expect(JSON.stringify(result)).toContain('agentSourceImpact:1,1,1');
  expect(fs.readFileSync(configPath, 'utf8')).toBe(before);
});

test('saveConfig saves a changed source once confirmed, and an unchanged source without asking', async () => {
  expect(await saveConfig(null, submit('db'))).toBeNull();
  expect(await saveConfig(null, submit('files', true))).toBeNull();
  expect(readEditableConfig(configPath).agents?.source).toBe('files');
});

test('only an administrator can preview or save an agents source change', async () => {
  holder.admin = false;
  const values = readEditableConfig(configPath);
  expect(await agentSourceChangeImpact({ ...values.agents!, source: 'files' })).toMatchObject({
    ok: false,
    error: { code: 'FORBIDDEN' },
  });
  expect(await saveConfig(null, submit('files', true))).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
  expect(readEditableConfig(configPath).agents?.source).toBe('db');
});
