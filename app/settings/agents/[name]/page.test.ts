import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createCore, type Core } from '@core/index';
import { fakeClock } from '../../../../test/helpers/clock';
import { testConfig } from '../../../../test/helpers/config';

const holder = vi.hoisted(() => ({ core: null as unknown }));
vi.mock('../../../lib/core', () => ({ getCore: () => holder.core }));
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('next/link', () => ({ default: () => null }));
vi.mock('../../../components/AgentSettings', () => ({ AgentForm: () => null }));

const { default: AgentPage } = await import('./page');

let core: Core;
beforeEach(() => {
  const config = testConfig();
  core = createCore(config, { clock: fakeClock(), notifier: { async notifyNeedsYou() {} } });
  holder.core = core;
});
afterEach(() => core.close());

const open = (name: string) => AgentPage({ params: Promise.resolve({ name }), searchParams: Promise.resolve({}) });

test('a malformed percent-escape is not found instead of a server error', async () => {
  await expect(open('%E0%A4%A')).rejects.toThrow('NEXT_NOT_FOUND');
});

test('an encoded name opens its Agent', async () => {
  core.agents.create({ name: 'a.b', instructions: 'x' });
  await expect(open('a.b')).resolves.toBeTruthy();
});
