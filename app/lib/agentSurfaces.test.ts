import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TelegramBot, TelegramStore, type TelegramApi } from '@core/index';
import en from '../../messages/en.json';
import { call, read, setup, unwrap, type Harness } from '../api/mcp/testing';
import { AgentSelect } from '../components/AgentSelect';
import { AgentSettings } from '../components/AgentSettings';
import { AdhocForm } from '../components/AdhocForm';
import { WatchForm } from '../components/WatchForm';
import { defaultAgentName } from './defaultAgent';

// AC14: the Agents on offer are the registry's `selectable()` list, whichever surface asks.
vi.mock('./core', async () => {
  const { holder } = await import('../api/mcp/testHolder');
  return { getCore: () => holder.core };
});
vi.mock('./guard', async () => (await import('./guard.mock')).allowAll);
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
}));

const { assignAgent, agentDeletionImpact } = await import('../actions/agents');

type Mode = 'db' | 'files' | 'both';
const MODES: { mode: Mode; offered: string[] }[] = [
  { mode: 'db', offered: ['dbOnly', 'clash', 'twin'] },
  { mode: 'files', offered: ['fileOnly', 'clash'] },
  { mode: 'both', offered: ['dbOnly', 'fileOnly', 'clash'] },
];
// An unreadable file is no Agent in any mode, and a name nobody holds is never offered.
const NEVER = ['broken', 'ghost'];

let h: Harness;

