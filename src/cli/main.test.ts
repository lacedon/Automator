import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { fakeClock } from '../../test/helpers/clock';
import { testConfig } from '../../test/helpers/config';
import { PassThrough } from 'node:stream';
import { createCore, type Core } from '@core/index';
import { runCli } from './main';

const MR = 'https://gitlab.example.com/team/app/-/merge_requests/42';
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(opts: { jira?: boolean; legacyRepo?: boolean } = {}) {
  const config = testConfig({
    providers: { copilot: { models: ['m1'] } },
    ...(opts.jira ? { jira: { enabled: true } } : {}),
    ...(opts.legacyRepo ? { repositories: { 'inspire-mbdp-pages': { folder: './repos/pages', gitlab: 'corp' } } } : {}),
  });
  const core = createCore(
    config,
    {
      clock: fakeClock(),
      notifier: { async notifyNeedsYou() {} },
      ...(opts.jira
        ? {
            jira: () => ({
              async issue(key: string) {
                if (key === 'ABC-500') throw new Error('Jira is down');
                return { key, summary: `Summary of ${key}` } as never;
              },
              async myself() {
                return { accountId: 'me' };
              },
              async statuses() {
                return [];
              },
            }),
          }
        : {}),
    },
    { repositories: config.repositories },
  );
  cleanups.push(() => {
    core.close();
    fs.rmSync(config.configDir, { recursive: true, force: true });
  });
  return core;
}

async function cli(core: Core, ...argv: string[]) {
  const result = await cliWith(core, argv);
  return { code: result.code, out: result.out, err: result.err };
}

async function cliWith(
  core: Core,
  argv: string[],
  confirm: (prompt: string, preview: string[]) => Promise<boolean> = async () => false,
) {
  const out: string[] = [];
  const err: string[] = [];
  const confirmationPrompts: string[] = [];
  const code = await runCli(
    argv,
    {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      confirm: async (prompt) => {
        confirmationPrompts.push(prompt);
        return confirm(prompt, [...out]);
      },
    },
    core,
  );
  return { code, out, err, confirmationPrompts };
}

function queuedRuns(core: Core) {
  return core.db
    .prepare(
      "SELECT watch_id, repository, adhoc_prompt, extra_instructions, review_unresolved FROM runs WHERE status = 'queued'",
    )
    .all();
}

function legacyPromptSource(core: Core): string {
  const source = path.join(core.config.configDir, 'legacy-prompts');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'mr.md'), 'Private MR prompt sentinel.');
  fs.writeFileSync(path.join(source, 'jira.md'), 'Private Jira prompt sentinel.');
  fs.writeFileSync(path.join(source, 'jira-adhoc.md'), 'Private ad-hoc prompt sentinel.');
  fs.writeFileSync(path.join(source, 'free.md'), 'This prompt must not be imported.');
  return source;
}

