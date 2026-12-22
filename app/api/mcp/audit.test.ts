import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { call, setup, type Actor, type Harness } from './testing';

vi.mock('../../lib/core', async () => {
  const { holder } = await import('./testHolder');
  return { getCore: () => holder.core };
});

let h: Harness;
let alice: Actor;
let ron: Actor;
let lines: string[];

beforeEach(() => {
  h = setup();
  alice = h.user('alice', ['write', h.alpha]);
  ron = h.user('ron', ['read', h.alpha]);
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.close();
});

const audited = () => lines.filter((line) => line.includes(' audit: ')).map((line) => line.split(' audit: ')[1]);
const target = 'https://example.com/status';
const create = { target, repository: 'pages', instructions: 'TOP-SECRET-INSTRUCTIONS' };

test('each write writes one line with the user, action, result and Automation', async () => {
  const client = await h.connect(alice);
  const id = (await call(client, 'create_automation', create)).body.automation.id;
  await call(client, 'update_automation', { id, instructions: 'TOP-SECRET-UPDATE' });
  await call(client, 'pause_automation', { id });
  await call(client, 'resume_automation', { id, note: 'TOP-SECRET-NOTE' });
  await call(client, 'run_automation_now', { id, extraInstructions: 'TOP-SECRET-EXTRA' });
  await call(client, 'close_automation', { id });
  await call(client, 'reopen_automation', { id });

  const line = (tool: string) => `mcp ${tool} user=${alice.id} result="ok" automation=${id}`;
  expect(audited()).toEqual([
    `${line('create_automation')} repository="pages" target="${target}"`,
    line('update_automation'),
    line('pause_automation'),
    line('resume_automation'),
    line('run_automation_now'),
    line('close_automation'),
    line('reopen_automation'),
  ]);
  expect(lines.join('\n')).not.toContain('TOP-SECRET');
});

test('refused and invalid writes are logged too, without their text', async () => {
  await call(await h.connect(ron), 'create_automation', create);
  await call(await h.connect(ron), 'pause_automation', { id: 999 });
  await call(await h.connect(alice), 'create_automation', { ...create, precheckScript: 'TOP-SECRET-SCRIPT' });

  expect(audited()).toEqual([
    `mcp create_automation user=${ron.id} result="FORBIDDEN" repository="pages" target="${target}"`,
    `mcp pause_automation user=${ron.id} result="NOT_FOUND" automation=999`,
    `mcp create_automation user=${alice.id} result="INVALID_INPUT" repository="pages" target="${target}"`,
  ]);
  expect(lines.join('\n')).not.toContain('TOP-SECRET');
});

test('reading and previewing are not logged', async () => {
  const client = await h.connect(alice);
  await client.readResource({ uri: 'automator://automations' });
  await call(client, 'preview_target', { target, repository: 'pages' });

  expect(audited()).toEqual([]);
});

test('preview_target is the only read-only tool', async () => {
  const { tools } = await (await h.connect(alice)).listTools();

  expect(tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name)).toEqual(['preview_target']);
  expect(tools.map((tool) => tool.name)).toEqual([
    'preview_target',
    'create_automation',
    'update_automation',
    'pause_automation',
    'resume_automation',
    'close_automation',
    'reopen_automation',
    'run_automation_now',
  ]);
});
