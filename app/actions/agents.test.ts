import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { createCore, type Core } from '@core/index';
import en from '../../messages/en.json';
import { AgentForm, AgentSettings } from '../components/AgentSettings';
import { ErrorBox } from '../components/ErrorBox';
import { fakeClock } from '../../test/helpers/clock';
import { testConfig } from '../../test/helpers/config';

const holder = vi.hoisted(() => ({ core: null as unknown }));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('../lib/core', () => ({ getCore: () => holder.core }));
vi.mock('../lib/guard', async () => (await import('../lib/guard.mock')).allowAll);
vi.mock('next/cache', () => ({ revalidatePath }));

const {
  saveAgent,
  assignAgent,
  clearRepositoryAgent,
  saveTemplate,
  agentDeletionImpact,
  deleteAgent,
  exportAgentToFile,
} = await import('./agents');

let core: Core;

beforeEach(() => {
  const config = testConfig();
  core = createCore(
    config,
    { clock: fakeClock(), notifier: { async notifyNeedsYou() {} } },
    { repositories: config.repositories },
  );
  holder.core = core;
  revalidatePath.mockClear();
});

afterEach(() => core.close());

function makeAgent(name: string, instructions = 'x') {
  const result = core.agents.create({ name, instructions });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
}

test('saveAgent creates an Agent and echoes nothing on success', async () => {
  const result = await saveAgent(
    null,
    form({ name: ' Reviewer ', instructions: 'Be strict.', description: 'Strict reviews' }),
  );
  expect(result).toBeNull();
  expect(core.agents.list().at(-1)).toMatchObject({
    name: 'Reviewer',
    instructions: 'Be strict.',
    description: 'Strict reviews',
  });
  expect(revalidatePath).toHaveBeenCalledWith('/', 'layout');
});

test('saveAgent does not keep a hidden allow-list when allow-all is ticked', async () => {
  const result = await saveAgent(
    null,
    form({ name: 'Wide', instructions: 'x', allowAllTools: 'on', allowedTools: 'Read, Grep', blockedTools: 'Bash' }),
  );
  expect(result).toBeNull();
  expect(core.agents.get('Wide')).toMatchObject({ allowAllTools: true, allowedTools: [], blockedTools: ['Bash'] });
});

test('saveAgent updates an existing Agent, renames it and reports a missing one', async () => {
  const agent = makeAgent('A');
  expect(await saveAgent(null, form({ originalName: 'A', name: 'B', instructions: 'y' }))).toBeNull();
  expect(core.agents.get('B')).toMatchObject({ id: agent.id, name: 'B', instructions: 'y' });
  expect(core.agents.find('A')?.id).toBe(agent.id);

  const missing = await saveAgent(null, form({ originalName: 'ghost', name: 'C', instructions: 'y' }));
  expect(missing).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
});

test('saveAgent reports NAME_TAKEN for a create or rename onto an existing name (AC23)', async () => {
  makeAgent('taken');
  makeAgent('other');
  expect(await saveAgent(null, form({ name: 'TAKEN', instructions: 'y' }))).toMatchObject({
    ok: false,
    error: { code: 'NAME_TAKEN', name: 'TAKEN' },
    values: { name: 'TAKEN' },
  });
  expect(await saveAgent(null, form({ originalName: 'other', name: 'taken', instructions: 'y' }))).toMatchObject({
    ok: false,
    error: { code: 'NAME_TAKEN' },
  });
});

test('saveAgent rejects a blank name and keeps the submitted values', async () => {
  const before = core.agents.list().length;
  const result = await saveAgent(null, form({ name: '  ', instructions: 'keep me' }));
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT', field: 'name' },
    values: { instructions: 'keep me' },
  });
  expect(core.agents.list()).toHaveLength(before);
});

test('assignAgent sets default and Repository assignments', async () => {
  core.config.repositories = {};
  const agent = makeAgent('A');
  expect(await assignAgent(null, 'mr-watch', agent.name)).toEqual({ ok: true });
  expect(await assignAgent('pages', 'jira-watch', agent.name)).toEqual({ ok: true });
  expect(core.agents.resolve('api', 'mr-watch').agent?.id).toBe(agent.id);
  expect(core.agents.resolve('pages', 'jira-watch')).toMatchObject({ assignmentScope: 'repository' });
});

