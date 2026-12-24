import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { SUB_AGENT_SUPPORT, type AgentAssignment, type RegisteredAgent, type WorkflowType } from '@core/index';
import en from '../../messages/en.json';
import { AgentSettings, buildAgentDeletionMessage } from './AgentSettings';
import { SubAgentSupport } from './SubAgentSupport';

const t = createTranslator({ locale: 'en', messages: en, namespace: 'AgentSettings' });

vi.mock('../actions/agents', () => ({ deleteAgent: () => {}, exportAgentToFile: () => {} }));

test('buildAgentDeletionMessage lists every affected slot', () => {
  const references: AgentAssignment[] = [
    { repository: null, workflowType: 'mr-watch', agent: 'Reviewer' },
    { repository: 'api', workflowType: 'free-adhoc', agent: 'Reviewer' },
    { repository: 'pages', workflowType: 'jira-watch', agent: 'Reviewer' },
  ];
  const labels = new Map<WorkflowType, string>([
    ['mr-watch', 'Merge Request Automation'],
    ['jira-watch', 'Jira Automation'],
    ['free-adhoc', 'Free Adhoc'],
  ]);

  expect(buildAgentDeletionMessage('Reviewer', references, labels, t)).toBe(
    'Delete Agent "Reviewer"? It is assigned to: Default · Merge Request Automation; api · Free Adhoc; pages · Jira Automation. Each of these slots will have no Agent and block Runs until you assign another one.',
  );
});

test('buildAgentDeletionMessage preserves the unassigned wording', () => {
  expect(buildAgentDeletionMessage('Reviewer', [], new Map(), t)).toBe(
    'Delete Agent "Reviewer"? It is not assigned anywhere.',
  );
});

test('buildAgentDeletionMessage warns about open Automations and Chats that would dangle', () => {
  expect(buildAgentDeletionMessage('Reviewer', [], new Map(), t, { automations: 2, chats: 1 })).toBe(
    'Delete Agent "Reviewer"? It is not assigned anywhere. 2 open Automations and 1 open Chat name this Agent and will fail with AGENT_NOT_FOUND.',
  );
});

const html = (node: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(
    // eslint-disable-next-line react/no-children-prop -- the provider's props type requires children
    createElement(NextIntlClientProvider, { locale: 'en', messages: en, children: node }),
  );

const agent = (name: string, extra: Partial<RegisteredAgent> = {}): RegisteredAgent => ({
  name,
  description: '',
  instructions: 'Do it.',
  allowAllTools: true,
  allowedTools: [],
  blockedTools: [],
  source: 'db',
  hash: `hash-${name}`,
  shadowed: false,
  id: 1,
  path: null,
  updatedAt: 0,
  ...extra,
});

const settings = (props: Partial<Parameters<typeof AgentSettings>[0]> = {}) =>
  html(
    createElement(AgentSettings, {
      agents: [],
      assignments: [],
      templates: [],
      repositories: [],
      workflows: [{ type: 'mr-watch', label: 'MR' }],
      mode: 'both',
      problems: [],
      ...props,
    }),
  );

test('each Agent shows its source, and a shadowed DB Agent says why it is not offered (AC32)', () => {
  const markup = settings({
    agents: [
      agent('filey', { source: 'file', id: null, path: '/a/filey.md' }),
      agent('dup', { source: 'file', id: null, path: '/a/dup.md' }),
      agent('dup', { shadowed: true }),
      agent('plain'),
    ],
  });
  expect(markup).toContain(`>${en.AgentSettings.sourceFile}<`);
  expect(markup).toContain(`>${en.AgentSettings.sourceDb}<`);
  expect(markup.match(new RegExp(`>${en.AgentSettings.shadowed}<`, 'g'))).toHaveLength(1);
  expect(markup).toContain(en.AgentSettings.shadowedNote);
});

test('a shadowed DB Agent is edited and deleted as the DB Agent, never as the file holder (AC32)', () => {
  const markup = settings({ agents: [agent('dup', { source: 'file', id: null }), agent('dup', { shadowed: true })] });
  expect(markup).toContain('name="source" value="db"');
  expect(markup).toContain('name="source" value="file"');
});

test('the shadowed Agent is not offered in the assignment selects', () => {
  const markup = settings({ agents: [agent('dup', { source: 'file', id: null }), agent('dup', { shadowed: true })] });
  const select = /<select[^>]*id="default-mr-watch"[\s\S]*?<\/select>/.exec(markup)![0];
  expect(select.match(/<option[^>]*value="dup"/g)).toHaveLength(1);
});

test('Export to file is offered for DB Agents in db and both modes, not in files mode (AC27)', () => {
  const agents = [agent('dbby'), agent('filey', { source: 'file', id: null })];
  for (const mode of ['db', 'both'] as const) {
    expect(settings({ agents, mode }).match(new RegExp(en.AgentSettings.exportToFile, 'g'))).toHaveLength(1);
  }
  expect(settings({ agents, mode: 'files' })).not.toContain(en.AgentSettings.exportToFile);
});

test('invalid and duplicate files are listed in a Problems panel, and the panel is absent without any (AC32)', () => {
  const markup = settings({
    problems: [
      { kind: 'invalid', path: '/a/broken.md', reason: 'Unparsable frontmatter' },
      { kind: 'duplicate', name: 'twin', paths: ['/a/twin-a.md', '/a/twin-b.md'] },
    ],
  });
  expect(markup).toContain(en.AgentSettings.problemsHeading);
  expect(markup).toContain('/a/broken.md');
  expect(markup).toContain('Unparsable frontmatter');
  expect(markup).toContain('/a/twin-a.md');
  expect(markup).toContain('/a/twin-b.md');
  expect(settings()).not.toContain(en.AgentSettings.problemsHeading);
});

test('the page says edits affect new Interactive Chats only (AC17)', () => {
  expect(settings()).toContain(en.AgentSettings.interactiveNote);
  expect(en.AgentSettings.interactiveNote).toMatch(/new Interactive Chats/);
});

test('the sub-agent table lists every provider with its support and enforcement gaps', () => {
  const markup = html(createElement(SubAgentSupport, { support: SUB_AGENT_SUPPORT }));
  expect(markup).toContain(en.AgentSettings.subAgentsHeading);
  for (const provider of Object.keys(SUB_AGENT_SUPPORT)) {
    expect(markup.toLowerCase()).toContain(provider === 'claude-code' ? 'claude code' : provider);
  }
  expect(markup.match(new RegExp(`>${en.AgentSettings.supported}<`, 'g'))).toHaveLength(
    Object.values(SUB_AGENT_SUPPORT).reduce(
      (n, s) => n + Number(s.oneShot) + Number(s.interactive && s.interactiveUnverified !== true),
      0,
    ),
  );
  // Claude Code Chats pass the sub-agents through an unverified ACP `_meta` assumption.
  expect(SUB_AGENT_SUPPORT['claude-code'].interactiveUnverified).toBe(true);
  expect(markup).toContain(`>${en.AgentSettings.unverified}<`);
  expect(markup).toContain(en.AgentSettings.gapCodex);
  expect(markup).toContain(en.AgentSettings.limitCopilot);
});

test('a shadowed DB Agent and its file holder render forms with unique element ids', () => {
  const markup = settings({ agents: [agent('dup', { source: 'file', id: null }), agent('dup', { shadowed: true })] });
  const ids = [...markup.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  expect(ids.length).toBeGreaterThan(10);
  expect(new Set(ids).size).toBe(ids.length);
});
