import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { read, readError, setup, unwrap, type Actor, type Harness } from './testing';

vi.mock('../../lib/core', async () => {
  const { holder } = await import('./testHolder');
  return { getCore: () => holder.core };
});

let h: Harness;
let alice: Actor; // reads Alpha
let id: number;

beforeEach(() => {
  h = setup();
  alice = h.user('alice', ['read', h.alpha]);
  id = automation('pages');
});
afterEach(() => h.close());

const automation = (repository: string) =>
  unwrap(h.core.watches.create({ target: `https://example.com/${repository}`, repository, instructions: 'Watch it' }))
    .id;

const queue = (watchId = id, repository = 'pages') =>
  h.core.queue.enqueueWatch({ watchId, repository, trigger: 'schedule', reason: 'due', model: 'claude-sonnet-4.5' }).id;

const finish = (runId: number, fields: Record<string, unknown> = {}) => {
  const all = { status: 'finished', outcome: 'acted', result_status: 'success', summary: `Run ${runId}`, ...fields };
  const sets = Object.keys(all)
    .map((key) => `${key} = @${key}`)
    .join(', ');
  h.core.db.prepare(`UPDATE runs SET ${sets} WHERE id = @id`).run({ ...all, id: runId });
  return runId;
};

const transcript = (runId: number, content: string | Buffer) => {
  h.core.dataDir.ensureRunDir(runId);
  fs.writeFileSync(h.core.dataDir.transcriptPath(runId), content);
};

describe('the Runs of an Automation', () => {
  test('are listed newest first, queued ones included, 10 per page', async () => {
    const finished = Array.from({ length: 11 }, () => finish(queue()));
    const queued = queue();
    const client = await h.connect(alice);

    const first = await read(client, `automator://automations/${id}/runs`);
    // A Run added between two pages must not cause a repeat.
    finish(queued);
    queue();
    const second = await read(client, `automator://automations/${id}/runs?cursor=${first.nextCursor}`);

    expect(first.items.map((run: { id: number }) => run.id)).toEqual([queued, ...finished.slice(2).reverse()]);
    expect(second.items.map((run: { id: number }) => run.id)).toEqual(finished.slice(0, 2).reverse());
    expect(second.nextCursor).toBeNull();
    expect(first.items[0]).toEqual({
      uri: `automator://runs/${queued}`,
      id: queued,
      status: 'queued',
      outcome: null,
      resultStatus: null,
      interrupted: null,
      summary: null,
      queuedAt: new Date(h.clock.now()).toISOString(),
      startedAt: null,
      endedAt: null,
    });
  });

  test('show how a Run ended', async () => {
    finish(queue(), { result_status: 'error', interrupted: 'timeout' });

    const [run] = (await read(await h.connect(alice), `automator://automations/${id}/runs`)).items;

    expect(run).toMatchObject({ resultStatus: 'error', interrupted: 'timeout' });
  });

  test('one Run has its details', async () => {
    const runId = finish(queue(), {
      branch: 'fix/login',
      result_status: 'error',
      outcome: null,
      error_json: JSON.stringify({
        code: 'BAD_FOLDER',
        message: `Repository folder not found: ${path.join(h.config.configDir, 'repos', 'pages')}`,
        detail: 'internal',
      }),
    });
    const client = await h.connect(alice);

    const run = await read(client, `automator://runs/${runId}`);

    expect(run).toMatchObject({
      id: runId,
      status: 'finished',
      automationUri: `automator://automations/${id}`,
      trigger: 'schedule',
      provider: 'copilot',
      model: 'claude-sonnet-4.5',
      branch: 'fix/login',
      error: { code: 'BAD_FOLDER', message: 'Repository folder not found: <path>' },
      transcriptUri: `automator://runs/${runId}/transcript`,
    });
    expect(run.error).not.toHaveProperty('detail');
    expect((await read(client, `automator://automations/${id}`)).lastRun.id).toBe(runId);
  });
});

describe('a transcript', () => {
  const page = async (runId: number, cursor?: string) =>
    read(
      await h.connect(alice),
      `automator://runs/${runId}/transcript${cursor === undefined ? '' : `?cursor=${cursor}`}`,
    );

  test('comes in pages of 20,000 characters that join to the original', async () => {
    const runId = finish(queue());
    // One ASCII character first, so that a naive byte or UTF-16 split would cut a character in half.
    const original = `a${'𝔘é'.repeat(15_000)}`;
    transcript(runId, original);

    const first = await page(runId);
    const second = await page(runId, first.nextCursor);

    expect([...first.text]).toHaveLength(20_000);
    expect(first.text + second.text).toBe(original);
    expect(second.nextCursor).toBeNull();
  });

  test('that does not exist yet is empty', async () => {
    expect(await page(queue())).toEqual({ text: '', nextCursor: null });
  });

  test('that is still growing can be followed, without half characters', async () => {
    const runId = queue();
    const euro = Buffer.from('€');
    transcript(runId, Buffer.concat([Buffer.from('a'.repeat(20_000)), euro.subarray(0, 1)]));
    const atEnd = await page(runId);

    // Reading the same cursor again (here: none) shows that more has arrived.
    transcript(runId, `${'a'.repeat(20_000)}€ done`);
    const again = await page(runId);

    expect(atEnd).toEqual({ text: 'a'.repeat(20_000), nextCursor: null });
    expect(again.text).toBe(atEnd.text);
    expect(await page(runId, again.nextCursor)).toEqual({ text: '€ done', nextCursor: null });
  });

  test('refuses an invalid cursor', async () => {
    const runId = finish(queue());
    const error = await readError(await h.connect(alice), `automator://runs/${runId}/transcript?cursor=zzz`);
    expect(error.data).toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('what is not found', () => {
  test('hidden Runs, their transcripts and hidden Automations', async () => {
    const hidden = automation('api');
    const runId = finish(queue(hidden, 'api'));
    transcript(runId, 'secret');
    const client = await h.connect(alice);

    for (const uri of [`runs/${runId}`, `runs/${runId}/transcript`, `automations/${hidden}/runs`, 'runs/999']) {
      const error = await readError(client, `automator://${uri}`);
      expect(error.data).toMatchObject({ code: 'NOT_FOUND' });
    }
  });

  test('Ad-hoc runs, even for an administrator', async () => {
    const { run } = unwrap(await h.core.queue.requestAdhoc({ repository: 'pages', prompt: 'p' }));
    const client = await h.connect();

    for (const uri of [`runs/${run.id}`, `runs/${run.id}/transcript`]) {
      const error = await readError(client, `automator://${uri}`);
      expect(error.data).toMatchObject({ code: 'NOT_FOUND' });
    }
  });
});

test('the Run resources are listed', async () => {
  const client = await h.connect(alice);

  expect((await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate)).toEqual(
    expect.arrayContaining([
      'automator://automations/{id}/runs{?cursor}',
      'automator://runs/{id}',
      'automator://runs/{id}/transcript{?cursor}',
    ]),
  );
});