test('assignAgent validates Workflow, Repository and Agent', async () => {
  const agent = makeAgent('A');
  const before = core.agents.listAssignments();
  expect(await assignAgent(null, 'bogus', agent.name)).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT', field: 'workflowType' },
  });
  expect(await assignAgent('nope', 'mr-watch', agent.name)).toMatchObject({
    ok: false,
    error: { code: 'UNKNOWN_REPOSITORY', name: 'nope' },
  });
  expect(await assignAgent('pages', 'mr-watch', 'ghost')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  expect(core.agents.listAssignments()).toEqual(before);
});

test('Agent Settings shows actionable status for an invalid persisted Repository', () => {
  const missingFolder = `${core.config.configDir}/missing-agent-repository`;
  core.db
    .prepare(
      `INSERT INTO repositories (name, folder, gitlab, github, jira, validate_json)
       VALUES ('broken', ?, 'corp', NULL, 'missing-jira', '[]')`,
    )
    .run(missingFolder);
  const status = core.repositories.status('broken');
  const markup = renderToStaticMarkup(
    // eslint-disable-next-line react/no-children-prop -- the provider's props type requires children
    createElement(NextIntlClientProvider, {
      locale: 'en',
      messages: en,
      children: createElement(AgentSettings, {
        agents: [],
        assignments: [],
        templates: [],
        repositories: [{ name: 'broken', status }],
        workflows: [{ type: 'mr-watch', label: 'MR Watch' }],
        mode: 'db',
        problems: [],
      }),
    }),
  );

  expect(markup).toContain('Repository setup needs attention');
  expect(markup).toContain(`Folder does not exist: ${missingFolder}`);
  expect(markup).toContain('Unknown Jira connection &quot;missing-jira&quot;');
  expect(markup).not.toContain('GITLAB_TOKEN');
});

test('clearRepositoryAgent removes only the Repository override', async () => {
  const agent = makeAgent('A');
  core.agents.assign('pages', 'mr-watch', agent.name);
  expect(await clearRepositoryAgent('pages', 'mr-watch')).toEqual({ ok: true });
  expect(core.agents.resolve('pages', 'mr-watch').assignmentScope).toBe('default');
  expect(await clearRepositoryAgent('nope', 'mr-watch')).toMatchObject({
    ok: false,
    error: { code: 'UNKNOWN_REPOSITORY' },
  });
});

test('saveTemplate stores, replaces and clears one template per Workflow', async () => {
  expect(await saveTemplate(null, form({ workflowType: 'mr-watch', instructions: ' Shared. ' }))).toBeNull();
  expect(core.agents.getTemplate('mr-watch')?.instructions).toBe(' Shared. ');
  expect(await saveTemplate(null, form({ workflowType: 'mr-watch', instructions: '   ' }))).toBeNull();
  expect(core.agents.getTemplate('mr-watch')).toBeNull();
  expect(await saveTemplate(null, form({ workflowType: 'bogus', instructions: 'x' }))).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT', field: 'workflowType' },
  });
});