describe('runCli', () => {
  test('defaults the legacy source to the config directory without prompt configuration', async () => {
    const core = setup({ legacyRepo: true });
    core.config.repositories = {};
    const source = path.join(core.config.configDir, 'prompts');
    fs.renameSync(legacyPromptSource(core), source);
    const before = core.agents.listAgents();

    const r = await cliWith(core, ['prompts', 'import-legacy', '--repo', 'inspire-mbdp-pages']);

    expect(r.code).toBe(0);
    expect(r.out).toEqual([
      `Legacy prompt source: ${source}`,
      `SQLite database: ${core.dataDir.db}`,
      'Repository: inspire-mbdp-pages',
      'Import cancelled; no changes made.',
    ]);
    expect(r.confirmationPrompts).toEqual(['Import these legacy prompts?']);
    expect(core.agents.listAgents()).toEqual(before);
  });

  test('previews source and destination before asking for confirmation without exposing prompt text', async () => {
    const core = setup({ legacyRepo: true });
    const source = legacyPromptSource(core);
    const r = await cliWith(
      core,
      ['prompts', 'import-legacy', '--repo', 'inspire-mbdp-pages', '--source', source],
      async (prompt, preview) => {
        expect(prompt).not.toContain('Private');
        expect(preview).toEqual([
          `Legacy prompt source: ${source}`,
          `SQLite database: ${core.dataDir.db}`,
          'Repository: inspire-mbdp-pages',
        ]);
        return false;
      },
    );
    expect(r.code).toBe(0);
    expect(r.out).toEqual([
      `Legacy prompt source: ${source}`,
      `SQLite database: ${core.dataDir.db}`,
      'Repository: inspire-mbdp-pages',
      'Import cancelled; no changes made.',
    ]);
    expect(r.out.join('\n')).not.toContain('Private');
    expect(r.confirmationPrompts).toEqual(['Import these legacy prompts?']);
    expect(core.agents.listAgents()).toHaveLength(5);
  });

  test('declined import writes nothing', async () => {
    const core = setup({ legacyRepo: true });
    const source = legacyPromptSource(core);
    const before = core.agents.listAgents();
    const r = await cliWith(core, ['prompts', 'import-legacy', '--repo', 'inspire-mbdp-pages', '--source', source]);

    expect(r.code).toBe(0);
    expect(r.out.at(-1)).toBe('Import cancelled; no changes made.');
    expect(core.agents.listAgents()).toEqual(before);
    expect(core.agents.listAssignments()).toHaveLength(5);
  });

  test('rejects a missing Repository before confirmation', async () => {
    const core = setup();
    const source = legacyPromptSource(core);
    const r = await cliWith(core, ['prompts', 'import-legacy', '--repo', 'inspire-mbdp-pages', '--source', source]);

    expect(r.code).toBe(1);
    expect(r.confirmationPrompts).toEqual([]);
    expect(r.err).toEqual(['Unknown Repository "inspire-mbdp-pages". Known: api, pages']);
    expect(core.agents.listAgents()).toHaveLength(5);
  });

  test('rejects every other Repository before reading source files or asking for confirmation', async () => {
    const core = setup();
    const missing = path.join(core.config.configDir, 'missing-prompts');
    const r = await cliWith(core, ['prompts', 'import-legacy', '--repo', 'pages', '--source', missing]);

    expect(r.code).toBe(1);
    expect(r.confirmationPrompts).toEqual([]);
    expect(r.err).toEqual(['Legacy prompt import is only supported for Repository "inspire-mbdp-pages".']);
    expect(core.agents.listAgents()).toHaveLength(5);
  });

  test('rejects a missing source before confirmation', async () => {
    const core = setup({ legacyRepo: true });
    const missing = path.join(core.config.configDir, 'missing-prompts');
    const r = await cliWith(core, ['prompts', 'import-legacy', '--repo', 'inspire-mbdp-pages', '--source', missing]);

    expect(r.code).toBe(1);
    expect(r.confirmationPrompts).toEqual([]);
    expect(r.err[0]).toContain(missing);
    expect(r.err.join('\n')).not.toContain('Private');
    expect(core.agents.listAgents()).toHaveLength(5);
  });

  test('does not partially import profiles or mark a conflicting Repository as imported', async () => {
    const core = setup({ legacyRepo: true });
    const source = legacyPromptSource(core);
    const originalAgents = core.agents.listAgents();
    core.agents.assign('inspire-mbdp-pages', 'jira-watch', originalAgents[0]!.name);

    const r = await cliWith(
      core,
      ['prompts', 'import-legacy', '--repo', 'inspire-mbdp-pages', '--source', source],
      async () => true,
    );

    expect(r.code).toBe(1);
    expect(r.err.join('\n')).toContain('jira-watch');
    expect(r.err.join('\n')).not.toContain('Private');
    expect(core.agents.listAgents()).toEqual(originalAgents);
    expect(
      core.agents.listAssignments().filter((assignment) => assignment.repository === 'inspire-mbdp-pages'),
    ).toEqual([{ repository: 'inspire-mbdp-pages', workflowType: 'jira-watch', agent: originalAgents[0]!.name }]);
    expect(
      core.db.prepare("SELECT 1 FROM meta WHERE key = 'legacy_agent_prompts_imported:inspire-mbdp-pages'").get(),
    ).toBeUndefined();
  });

  test('imports only the three selected prompts once with the expected mappings', async () => {
    const core = setup({ legacyRepo: true });
    const source = legacyPromptSource(core);
    const args = ['prompts', 'import-legacy', '--repo', 'inspire-mbdp-pages', '--source', source];
    const first = await cliWith(core, args, async () => true);
    const agentsAfterFirstImport = core.agents.listAgents();
    const second = await cliWith(core, args, async () => true);

    expect(first).toMatchObject({
      code: 0,
      out: expect.arrayContaining(['Legacy prompts imported for Repository inspire-mbdp-pages.']),
    });
    expect(second).toMatchObject({
      code: 0,
      out: expect.arrayContaining(['Legacy prompts were already imported for Repository inspire-mbdp-pages.']),
    });
    expect(core.agents.listAgents()).toHaveLength(8);
    expect(
      core.agents
        .listAgents()
        .slice(-3)
        .map((agent) => [agent.name, agent.instructions]),
    ).toEqual([
      ['inspire-mbdp-pages-mrWatch', 'Private MR prompt sentinel.'],
      ['inspire-mbdp-pages-jiraWatch', 'Private Jira prompt sentinel.'],
      ['inspire-mbdp-pages-ticketAd-hoc', 'Private ad-hoc prompt sentinel.'],
    ]);
    // The importer only writes valid Agent names (AC38).
    expect(core.agents.listAgents().every((agent) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(agent.name))).toBe(true);
    expect(core.agents.resolve('inspire-mbdp-pages', 'mr-watch').agent?.name).toBe('inspire-mbdp-pages-mrWatch');
    expect(core.agents.resolve('inspire-mbdp-pages', 'jira-watch').agent?.name).toBe('inspire-mbdp-pages-jiraWatch');
    expect(core.agents.resolve('inspire-mbdp-pages', 'ticket-adhoc').agent?.name).toBe(
      'inspire-mbdp-pages-ticketAd-hoc',
    );
    expect(
      core.agents.listAssignments().filter((assignment) => assignment.repository === 'inspire-mbdp-pages'),
    ).toHaveLength(3);
    expect(agentsAfterFirstImport).toHaveLength(8);
    for (const result of [first, second]) expect(result.out.join('\n')).not.toContain('Private');
  });

  test('automation command is primary and watch stays an alias', async () => {
    const core = setup();
    const added = await cli(core, 'automation', 'add', MR, '--repo', 'pages');
    expect(added).toEqual({ code: 0, out: ['Automation #1 created (mr, pages)'], err: [] });
    const removed = await cli(core, 'watch', 'rm', '1');
    expect(removed).toEqual({ code: 0, out: ['Automation #1 deleted'], err: [] });
    const listed = await cli(core, 'automation', 'list');
    expect(listed.code).toBe(0);
  });

  test('watch add success exits 0', async () => {
    const core = setup();
    const r = await cli(
      core,
      'watch',
      'add',
      MR,
      '--repo',
      'pages',
      '--interval',
      '30m',
      '--model',
      'm1',
      '--initial-review',
      'unresolved',
    );
    expect(r).toEqual({ code: 0, out: ['Automation #1 created (mr, pages)'], err: [] });
    expect(core.watches.get(1)).toMatchObject({ intervalMs: 30 * 60_000, model: 'm1', initialReview: 'unresolved' });
  });

  test('unknown repository exits 1 and prints result file path', async () => {
    const core = setup();
    const r = await cli(core, 'watch', 'add', MR, '--repo', 'nope');
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    const [file] = fs.readdirSync(core.dataDir.attemptsDir);
    const attemptFile = path.join(core.dataDir.attemptsDir, file!);
    expect(r.err).toEqual([
      `Unknown Repository "nope". No Automation was created. Known: api, pages. Result file: ${attemptFile}`,
    ]);
    expect(core.watches.list()).toEqual([]);
  });

  test('unknown repository reports result file write failure', async () => {
    const core = setup();
    fs.writeFileSync(core.dataDir.attemptsDir, 'not a dir');
    const r = await cli(core, 'watch', 'add', MR, '--repo', 'nope');
    expect(r.code).toBe(1);
    expect(r.err).toEqual([
      expect.stringMatching(
        /^Unknown Repository "nope"\. No Automation was created\. Known: api, pages\. Result file could not be written: .+/,
      ),
    ]);
  });

  test('duplicate exits 1', async () => {
    const core = setup();
    await cli(core, 'watch', 'add', MR, '--repo', 'pages');
    const r = await cli(core, 'watch', 'add', MR, '--repo', 'pages');
    expect(r).toEqual({ code: 1, out: [], err: ['Already automated: Automation #1 (active, every 15m)'] });
  });

  test('missing --repo exits 2', async () => {
    const core = setup();
    const r = await cli(core, 'watch', 'add', MR);
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toContain('--repo');
    expect(core.watches.list()).toEqual([]);
  });

  test('invalid --interval exits 2 with message', async () => {
    const core = setup();
    const r = await cli(core, 'watch', 'add', MR, '--repo', 'pages', '--interval', '5x');
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toContain('Invalid duration: 5x');
    expect(core.watches.list()).toEqual([]);
  });

  test('free-form watch without instructions exits 1', async () => {
    const core = setup();
    const r = await cli(core, 'watch', 'add', 'https://example.com/page', '--repo', 'pages');
    expect(r).toEqual({ code: 1, out: [], err: ['Free-form Automations need --instructions'] });
  });

  test('run queues adhoc and prints position', async () => {
    const core = setup();
    await cli(core, 'watch', 'add', MR, '--repo', 'pages');
    core.watches.runNow(1, {});
    const r = await cli(core, 'run', '--repo', 'api', '--prompt', 'Do the thing');
    expect(r).toEqual({ code: 0, out: ['Run #2 queued (position 2)'], err: [] });
    expect(queuedRuns(core)).toContainEqual(
      expect.objectContaining({ watch_id: null, repository: 'api', adhoc_prompt: 'Do the thing' }),
    );
    expect(core.db.prepare('SELECT model FROM runs WHERE id = 2').get()).toEqual({
      model: core.config.providers.copilot.defaultModel,
    });
  });

  test('run --ticket links the Ticket with its fetched title', async () => {
    const core = setup({ jira: true });
    const r = await cli(core, 'run', '--repo', 'pages', '--ticket', 'abc-123', '--prompt', 'Use the helper');
    expect(r).toEqual({ code: 0, out: ['Run #1 queued (position 1)'], err: [] });
    expect(
      core.db.prepare('SELECT ticket_key AS key, ticket_title AS title, adhoc_prompt AS prompt FROM runs').all(),
    ).toEqual([{ key: 'ABC-123', title: 'Summary of ABC-123', prompt: 'Use the helper' }]);
  });

  test('run --ticket works without --prompt, but a Run needs one of them', async () => {
    const core = setup({ jira: true });
    expect((await cli(core, 'run', '--repo', 'pages', '--ticket', 'https://jira.example.com/browse/ABC-9')).code).toBe(
      0,
    );
    expect(await cli(core, 'run', '--repo', 'pages')).toEqual({ code: 1, out: [], err: ['Prompt is required'] });
    expect(queuedRuns(core)).toHaveLength(1);
  });

  test('run --ticket warns but still queues when the title cannot be fetched', async () => {
    const core = setup({ jira: true });
    const r = await cli(core, 'run', '--repo', 'pages', '--ticket', 'ABC-500');
    expect(r).toEqual({
      code: 0,
      out: ['Run #1 queued (position 1)'],
      err: ['Warning: Could not fetch the Ticket title: Jira is down'],
    });
  });

  test('run --ticket rejects an invalid Ticket and queues nothing', async () => {
    const core = setup({ jira: true });
    const r = await cli(core, 'run', '--repo', 'pages', '--ticket', 'nonsense', '--prompt', 'x');
    expect(r.code).toBe(1);
    expect(r.err).toHaveLength(1);
    expect(queuedRuns(core)).toEqual([]);
  });

  test('unknown repository for run exits 1', async () => {
    const core = setup();
    const r = await cli(core, 'run', '--repo', 'nope', '--prompt', 'x');
    expect(r.code).toBe(1);
    expect(r.err).toEqual([
      expect.stringMatching(
        /^Unknown Repository "nope"\. No Run was queued\. Known: api, pages\. Result file: .+\.json$/,
      ),
    ]);
    expect(queuedRuns(core)).toEqual([]);
  });

  test('run-now with --review-unresolved', async () => {
    const core = setup();
    await cli(core, 'watch', 'add', MR, '--repo', 'pages');
    const r = await cli(core, 'run-now', '1', '--review-unresolved', '--instructions', 'Look at the tests');
    expect(r).toEqual({ code: 0, out: ['Run #1 queued (position 1)'], err: [] });
    expect(queuedRuns(core)).toEqual([
      {
        watch_id: 1,
        repository: 'pages',
        adhoc_prompt: null,
        extra_instructions: 'Look at the tests',
        review_unresolved: 1,
      },
    ]);
  });

  test('run-now on unknown watch exits 1', async () => {
    const core = setup();
    const r = await cli(core, 'run-now', '9');
    expect(r).toEqual({ code: 1, out: [], err: ['Automation #9 not found'] });
  });

  test("watch rm while running exits 1 'Cancel the running Run first'", async () => {
    const core = setup();
    await cli(core, 'watch', 'add', MR, '--repo', 'pages');
    core.watches.runNow(1, {});
    core.queue.claimNext();
    const r = await cli(core, 'watch', 'rm', '1');
    expect(r).toEqual({ code: 1, out: [], err: ['Cancel the running Run first'] });
    expect(core.watches.get(1)).not.toBeNull();
  });

  test('watch rm deletes', async () => {
    const core = setup();
    await cli(core, 'watch', 'add', MR, '--repo', 'pages');
    const r = await cli(core, 'watch', 'rm', '1');
    expect(r).toEqual({ code: 0, out: ['Automation #1 deleted'], err: [] });
    expect(core.watches.get(1)).toBeNull();
  });

  test('watch list filters by state', async () => {
    const core = setup();
    await cli(core, 'watch', 'add', MR, '--repo', 'pages');
    await cli(
      core,
      'watch',
      'add',
      'https://example.com/page',
      '--repo',
      'api',
      '--instructions',
      'Check it',
      '--interval',
      '1h',
    );
    core.watches.pause(1);
    const all = await cli(core, 'watch', 'list');
    expect(all.code).toBe(0);
    expect(all.out).toHaveLength(3);
    expect(all.out[0]).toMatch(/^ID\s+STATE\s+KIND\s+REPOSITORY\s+EVERY\s+TARGET$/);
    const active = await cli(core, 'watch', 'list', '--state', 'active');
    expect(active.out).toHaveLength(2);
    expect(active.out[1]!.split(/\s+/)).toEqual(['2', 'active', 'free', 'api', '1h', 'https://example.com/page']);
    const paused = await cli(core, 'watch', 'list', '--state', 'paused', '--repo', 'pages');
    expect(paused.out[1]!.split(/\s+/)).toEqual(['1', 'paused', 'mr', 'pages', '15m', MR]);
  });

  test('@file instructions are read', async () => {
    const core = setup();
    const file = path.join(core.config.configDir, 'instructions.md');
    fs.writeFileSync(file, 'Summarize new posts\n');
    const r = await cli(
      core,
      'watch',
      'add',
      'https://example.com/page',
      '--repo',
      'pages',
      '--instructions',
      `@${file}`,
    );
    expect(r).toEqual({ code: 0, out: ['Automation #1 created (free, pages)'], err: [] });
    expect(core.watches.get(1)!.instructions).toBe('Summarize new posts');
  });

  test('unreadable @file exits 2', async () => {
    const core = setup();
    const r = await cli(core, 'run', '--repo', 'pages', '--prompt', '@/does/not/exist.md');
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toContain('/does/not/exist.md');
    expect(queuedRuns(core)).toEqual([]);
  });

  describe('chat tool processes', () => {
    function chatSetup(core: Core) {
      const configFile = path.join(core.config.configDir, 'automator.config.json');
      fs.writeFileSync(configFile, JSON.stringify({ dataDir: core.config.dataDir, repositories: {}, gitlab: {} }));
      const session = core.chats.create({ repository: 'pages', provider: 'pi', model: 'm', agent: null });
      core.db.prepare('UPDATE chat_sessions SET mcp_nonce = ? WHERE id = ?').run('ab12', session.id);
      const runId = Number(
        core.db
          .prepare(
            `INSERT INTO runs (watch_id, repository, status, trigger, priority, reason, model, provider, queued_at, started_at, isolation, chat_session_id)
             VALUES (NULL, 'pages', 'running', 'adhoc', 0, 'ad-hoc', 'm', 'pi', 1, 1, 'copy', ?)`,
          )
          .run(session.id).lastInsertRowid,
      );
      return { configFile, session, runId };
    }
    const waitFor = async (condition: () => boolean) => {
      for (let i = 0; i < 500 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(condition()).toBe(true);
    };

    test('mcp subcommand serves ask_user for a session', async () => {
      const core = setup();
      const { configFile, session, runId } = chatSetup(core);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const lines: Record<string, unknown>[] = [];
      let buffer = '';
      stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
        for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
          lines.push(JSON.parse(buffer.slice(0, i)) as Record<string, unknown>);
          buffer = buffer.slice(i + 1);
        }
      });
      const done = runCli(
        ['mcp', '--chat-session', String(session.id), '--nonce', 'ab12', '--config', configFile],
        { out: () => {}, err: () => {}, confirm: async () => false, stdin, stdout },
        core,
      );
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
      await waitFor(() => lines.some((line) => line.id === 1));
      expect(JSON.stringify(lines[0])).toContain('ask_user');
      stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask_user', arguments: { question: 'Left or right?', options: ['Left', 'Right'] } } })}\n`,
      );
      await waitFor(() => core.chats.get(session.id)?.question !== null);
      expect(core.chats.get(session.id)!.question).toMatchObject({ text: 'Left or right?', runId });
      core.db.prepare('UPDATE chat_sessions SET question_answer = ? WHERE id = ?').run('Right', session.id);
      await waitFor(() => lines.some((line) => line.id === 2));
      expect(lines.find((line) => line.id === 2)).toMatchObject({
        result: { content: [{ type: 'text', text: 'Right' }] },
      });
      stdin.end();
      expect(await done).toBe(0);
    });

    test('chat-tool subcommand reads JSON from stdin', async () => {
      const core = setup();
      const { configFile, session } = chatSetup(core);
      const stdin = new PassThrough();
      const out: string[] = [];
      const done = runCli(
        ['chat-tool', 'ask_user', '--chat-session', String(session.id), '--nonce', 'ab12', '--config', configFile],
        { out: (s) => out.push(s), err: () => {}, confirm: async () => false, stdin },
        core,
      );
      stdin.end(JSON.stringify({ question: 'Free text?' }));
      await waitFor(() => core.chats.get(session.id)?.question !== null);
      core.db.prepare('UPDATE chat_sessions SET question_answer = ? WHERE id = ?').run('forty-two', session.id);
      expect(await done).toBe(0);
      expect(JSON.parse(out[0]!)).toEqual({ content: [{ type: 'text', text: 'forty-two' }] });
    });

    test('chat-tool exits when its parent closes stdin after sending the input line', async () => {
      const core = setup();
      const { configFile, session } = chatSetup(core);
      const stdin = new PassThrough();
      const out: string[] = [];
      const done = runCli(
        ['chat-tool', 'ask_user', '--chat-session', String(session.id), '--nonce', 'ab12', '--config', configFile],
        { out: (s) => out.push(s), err: () => {}, confirm: async () => false, stdin },
        core,
      );
      stdin.write(`${JSON.stringify({ question: 'Still there?' })}\n`);
      await waitFor(() => core.chats.get(session.id)?.question !== null);
      stdin.end(); // the parent died
      expect(await done).toBe(0);
      expect(JSON.parse(out[0]!)).toMatchObject({ isError: true });
      // It did not consume an answer given afterwards.
      expect(core.chats.get(session.id)?.question).not.toBeNull();
    });

    test('chat-tool rejects an unknown tool and malformed input', async () => {
      const core = setup();
      const { configFile, session } = chatSetup(core);
      const run = async (name: string, input: string) => {
        const stdin = new PassThrough();
        const out: string[] = [];
        const done = runCli(
          ['chat-tool', name, '--chat-session', String(session.id), '--nonce', 'ab12', '--config', configFile],
          { out: (s) => out.push(s), err: () => {}, confirm: async () => false, stdin },
          core,
        );
        stdin.end(input);
        return { code: await done, out };
      };
      expect(JSON.parse((await run('nope', '{}')).out[0]!)).toMatchObject({ isError: true });
      const bad = await run('ask_user', '{not json');
      expect(bad.code).toBe(1);
    });
  });
});
