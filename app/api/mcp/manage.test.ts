import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { call, setup, unwrap, type Actor, type Harness } from './testing';

vi.mock('../../lib/core', async () => {
  const { holder } = await import('./testHolder');
  return { getCore: () => holder.core };
});

let h: Harness;
let alice: Actor; // writes Alpha
let ron: Actor; // only reads Alpha
let id: number; // a free-form Automation in Alpha with a manual pre-check script

beforeEach(() => {
  h = setup();
  alice = h.user('alice', ['write', h.alpha]);
  ron = h.user('ron', ['read', h.alpha]);
  id = unwrap(
    h.core.watches.create({
      target: 'https://example.com/status',
      repository: 'pages',
      instructions: 'Watch it',
      manualPrecheckScript: 'echo ok',
    }),
  ).id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.close();
});

const run = async (tool: string, args: Record<string, unknown> = {}, actor = alice, query = '') =>
  call(await h.connect(actor, query), tool, { id, ...args });
const watch = () => h.core.watches.get(id)!;
const queued = () =>
  h.core.db.prepare("SELECT * FROM runs WHERE watch_id = ? AND status = 'queued'").all(id) as {
    id: number;
    extra_instructions: string | null;
  }[];
const needsYou = () =>
  h.core.db.prepare("UPDATE watches SET state = 'needs_you', needs_you_reason = 'Which?' WHERE id = ?").run(id);

describe('update_automation', () => {
  test('changes the given fields and leaves the others', async () => {
    const { body } = await run('update_automation', {
      name: 'Status page',
      interval: '45m',
      model: 'claude-sonnet-4.5',
      initialReview: 'unresolved',
    });

    expect(body.automation).toMatchObject({
      name: 'Status page',
      interval: '45m',
      modelIsDefault: false,
      initialReview: 'unresolved',
      instructions: 'Watch it',
      precheckScript: 'echo ok',
    });
    await run('update_automation', { instructions: 'Watch harder' });
    expect(watch()).toMatchObject({ instructions: 'Watch harder', name: 'Status page', intervalMs: 45 * 60_000 });
  });

  test('null clears a field or restores its default', async () => {
    await run('update_automation', {
      name: 'N',
      interval: '45m',
      model: 'claude-sonnet-4.5',
      initialReview: 'unresolved',
    });

    await run('update_automation', { name: null, interval: null, model: null, initialReview: null });

    expect(watch()).toMatchObject({ name: null, intervalMs: null, model: null, initialReview: null });
  });

  test.each([
    ['instructions of a free-form Automation cannot be cleared', { instructions: null }, 'MISSING_INSTRUCTIONS'],
    ['a script cannot be changed', { precheckScript: 'rm -rf /' }, 'INVALID_INPUT'],
    ['a script cannot be cleared', { precheckScript: null }, 'INVALID_INPUT'],
    ['pre-check instructions cannot be set', { precheckInstructions: 'check' }, 'INVALID_INPUT'],
    ['the Agent cannot be changed', { agentId: 1 }, 'INVALID_INPUT'],
    ['an unknown model', { model: 'nope' }, 'INVALID_INPUT'],
    ['a bad interval', { interval: '0m' }, 'INVALID_INPUT'],
  ])('%s', async (_name, args, code) => {
    const before = watch();

    const { body } = await run('update_automation', args);

    expect(body.error).toMatchObject({ code, isRetryable: false });
    expect(watch()).toEqual(before);
  });
});

describe('lifecycle', () => {
  test('pause, resume with a note, close and reopen', async () => {
    expect((await run('pause_automation')).body.automation.state).toBe('paused');
    expect((await run('resume_automation', { note: 'Go on' })).body.automation.state).toBe('active');
    expect(watch().resolutionNote).toBe('Go on');
    expect((await run('close_automation')).body.automation).toMatchObject({ state: 'closed', closedReason: 'user' });
    expect((await run('reopen_automation')).body.automation.state).toBe('active');
  });

  test('resume with runNow from Needs you queues a Run', async () => {
    needsYou();

    const { body } = await run('resume_automation', { runNow: true });

    expect(body.automation.state).toBe('active');
    expect(queued()).toHaveLength(1);
  });

  test('run now queues a Run; a second call returns the same one and merges the instructions', async () => {
    const first = (await run('run_automation_now', { extraInstructions: 'first' })).body;
    const second = (await run('run_automation_now', { extraInstructions: 'second' })).body;

    expect(first).toEqual({ runId: queued()[0]!.id, runUri: `automator://runs/${queued()[0]!.id}` });
    expect(second).toEqual(first);
    expect(queued()).toHaveLength(1);
    expect(queued()[0]!.extra_instructions).toContain('first');
    expect(queued()[0]!.extra_instructions).toContain('second');
  });

  test.each([
    ['resume_automation', {}],
    ['reopen_automation', {}],
    ['resume_automation', { runNow: true }],
  ])('%s %o on an active Automation is refused', async (tool, args) => {
    const before = watch();

    const { body } = await run(tool, args);

    expect(body.error).toMatchObject({ code: 'INVALID_STATE', isRetryable: false });
    expect(watch()).toEqual(before);
  });

  test('resume with runNow is refused from paused', async () => {
    await run('pause_automation');

    expect((await run('resume_automation', { runNow: true })).body.error.code).toBe('INVALID_STATE');
    expect(watch().state).toBe('paused');
  });
});