test('agentDeletionImpact lists every affected reference without deleting', async () => {
  const agent = makeAgent('A');
  core.agents.assign(null, 'mr-watch', agent.name);
  core.agents.assign('pages', 'jira-watch', agent.name);
  core.agents.assign('api', 'free-adhoc', agent.name);

  const result = await agentDeletionImpact(agent.name);
  expect(result).toMatchObject({ ok: true });
  expect(result.ok && result.value?.assignments).toEqual([
    { repository: null, workflowType: 'mr-watch', agent: agent.name },
    { repository: 'api', workflowType: 'free-adhoc', agent: agent.name },
    { repository: 'pages', workflowType: 'jira-watch', agent: agent.name },
  ]);
  expect(core.agents.get(agent.name)).not.toBeNull();
  expect(await agentDeletionImpact('ghost')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
});

test('agentDeletionImpact includes references added after an earlier lookup', async () => {
  const agent = makeAgent('A');
  expect(await agentDeletionImpact(agent.name)).toMatchObject({ ok: true, value: { assignments: [] } });

  core.agents.assign('pages', 'jira-watch', agent.name);

  expect(await agentDeletionImpact(agent.name)).toMatchObject({
    ok: true,
    value: { assignments: [{ repository: 'pages', workflowType: 'jira-watch', agent: agent.name }] },
  });
});

test('agentDeletionImpact counts the open Automations and Chats that name the Agent', async () => {
  makeAgent('A');
  const watch = (target: string, state: string, name: string) =>
    core.db
      .prepare(
        `INSERT INTO watches (kind, target_url, normalized_target, repository, title, state, created_at, updated_at, agent)
         VALUES ('mr', 'u', ?, 'pages', 't', ?, 1, 1, ?)`,
      )
      .run(target, state, name);
  watch('a', 'active', 'a');
  watch('b', 'closed', 'A');
  watch('c', 'active', 'Other');
  const chat = (closed: number | null, name: string) =>
    core.db
      .prepare(
        `INSERT INTO chat_sessions (mode, repository, provider, model, agent, created_at, last_activity_at, closed_at)
         VALUES ('interactive', 'pages', 'copilot', 'm', ?, 1, 1, ?)`,
      )
      .run(name, closed);
  chat(null, 'A');
  chat(5, 'A');
  chat(null, 'Other');
  expect(await agentDeletionImpact('A')).toMatchObject({ ok: true, value: { automations: 1, chats: 1 } });
});

test('deleteAgent clears references to blocking null slots and returns them', async () => {
  const agent = makeAgent('A');
  core.agents.assign('pages', 'mr-watch', agent.name);
  const result = await deleteAgent(agent.name);
  expect(result.ok && result.value).toEqual([{ repository: 'pages', workflowType: 'mr-watch', agent: agent.name }]);
  expect(core.agents.get(agent.name)).toBeNull();
  expect(core.agents.resolve('pages', 'mr-watch')).toMatchObject({ agent: null, assignmentScope: 'blocked' });
  expect(await deleteAgent(agent.name)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  expect(await deleteAgent('  ')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
});

function fileCore(source: 'db' | 'files' | 'both', saveTo: 'db' | 'file' = 'file') {
  const config = testConfig();
  const dir = path.join(config.configDir, 'agent-files');
  config.agents = { source, dir, saveTo };
  core.close();
  core = createCore(
    config,
    { clock: fakeClock(), notifier: { async notifyNeedsYou() {} } },
    { repositories: config.repositories },
  );
  holder.core = core;
  return dir;
}

test('actions save, rename and delete file agents through the registry', async () => {
  const dir = fileCore('both');
  expect(await saveAgent(null, form({ name: 'filey', instructions: 'From file.' }))).toBeNull();
  expect(fs.readFileSync(path.join(dir, 'filey.md'), 'utf8')).toContain('From file.');
  core.agents.assign('pages', 'mr-watch', 'filey');

  expect(
    await saveAgent(null, form({ originalName: 'filey', name: 'renamed', instructions: 'From file.' })),
  ).toBeNull();
  expect(fs.existsSync(path.join(dir, 'renamed.md'))).toBe(true);
  expect(core.agents.resolve('pages', 'mr-watch').agent).toMatchObject({ name: 'renamed', source: 'file' });

  const deleted = await deleteAgent('renamed');
  expect(deleted.ok && deleted.value).toHaveLength(1);
  expect(fs.existsSync(path.join(dir, 'renamed.md'))).toBe(false);
  expect(core.agents.resolve('pages', 'mr-watch')).toMatchObject({ agent: null, assignmentScope: 'blocked' });
});

test('exportAgentToFile copies a DB agent and reports clashes', async () => {
  const dir = fileCore('both', 'db');
  makeAgent('dbby', 'Body');
  expect(await exportAgentToFile('dbby')).toEqual({ ok: true });
  expect(fs.readFileSync(path.join(dir, 'dbby.md'), 'utf8')).toContain('Body');
  expect(await exportAgentToFile('dbby')).toMatchObject({ ok: false, error: { code: 'NAME_TAKEN' } });
  expect(await exportAgentToFile('ghost')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  expect(core.agents.list().filter((a) => a.name === 'dbby')).toHaveLength(2);
});

test('the forms, MCP resource and assignments of the app see file agents per the config', async () => {
  const dir = fileCore('files');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'filey.md'), '---\nname: filey\ndescription: A file\n---\nBody\n');
  expect(core.read.formOptions(null).agents).toEqual([{ name: 'filey' }]);
  expect(await assignAgent('pages', 'mr-watch', 'filey')).toEqual({ ok: true });
  expect(await assignAgent('pages', 'mr-watch', 'ghost')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
});

test('saveAgent reports a CONFLICT when the file changed after the form loaded it', async () => {
  const dir = fileCore('files');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'filey.md'), '---\nname: filey\n---\nOriginal\n');
  const loaded = core.agents.get('filey')!;
  fs.writeFileSync(path.join(dir, 'filey.md'), '---\nname: filey\n---\nEdited by hand\n');
  const result = await saveAgent(
    null,
    form({ originalName: 'filey', name: 'filey', instructions: 'Mine', expectedHash: loaded.hash }),
  );
  expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
  expect(fs.readFileSync(path.join(dir, 'filey.md'), 'utf8')).toContain('Edited by hand');
  expect(await saveAgent(null, form({ originalName: 'filey', name: 'filey', instructions: 'Mine' }))).toBeNull();
});

function shadowedPair() {
  const dir = fileCore('both', 'db');
  makeAgent('dup', 'db body');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'dup.md'), '---\nname: dup\n---\nfile body\n');
  return dir;
}