function fixture(mode: Mode): void {
  const dir = h.config.agents.dir;
  const db = h.core.db;
  db.prepare('DELETE FROM agent_assignments').run();
  db.prepare('DELETE FROM agents').run();
  db.prepare('DELETE FROM agent_renames').run();
  // DB Agents are created while the DB is the source, whatever mode the surfaces are then asked in.
  h.config.agents.source = 'db';
  for (const name of ['dbOnly', 'clash', 'twin']) unwrap(h.core.agents.create({ name, instructions: `db ${name}` }));
  fs.mkdirSync(dir, { recursive: true });
  const put = (file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
  put('fileOnly.md', '---\nname: fileOnly\n---\nBody\n');
  put('clash.md', '---\nname: clash\n---\nFile wins\n');
  put('twin-a.md', '---\nname: twin\n---\nA\n');
  put('twin-b.md', '---\nname: Twin\n---\nB\n');
  put('broken.md', '---\nname: [unclosed\n---\nBody\n');
  h.config.agents.source = mode;
}

beforeEach(() => {
  h = setup({ config: { agents: { saveTo: 'db' } } });
  h.config.agents.dir = path.join(h.config.configDir, 'agent-files');
});
afterEach(async () => {
  await h.close();
});

const markup = (node: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(
    // eslint-disable-next-line react/no-children-prop -- the provider's props type requires children
    createElement(NextIntlClientProvider, { locale: 'en', messages: en, children: node }),
  );

const optionValues = (html: string, selectId?: string): string[] => {
  const scope =
    selectId === undefined
      ? html
      : (new RegExp(`<select[^>]*id="${selectId}"[\\s\\S]*?</select>`).exec(html)?.[0] ?? '');
  return [...scope.matchAll(/<option[^>]*value="([^"]+)"/g)].map((m) => m[1]!).filter((v) => !v.startsWith('__'));
};

const sorted = (names: string[]) => [...new Set(names)].sort((a, b) => a.localeCompare(b));

function settingsMarkup(): string {
  const { core } = h;
  return markup(
    createElement(AgentSettings, {
      agents: core.agents.list(),
      assignments: core.agents.listAssignments(),
      templates: [],
      repositories: [{ name: 'pages', status: [] }],
      workflows: [{ type: 'mr-watch', label: 'MR' }],
      mode: core.config.agents.source,
      problems: core.agents.problems(),
    }),
  );
}

async function telegramAgents(): Promise<string[]> {
  const sent: { text: string; keyboard?: { text: string; data: string }[][] }[] = [];
  const api: TelegramApi = {
    async getUpdates() {
      return [];
    },
    async sendMessage(_chat, text, keyboard) {
      sent.push({ text, ...(keyboard === undefined ? {} : { keyboard }) });
    },
    async answerCallbackQuery() {},
    async deleteMessage() {},
  };
  const { core, clock } = h;
  const store = new TelegramStore(core.db, () => clock.now());
  const bot = new TelegramBot({
    api,
    store,
    services: {
      clock,
      users: core.users,
      access: core.access,
      read: core.read,
      watches: core.watches,
      queue: core.queue,
      projects: core.projects,
    },
    dashboardUrl: 'http://dash/',
  });
  let seq = 0;
  const say = (text: string) =>
    bot.handleUpdate({
      update_id: ++seq,
      message: { message_id: ++seq, chat: { id: 1, type: 'private' }, from: { id: 1 }, text },
    });
  const press = (data: string) =>
    bot.handleUpdate({
      update_id: ++seq,
      callback_query: {
        id: `cb${seq}`,
        from: { id: 1 },
        data,
        message: { message_id: 1, chat: { id: 1, type: 'private' } },
      },
    });
  await say(`/login ${h.admin.token}`);
  await say('/chat');
  await press('wz:repo:0');
  await press('wz:skip');
  return sent
    .at(-1)!
    .keyboard!.flat()
    .map((b) => /^(?:✅ )?Agent: (.+)$/.exec(b.text)?.[1])
    .filter((name): name is string => name !== undefined);
}

// One row per surface: how it lists the Agents a person can pick.
const SURFACES: [string, () => Promise<string[]> | string[]][] = [
  ['formOptions', () => h.core.read.formOptions(null).agents.map((a) => a.name)],
  [
    'AgentSelect',
    () =>
      optionValues(
        markup(createElement(AgentSelect, { id: 'a', options: h.core.read.formOptions(null), defaultAgent: null })),
      ),
  ],
  [
    'WatchForm',
    () =>
      optionValues(
        markup(
          createElement(WatchForm, {
            mode: 'create',
            options: h.core.read.formOptions(null),
            initial: { target: '', repository: 'pages' },
          }),
        ),
        'wf-agent',
      ),
  ],
  [
    'AdhocForm',
    () => optionValues(markup(createElement(AdhocForm, { options: h.core.read.formOptions(null) })), 'ah-agent'),
  ],
  ['Agent settings: assignments', () => optionValues(settingsMarkup(), 'default-mr-watch')],
  [
    'Agent settings: delete references',
    async () => {
      const names = h.core.agents.list().map((a) => a.name);
      const offered: string[] = [];
      for (const name of [...names, ...NEVER]) if ((await agentDeletionImpact(name)).ok) offered.push(name);
      return offered;
    },
  ],
  [
    'default-agent helper',
    async () => {
      const accepted: string[] = [];
      const candidates = [...h.core.agents.list().map((a) => a.name), ...NEVER];
      for (const name of candidates) {
        if (!(await assignAgent('pages', 'mr-watch', name)).ok) continue;
        const options = h.core.read.formOptions(null);
        if (defaultAgentName(options.agentAssignments, 'pages', 'mr-watch') === name) accepted.push(name);
      }
      return accepted;
    },
  ],
  ['Telegram wizard', telegramAgents],
  [
    'MCP resource',
    async () => {
      const resource = await read(await h.connect(), 'automator://agents');
      return resource.items.map((item: { name: string }) => item.name);
    },
  ],
  [
    'MCP create_automation',
    async () => {
      const client = await h.connect();
      const accepted: string[] = [];
      const candidates = [...h.core.agents.list().map((a) => a.name), ...NEVER];
      let n = 0;
      for (const name of candidates) {
        n += 1;
        const { isError } = await call(client, 'create_automation', {
          target: `https://example.com/status-${n}`,
          repository: 'pages',
          instructions: 'Watch it',
          agent: name,
        });
        if (!isError) accepted.push(name);
      }
      return accepted;
    },
  ],
];

describe.each(MODES)('agents source "$mode"', ({ mode, offered }) => {
  beforeEach(() => fixture(mode));

  test.each(SURFACES)('%s offers the same Agents', async (_surface, names) => {
    expect(sorted(await names())).toEqual(sorted(offered));
  });

  test('Agent settings lists every Agent of the sources, shadowed DB Agents marked', () => {
    const html = settingsMarkup();
    const cards = [...html.matchAll(/data-agent-name="([^"]+)" data-source="([^"]+)" data-shadowed="([^"]+)"/g)].map(
      (m) => `${m[1]}:${m[2]}:${m[3]}`,
    );
    const expected = h.core.agents.list().map((a) => `${a.name}:${a.source}:${a.shadowed}`);
    expect(cards.sort()).toEqual(expected.sort());
    if (mode === 'both') expect(cards).toContain('clash:db:true');
  });

  test('invalid and duplicate Agents are reported in Settings and in the MCP resource', async () => {
    const reported = mode !== 'db';
    const html = settingsMarkup();
    expect(html.includes('twin-a.md')).toBe(reported);
    expect(html.includes('broken.md')).toBe(reported);
    const { problems } = await read(await h.connect(), 'automator://agents');
    expect(problems.map((p: { kind: string }) => p.kind).sort()).toEqual(reported ? ['duplicate', 'invalid'] : []);
    if (reported) {
      const duplicate = problems.find((p: { kind: string }) => p.kind === 'duplicate');
      expect(duplicate.paths.sort()).toEqual(['twin-a.md', 'twin-b.md']);
      expect(JSON.stringify(problems)).not.toContain(h.config.configDir);
    }
  });
});
