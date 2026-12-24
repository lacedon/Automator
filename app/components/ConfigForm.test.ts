import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import en from '../../messages/en.json';
import { AgentSourceConfirmation, agentSourceChanged } from './ConfigForm';

vi.mock('../actions/config', () => ({}));

const html = (node: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(
    // eslint-disable-next-line react/no-children-prop -- the provider's props type requires children
    createElement(NextIntlClientProvider, { locale: 'en', messages: en, children: node }),
  );

test('only a changed agents.source needs the confirmation step (AC34)', () => {
  const agents = { source: 'db', dir: 'd', saveTo: 'db' };
  const initial = { agents } as never;
  expect(agentSourceChanged(initial, { agents: { ...agents, dir: 'other' } } as never)).toBe(false);
  expect(agentSourceChanged(initial, { agents: { ...agents, source: 'files' } } as never)).toBe(true);
});

test('the confirmation shows how many Automations, assignments and open Chats would stop resolving', () => {
  const markup = html(
    createElement(AgentSourceConfirmation, {
      impact: { automations: 2, assignments: 1, chats: 0 },
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  expect(markup).toContain('2 Automations');
  expect(markup).toContain('1 assignment');
  expect(markup).toContain('0 open Chats');
  expect(markup).toContain(en.ConfigForm.confirmSourceChange);
  expect(markup).toContain(en.ConfigForm.cancelSourceChange);
});

test('with nothing to lose the confirmation says so', () => {
  const markup = html(
    createElement(AgentSourceConfirmation, {
      impact: { automations: 0, assignments: 0, chats: 0 },
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  expect(markup).toContain(en.ConfigForm.agentSourceNoImpact);
  expect(markup).not.toContain('0 Automations');
});

test('the error box translates the server-side confirmation refusal', async () => {
  const { ErrorBox } = await import('./ErrorBox');
  const markup = html(
    createElement(ErrorBox, {
      error: { code: 'INVALID_INPUT', field: 'agents.source', message: 'agentSourceImpact:2,1,0' },
    }),
  );
  expect(markup).toContain('2 Automations');
  expect(markup).toContain('0 open Chats');
  expect(markup).not.toContain('agentSourceImpact');
});
