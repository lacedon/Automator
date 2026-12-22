import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ReactElement } from 'react';
import { createCore, type Core } from '@core/index';
import type { Config } from '@core/config/schema';
import { fakeClock } from '../../../test/helpers/clock';
import { testConfig } from '../../../test/helpers/config';

const holder = vi.hoisted(() => ({ core: null as unknown }));
vi.mock('../../lib/core', () => ({ getCore: () => holder.core }));
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
vi.mock('../../components/AgentSettings', () => ({ AgentSettings: () => null }));
vi.mock('../../components/SubAgentSupport', () => ({ SubAgentSupport: () => null }));

const { default: AgentSettingsPage } = await import('./page');

let core: Core;
let live: Config;

beforeEach(() => {
  const config = testConfig();
  live = config;
  core = createCore(
    config,
    { clock: fakeClock(), notifier: { async notifyNeedsYou() {} } },
    { repositories: config.repositories },
    () => live,
  );
  holder.core = core;
});

afterEach(() => core.close());

async function modeShown(): Promise<unknown> {
  const page = (await AgentSettingsPage()) as ReactElement<{ children: ReactElement<{ mode?: string }>[] }>;
  return page.props.children.find((child) => child.props.mode !== undefined)?.props.mode;
}

test('the Export visibility follows a source switch without a restart', async () => {
  expect(await modeShown()).toBe('db');
  live = { ...live, agents: { ...live.agents, source: 'files' } };
  expect(await modeShown()).toBe('files');
});
