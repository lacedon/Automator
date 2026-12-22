import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { fakeClock } from '../../test/helpers/clock';
import { testConfig } from '../../test/helpers/config';
import { insertWatch } from '../../test/helpers/db';
import { bootstrap, createCore, type GitLabClient } from './index';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const MR_URL = 'https://gitlab.example.com/g/p/-/merge_requests/7';

function fakeGitLab(): GitLabClient & { me: ReturnType<typeof vi.fn> } {
  return {
    me: vi.fn(async () => ({ id: 42, username: 'me' })),
    mr: async () => ({
      title: 'Fix it',
      state: 'opened',
      sha: 'abc',
      sourceBranch: 'feat/fix',
      detailedMergeStatus: 'mergeable',
      headPipeline: null,
      webUrl: MR_URL,
    }),
    discussions: async () => [],
  };
}

function setup() {
  const config = testConfig();
  const clock = fakeClock();
  const gitlab = fakeGitLab();
  const open = () => createCore(config, { clock, gitlab: () => gitlab }, { repositories: config.repositories });
  const core = open();
  cleanups.push(() => {
    core.close();
    fs.rmSync(path.dirname(config.dataDir), { recursive: true, force: true });
  });
  return { core, clock, gitlab, open, config };
}

describe('createCore', () => {
  test('exposes persisted repositories and imports the raw legacy list during startup', () => {
    fs.mkdirSync(path.resolve('test-results', 'tmp'), { recursive: true });
    const root = fs.mkdtempSync(path.resolve('test-results', 'tmp', 'bootstrap-'));
    const repositoryFolder = path.join(root, 'repo');
    fs.mkdirSync(repositoryFolder);
    const configPath = path.join(root, 'automator.config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        dataDir: path.join(root, 'data'),
        repositories: {
          imported: { folder: './repo', gitlab: 'corp', validate: ['npm test'] },
        },
        gitlab: { corp: { host: 'https://gitlab.example.com', tokenEnv: 'GITLAB_TOKEN' } },
      }),
    );
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.stubEnv('GITLAB_TOKEN', 'startup-secret');
    let core: ReturnType<typeof bootstrap> | undefined;
    try {
      core = bootstrap({ configPath });
      expect(core.repositories.list()).toEqual([
        {
          name: 'imported',
          folder: repositoryFolder,
          gitlab: 'corp',
          github: null,
          jira: null,
          validate: ['npm test'],
          promptAddition: '',
        },
      ]);
      expect(log.mock.calls.flat().join(' ')).toContain('imported');
      expect(log.mock.calls.flat().join(' ')).not.toContain('startup-secret');
    } finally {
      core?.close();
      vi.unstubAllEnvs();
      log.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('previews MR targets through the injected GitLab client', async () => {
    const { core } = setup();
    expect(await core.watches.previewTarget(MR_URL, 'pages')).toEqual({
      kind: 'mr',
      preview: { title: 'Fix it', state: 'opened', sourceBranch: 'feat/fix' },
    });
    expect(await core.watches.previewTarget('https://example.com/x', 'pages')).toMatchObject({
      kind: 'free',
      preview: null,
    });
  });

  test('caches the GitLab user in meta across cores', async () => {
    const { core, clock, gitlab, open } = setup();
    const id = insertWatch(core.db, {
      kind: 'mr',
      targetUrl: MR_URL,
      normalizedTarget: 'gitlab:gitlab.example.com/g/p!7',
    });
    core.db.prepare('UPDATE watches SET next_check_at = ? WHERE id = ?').run(clock.now() - 1, id);

    await core.scheduler.tick();
    expect(gitlab.me).toHaveBeenCalledOnce();
    const row = core.db.prepare("SELECT value FROM meta WHERE key = 'gitlab_me:corp'").get() as { value: string };
    expect(JSON.parse(row.value)).toMatchObject({ id: 42, username: 'me', tokenHash: expect.any(String) });

    const second = open();
    cleanups.unshift(() => second.close());
    core.db.prepare('UPDATE watches SET next_check_at = ? WHERE id = ?').run(clock.now() - 1, id);
    await second.scheduler.tick();
    expect(gitlab.me).toHaveBeenCalledOnce();
  });

  test('refetches the cached GitLab user when the token changes', async () => {
    vi.stubEnv('GITLAB_TOKEN', 'token-a');
    cleanups.push(() => vi.unstubAllEnvs());
    const { core, clock, gitlab, open } = setup();
    const id = insertWatch(core.db, {
      kind: 'mr',
      targetUrl: MR_URL,
      normalizedTarget: 'gitlab:gitlab.example.com/g/p!7',
    });
    const due = () => core.db.prepare('UPDATE watches SET next_check_at = ? WHERE id = ?').run(clock.now() - 1, id);
    due();
    await core.scheduler.tick();
    expect(gitlab.me).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(core.db.prepare("SELECT value FROM meta WHERE key = 'gitlab_me:corp'").get())).not.toContain(
      'token-a',
    );

    vi.stubEnv('GITLAB_TOKEN', 'token-b');
    const second = open();
    cleanups.unshift(() => second.close());
    due();
    await second.scheduler.tick();
    expect(gitlab.me).toHaveBeenCalledTimes(2);
  });

  test('exposes read models over the core database and clock', () => {
    const { core, clock } = setup();
    const id = insertWatch(core.db, { kind: 'mr' });
    core.db.prepare('UPDATE watches SET next_check_at = ? WHERE id = ?').run(clock.now() + 9 * 60_000, id);

    expect(core.read.watchList({}).rows[0]!.nextCheck).toEqual({ kind: 'in', text: 'in 9m' });
    expect(core.read.navCounts()).toEqual({ watches: 1, queued: 0 });
    expect(core.agents.resolve('pages', 'mr-watch')).toMatchObject({
      assignmentScope: 'default',
      agent: { instructions: '' },
    });
  });

  test('Automations, ad-hoc Runs and Chats name file agents when the config includes the folder (AC10, AC11)', async () => {
    const { core, config } = setup();
    const dir = path.join(config.configDir, 'agents-folder');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'Filey.md'), '---\nname: Filey\n---\nFile body\n');
    const options = () => core.read.formOptions(null).agents.map((a) => a.name);

    expect(options()).not.toContain('Filey');
    expect(await core.queue.requestAdhoc({ repository: 'pages', prompt: 'p', agent: 'filey' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', field: 'agent' },
    });

    // The config is read on every use, so switching the source needs no restart.
    config.agents = { source: 'both', dir, saveTo: 'db' };
    expect(options()).toContain('Filey');
    expect(await core.queue.requestAdhoc({ repository: 'pages', prompt: 'p', agent: 'filey' })).toMatchObject({
      ok: true,
      value: { run: { agent: 'Filey' } },
    });
    const watch = core.watches.create({ target: MR_URL, repository: 'pages', agent: 'FILEY' });
    expect(watch).toMatchObject({ ok: true, value: { agent: 'Filey' } });
    expect(core.agents.resolve('pages', 'mr-watch', 'filey').agent).toMatchObject({ source: 'file' });
  });
});