test('saveAgent addresses a shadowed DB Agent explicitly and never edits the file holder instead (AC32)', async () => {
  const dir = shadowedPair();
  const shadowed = core.agents.list().find((a) => a.name === 'dup' && a.source === 'db')!;
  expect(
    await saveAgent(
      null,
      form({ originalName: 'dup', source: 'db', name: 'dup', instructions: 'db edited', expectedHash: shadowed.hash }),
    ),
  ).toBeNull();
  expect(core.agents.list().find((a) => a.name === 'dup' && a.source === 'db')?.instructions).toBe('db edited');
  expect(fs.readFileSync(path.join(dir, 'dup.md'), 'utf8')).toContain('file body');

  expect(await saveAgent(null, form({ originalName: 'dup', name: 'dup', instructions: 'file edited' }))).toBeNull();
  expect(fs.readFileSync(path.join(dir, 'dup.md'), 'utf8')).toContain('file edited');
  expect(core.agents.list().find((a) => a.name === 'dup' && a.source === 'db')?.instructions).toBe('db edited');
});

test('deleteAgent and agentDeletionImpact address one source and keep the other holder (AC32)', async () => {
  const dir = shadowedPair();
  expect(await deleteAgent('dup', 'db')).toMatchObject({ ok: true });
  expect(
    core.agents
      .list()
      .filter((a) => a.name === 'dup')
      .map((a) => a.source),
  ).toEqual(['file']);
  expect(fs.existsSync(path.join(dir, 'dup.md'))).toBe(true);
  expect(await agentDeletionImpact('dup', 'db')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
});

test('the edit form submits the source of the Agent it edits', () => {
  shadowedPair();
  for (const agent of core.agents.list()) {
    expect(html(createElement(AgentForm, { agent }))).toContain(`name="source" value="${agent.source}"`);
  }
  expect(html(createElement(AgentForm, {}))).not.toContain('name="source"');
});

const html = (node: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(
    // eslint-disable-next-line react/no-children-prop -- the provider's props type requires children
    createElement(NextIntlClientProvider, { locale: 'en', messages: en, children: node }),
  );

test('the edit form submits the loaded hash of file and DB agents', () => {
  const dir = fileCore('both', 'db');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'filey.md'), '---\nname: filey\n---\nBody\n');
  makeAgent('dbby');
  for (const name of ['filey', 'dbby']) {
    const agent = core.agents.get(name)!;
    expect(html(createElement(AgentForm, { agent }))).toContain(`name="expectedHash" value="${agent.hash}"`);
  }
  expect(html(createElement(AgentForm, {}))).not.toContain('expectedHash');
});

test('a CONFLICT error shows a translated message telling the user to reload', () => {
  const markup = html(createElement(ErrorBox, { error: { code: 'CONFLICT', message: 'raw english detail' } }));
  expect(markup).toContain(en.ErrorBox.conflict);
  expect(markup).not.toContain('raw english detail');
});
