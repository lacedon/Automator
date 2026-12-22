import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { read, readError, setup, unwrap, type Actor, type Harness } from './testing';

vi.mock('../../lib/core', async () => {
  const { holder } = await import('./testHolder');
  return { getCore: () => holder.core };
});

let h: Harness;
let alice: Actor; // reads Alpha
let gina: Actor; // reads everything

beforeEach(() => {
  h = setup();
  alice = h.user('alice', ['read', h.alpha]);
  gina = h.user('gina', ['read', null]);
});
afterEach(() => h.close());

const add = (n: number, repository = 'pages') =>
  unwrap(
    h.core.watches.create({ target: `https://example.com/${repository}/${n}`, repository, instructions: 'Watch it' }),
  ).id;

const needsYou = (id: number, reason: string, runId: number | null = null) =>
  h.core.db
    .prepare(
      "UPDATE watches SET state = 'needs_you', needs_you_reason = ?, needs_you_since = ?, needs_you_run_id = ? WHERE id = ?",
    )
    .run(reason, Date.parse('2026-10-21T09:00:00Z'), runId, id);

const ids = async (uri: string, actor = gina, query = '') =>
  (await read(await h.connect(actor, query), uri)).items.map((item: { id: number }) => item.id);

describe('the list', () => {
  test('items have the documented fields, and their uri reads the Automation', async () => {
    const id = add(1);
    const client = await h.connect(alice);

    const [item] = (await read(client, 'automator://automations')).items;

    expect(item).toEqual({
      uri: `automator://automations/${id}`,
      id,
      name: null,
      title: 'https://example.com/pages/1',
      kind: 'free',
      repository: 'pages',
      state: 'active',
      interval: '2h',
      nextCheckAt: new Date(h.clock.now()).toISOString(),
    });
    expect(await read(client, item.uri)).toEqual({
      ...item,
      targetUrl: 'https://example.com/pages/1',
      instructions: 'Watch it',
      model: 'claude-sonnet-4.5',
      modelIsDefault: true,
      intervalIsDefault: true,
      initialReview: 'baseline-only',
      initialReviewIsDefault: true,
      agentId: null,
      precheckInstructions: null,
      precheckScript: null,
      precheckProblem: null,
      needsYouReason: null,
      needsYouSince: null,
      closedReason: null,
      actions: ['pause', 'close', 'runNow'],
      lastRun: null,
      runsUri: `automator://automations/${id}/runs`,
      createdAt: new Date(h.clock.now()).toISOString(),
      updatedAt: new Date(h.clock.now()).toISOString(),
    });
  });

  test('filters by state and Repository, alone, together and in either order', async () => {
    const a = add(1, 'pages');
    const b = add(2, 'pages');
    const c = add(3, 'api');
    unwrap(h.core.watches.pause(b));
    unwrap(h.core.watches.pause(c));

    expect(await ids('automator://automations')).toEqual([a, b, c]);
    expect(await ids('automator://automations?state=paused')).toEqual([b, c]);
    expect(await ids('automator://automations?repository=pages')).toEqual([a, b]);
    expect(await ids('automator://automations?state=paused&repository=PAGES')).toEqual([b]);
    expect(await ids('automator://automations?repository=pages&state=paused')).toEqual([b]);
  });

  test('pages at 10 and keeps the filters on later pages', async () => {
    for (let n = 1; n <= 12; n++) add(n, 'pages');
    for (let n = 13; n <= 15; n++) add(n, 'api');
    const client = await h.connect(gina);

    const first = await read(client, 'automator://automations?repository=pages');
    const second = await read(client, `automator://automations?repository=pages&cursor=${first.nextCursor}`);

    expect(first.items).toHaveLength(10);
    expect(second.items.map((item: { repository: string }) => item.repository)).toEqual(['pages', 'pages']);
    expect(second.nextCursor).toBeNull();
  });

  test('shows only visible Automations', async () => {
    const visible = add(1, 'pages');
    add(2, 'api');
    add(3, 'tools');

    expect(await ids('automator://automations', alice)).toEqual([visible]);
    expect(await ids('automator://automations', gina, '?project=Alpha')).toEqual([visible]);
    expect(await ids('automator://automations?repository=api', alice)).toEqual([]);
    expect(await ids('automator://automations?repository=nope', alice)).toEqual([]);
  });

  test('refuses an unknown state', async () => {
    const error = await readError(await h.connect(gina), 'automator://automations?state=busy');

    expect(error.code).toBe(-32602);
    expect(error.data).toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('paging while states change', () => {
  test.each([
    ['automator://automations?state=active', (id: number) => unwrap(h.core.watches.pause(id))],
    [
      'automator://needs-you',
      (id: number) => h.core.db.prepare("UPDATE watches SET state = 'active' WHERE id = ?").run(id),
    ],
  ])('%s does not skip items that left the list after an earlier page', async (uri, leave) => {
    const all = Array.from({ length: 12 }, (_, n) => add(n + 1));
    if (uri.includes('needs-you')) all.forEach((id) => needsYou(id, 'why'));
    const client = await h.connect(gina);

    const first = await read(client, uri);
    leave(all[0]!);
    const second = await read(client, `${uri}${uri.includes('?') ? '&' : '?'}cursor=${first.nextCursor}`);

    expect(second.items.map((item: { id: number }) => item.id)).toEqual(all.slice(10));
    expect(second.nextCursor).toBeNull();
  });
});

describe('one Automation', () => {
  test('shows its newest Run as the last Run', async () => {
    const id = add(1);
    const queue = () =>
      h.core.queue.enqueueWatch({
        watchId: id,
        repository: 'pages',
        trigger: 'schedule',
        reason: 'due',
        model: 'claude-sonnet-4.5',
      }).id;
    const first = queue();
    h.core.db.prepare("UPDATE runs SET status = 'finished' WHERE id = ?").run(first);
    const second = queue();
    h.core.db.prepare("UPDATE runs SET status = 'finished' WHERE id = ?").run(second);

    expect((await read(await h.connect(alice), `automator://automations/${id}`)).lastRun.id).toBe(second);
  });

  test('shows the interval its Project sets, in the list and alone', async () => {
    const id = add(1);
    unwrap(h.core.configs.setValues(h.alpha, { 'schedule/intervals/default': '45m' }));
    const client = await h.connect(alice);

    expect((await read(client, 'automator://automations')).items[0].interval).toBe('45m');
    expect((await read(client, `automator://automations/${id}`)).interval).toBe('45m');
  });

  test.each(['automator://automations/999', 'automator://automations/x', 'HIDDEN'])('%s is not found', async (uri) => {
    const hidden = add(1, 'api');

    const error = await readError(await h.connect(alice), uri === 'HIDDEN' ? `automator://automations/${hidden}` : uri);

    expect(error.data).toMatchObject({ code: 'NOT_FOUND', isRetryable: false });
  });

  test('hides server paths in the pre-check problem and the Needs you reason', async () => {
    const id = add(1);
    const folder = h.core.repositories.get('pages')!.folder;
    needsYou(id, `Script failed in ${path.join(h.core.dataDir.root, 'prechecks', '1')}`);
    h.core.db.prepare('UPDATE watches SET precheck_problem = ? WHERE id = ?').run(`No such file: ${folder}/x.sh`, id);

    const automation = await read(await h.connect(alice), `automator://automations/${id}`);

    expect(automation.needsYouReason).toBe('Script failed in <path>');
    expect(automation.precheckProblem).toBe('No such file: <path>');
  });
});

describe('needs-you', () => {
  test('lists only visible Automations that wait for a human, with reason and time', async () => {
    add(1);
    const waiting = add(2);
    const hidden = add(3, 'api');
    needsYou(waiting, 'Which branch?');
    needsYou(hidden, 'Secret question');

    expect(await read(await h.connect(alice), 'automator://needs-you')).toEqual({
      items: [
        {
          uri: `automator://automations/${waiting}`,
          id: waiting,
          title: 'https://example.com/pages/2',
          repository: 'pages',
          reason: 'Which branch?',
          since: '2026-10-21T09:00:00.000Z',
          runUri: null,
        },
      ],
      nextCursor: null,
    });
  });

  test('hides server paths in the reason', async () => {
    needsYou(add(1), `Failed in ${h.core.repositories.get('pages')!.folder}/x.sh`);

    const [item] = (await read(await h.connect(alice), 'automator://needs-you')).items;

    expect(item.reason).toBe('Failed in <path>');
  });

  test('links the Run that asked', async () => {
    const id = add(1);
    const runId = h.core.queue.enqueueWatch({
      watchId: id,
      repository: 'pages',
      trigger: 'schedule',
      reason: 'due',
      model: 'claude-sonnet-4.5',
    }).id;
    needsYou(id, 'why', runId);

    const [item] = (await read(await h.connect(alice), 'automator://needs-you')).items;

    expect(item.runUri).toBe(`automator://runs/${runId}`);
  });

  test('pages at 10', async () => {
    for (let n = 1; n <= 11; n++) needsYou(add(n), 'why');
    const client = await h.connect(gina);

    const first = await read(client, 'automator://needs-you');

    expect(first.items).toHaveLength(10);
    expect((await read(client, `automator://needs-you?cursor=${first.nextCursor}`)).items).toHaveLength(1);
  });
});

test('the Automation resources are listed', async () => {
  const client = await h.connect(alice);

  expect((await client.listResources()).resources.map((r) => r.uri)).toEqual(
    expect.arrayContaining(['automator://automations', 'automator://needs-you']),
  );
  expect((await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate)).toEqual(
    expect.arrayContaining([
      'automator://automations{?state,repository,cursor}',
      'automator://automations/{id}',
      'automator://needs-you{?cursor}',
    ]),
  );
});
