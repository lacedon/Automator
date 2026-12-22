import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { createCore, type Core } from '@core/index';
import en from '../../messages/en.json';
import { AgentSettings } from '../components/AgentSettings';
import { fakeClock } from '../../test/helpers/clock';
import { testConfig } from '../../test/helpers/config';

const holder = vi.hoisted(() => ({ core: null as unknown }));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('../lib/core', () => ({ getCore: () => holder.core }));
vi.mock('../lib/guard', async () => (await import('../lib/guard.mock')).allowAll);
vi.mock('next/cache', () => ({ revalidatePath }));

const { saveAgent, assignAgent, clearRepositoryAgent, saveTemplate, agentDeletionImpact, deleteAgent } =
  await import('./agents');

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
  const result = core.agents.createAgent({ name, instructions });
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
  expect(core.agents.listAgents().at(-1)).toMatchObject({
    name: 'Reviewer',
    instructions: 'Be strict.',
    description: 'Strict reviews',
  });
  expect(revalidatePath).toHaveBeenCalledWith('/', 'layout');
});

test('saveAgent updates an existing Agent, renames it and reports a missing one', async () => {
  const agent = makeAgent('A');
  expect(await saveAgent(null, form({ originalName: 'A', name: 'B', instructions: 'y' }))).toBeNull();
  expect(core.agents.getAgent('B')).toMatchObject({ id: agent.id, name: 'B', instructions: 'y' });
  expect(core.agents.findAgent('A')?.id).toBe(agent.id);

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
  const before = core.agents.listAgents().length;
  const result = await saveAgent(null, form({ name: '  ', instructions: 'keep me' }));
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT', field: 'name' },
    values: { instructions: 'keep me' },
  });
  expect(core.agents.listAgents()).toHaveLength(before);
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
  expect(result.ok && result.value).toEqual([
    { repository: null, workflowType: 'mr-watch', agent: agent.name },
    { repository: 'api', workflowType: 'free-adhoc', agent: agent.name },
    { repository: 'pages', workflowType: 'jira-watch', agent: agent.name },
  ]);
  expect(core.agents.getAgent(agent.name)).not.toBeNull();
  expect(await agentDeletionImpact('ghost')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
});

test('agentDeletionImpact includes references added after an earlier lookup', async () => {
  const agent = makeAgent('A');
  expect(await agentDeletionImpact(agent.name)).toMatchObject({ ok: true, value: [] });

  core.agents.assign('pages', 'jira-watch', agent.name);

  expect(await agentDeletionImpact(agent.name)).toMatchObject({
    ok: true,
    value: [{ repository: 'pages', workflowType: 'jira-watch', agent: agent.name }],
  });
});

test('deleteAgent clears references to blocking null slots and returns them', async () => {
  const agent = makeAgent('A');
  core.agents.assign('pages', 'mr-watch', agent.name);
  const result = await deleteAgent(agent.name);
  expect(result.ok && result.value).toEqual([{ repository: 'pages', workflowType: 'mr-watch', agent: agent.name }]);
  expect(core.agents.getAgent(agent.name)).toBeNull();
  expect(core.agents.resolve('pages', 'mr-watch')).toMatchObject({ agent: null, assignmentScope: 'blocked' });
  expect(await deleteAgent(agent.name)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  expect(await deleteAgent('  ')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
});