const writes: [string, Record<string, unknown>][] = [
  ['update_automation', { name: 'x' }],
  ['pause_automation', {}],
  ['resume_automation', {}],
  ['close_automation', {}],
  ['reopen_automation', {}],
  ['run_automation_now', {}],
];

describe.each(writes)('%s', (tool, args) => {
  const refused = async (actor: Actor, query: string, code: string, extra: Record<string, unknown> = {}) => {
    const before = watch();
    const { body } = await run(tool, { ...args, ...extra }, actor, query);
    expect(body.error).toMatchObject({ code, isRetryable: false });
    expect(watch()).toEqual(before);
    expect(queued()).toEqual([]);
  };

  test('needs write access', () => refused(ron, '', 'FORBIDDEN'));

  test('does not reach a hidden Automation', () => refused(h.user('beta', ['write', h.beta]), '', 'NOT_FOUND'));

  test('does not reach outside the Projects of the URL', () =>
    refused(h.user('all', ['write', null]), '?project=Beta', 'NOT_FOUND'));

  test('refuses an unknown id', () => refused(alice, '', 'NOT_FOUND', { id: 999 }));
});

describe('unexpected failures', () => {
  test.each([
    ['a busy database', 'SQLITE_BUSY', 'UNAVAILABLE', true],
    ['any other failure', 'BOOM', 'INTERNAL_ERROR', false],
  ])('%s is reported without internal details', async (_name, sqliteCode, code, isRetryable) => {
    vi.spyOn(h.core.watches, 'pause').mockImplementation(() => {
      throw Object.assign(new Error('secret internals'), { code: sqliteCode });
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const { isError, body } = await run('pause_automation');

    expect(isError).toBe(true);
    expect(body.error).toEqual({ code, message: expect.any(String), isRetryable });
    expect(body.error.message).not.toContain('secret');
  });
});

test('an interval over 365 days is refused and leaves the lists readable', async () => {
  const client = await h.connect(alice);

  for (const [name, args] of [
    ['create_automation', { target: 'https://example.com/other', repository: 'pages', instructions: 'x' }],
    ['update_automation', { id }],
  ] as const) {
    const result = await call(client, name, { ...args, interval: '999999999d' });

    expect(result.body.error).toMatchObject({ code: 'INVALID_INPUT', field: 'interval' });
  }
  expect(h.core.watches.list()).toHaveLength(1);
});

test.each([
  ['pause_automation', {}],
  ['resume_automation', {}],
  ['close_automation', {}],
  ['reopen_automation', {}],
  ['run_automation_now', {}],
])('%s rejects an unknown field and changes nothing', async (name, args) => {
  // A state the tool would otherwise act from.
  if (name === 'resume_automation') unwrap(h.core.watches.pause(id));
  if (name === 'reopen_automation') unwrap(h.core.watches.close(id));
  const before = h.core.watches.get(id);

  const result = await call(await h.connect(alice), name, { id, ...args, precheckScript: 'echo no' });

  expect(result.body.error).toMatchObject({ code: 'INVALID_INPUT', field: 'precheckScript' });
  expect(h.core.watches.get(id)).toEqual(before);
  expect(h.core.read.watchDetail(id)!.runs).toEqual([]);
});

test('an error about a missing Repository folder does not show the folder', async () => {
  const { folder } = h.core.repositories.get('pages')!;
  fs.rmSync(folder, { recursive: true });

  const result = await call(await h.connect(alice), 'run_automation_now', { id });

  expect(result.body.error).toMatchObject({ code: 'INVALID_INPUT' });
  expect(result.body.error.message).toContain('<path>');
  expect(result.body.error.message).not.toContain(folder);
});

test.each([true, false])('run now passes on reviewUnresolved: %s', async (reviewUnresolved) => {
  const result = await call(await h.connect(alice), 'run_automation_now', { id, reviewUnresolved });

  expect(h.core.read.run(result.body.runId)!.reviewUnresolved).toBe(reviewUnresolved);
});
