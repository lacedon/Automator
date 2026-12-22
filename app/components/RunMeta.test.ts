import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import type { RunDetailView } from '@core/index';
import en from '../../messages/en.json';
import { RunMeta } from './RunMeta';

const file = { path: '', content: null };

function render(run: Record<string, unknown>): string {
  const view = {
    run: {
      id: 1,
      summary: null,
      trigger: 'manual',
      reason: 'r',
      provider: 'claude-code',
      repository: 'pages',
      branch: null,
      status: 'finished',
      queuedAt: 1,
      startedAt: 1,
      endedAt: 2,
      exitCode: 0,
      resolvedAgent: null,
      agentSource: null,
      subAgents: null,
      ...run,
    },
    result: file,
    transcript: file,
    tookMs: 1,
    ticket: null,
  } as unknown as RunDetailView;
  return renderToStaticMarkup(
    // eslint-disable-next-line react/no-children-prop -- the provider's props type requires children
    createElement(NextIntlClientProvider, {
      locale: 'en',
      messages: en,
      children: createElement(RunMeta, { view }),
    }),
  );
}

test('shows the resolved Agent and the sub-agent warnings, notes and withheld Agents of the Run', () => {
  const markup = render({
    resolvedAgent: 'reviewer',
    agentSource: 'file',
    subAgents: {
      provider: 'codex',
      warnings: ['Codex cannot enforce a deny list'],
      notes: ['no sub-agents are available in this Run'],
      exposed: [],
      withheld: [{ name: 'planner', reason: 'no tool in common' }],
    },
  });
  expect(markup).toContain('reviewer');
  expect(markup).toContain('Codex cannot enforce a deny list');
  expect(markup).toContain('no sub-agents are available in this Run');
  expect(markup).toContain('Not exposed: planner (no tool in common)');
});

test('shows nothing about sub-agents when there is nothing to report', () => {
  const markup = render({
    subAgents: { provider: 'pi', warnings: [], notes: [], exposed: ['a'], withheld: [] },
  });
  expect(markup).not.toContain(en.RunMeta.subAgents);
  expect(markup).not.toContain(`>${en.RunMeta.agent}<`);
});
