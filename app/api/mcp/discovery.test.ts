import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { GitHubClient, GitLabClient } from '@core/index';
import { call, names, read, readError, setup, unwrap, type Actor, type Harness } from './testing';

vi.mock('../../lib/core', async () => {
  const { holder } = await import('./testHolder');
  return { getCore: () => holder.core };
});

const mr = { title: 'Add login', state: 'opened', sourceBranch: 'feature/login' };
const pr = { title: 'Fix crash', state: 'merged', sourceBranch: 'fix/crash' };
let gitlabFails = false;

let h: Harness;
let alice: Actor; // reads and writes Alpha
let ron: Actor; // only reads Alpha
let gina: Actor; // reads everything

beforeEach(() => {
  gitlabFails = false;
  h = setup({
    config: {
      github: { public: { host: 'github.com', tokenEnv: 'AUTOMATOR_GITHUB_TOKEN' } },
      providers: { codex: { defaultModel: 'codex-model' } },
    },
    deps: {
      gitlab: () =>
        ({
          mr: async () => {
            if (gitlabFails) throw new Error('GitLab said no, see /var/log/automator/gitlab.log');
            return mr;
          },
        }) as unknown as GitLabClient,
      github: () => ({ mr: async () => pr }) as unknown as GitHubClient,
    },
  });
  alice = h.user('alice', ['write', h.alpha]);
  ron = h.user('ron', ['read', h.alpha]);
  gina = h.user('gina', ['read', null]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.close();
});

const addGitHubRepository = () => {
  const { folder } = h.core.repositories.get('pages')!;
  unwrap(h.core.repositories.create({ name: 'web', folder, gitlab: null, github: 'public', jira: null, validate: [] }));
};

describe('a Repository', () => {
  test('has everything needed to create an Automation in it', async () => {
    const client = await h.connect(alice);

    expect(await read(client, 'automator://repositories/pages')).toEqual({
      uri: 'automator://repositories/pages',
      name: 'pages',
      project: 'Alpha',
      connections: { gitlab: 'corp', github: null, jira: 'corp' },
      problems: [],
      provider: 'copilot',
      models: ['claude-sonnet-4.5'],
      defaultModel: 'claude-sonnet-4.5',
      intervals: { mr: '15m', default: '2h' },
      initialReview: 'baseline-only',
      jiraEnabled: false,
      skills: expect.any(Array),
      // A new installation comes with seeded Agents assigned to each workflow.
      defaultAgents: { mr: expect.any(String), jira: expect.any(String), free: expect.any(String) },
    });
  });

  test('reflects the overrides of its Project', async () => {
    unwrap(h.core.configs.setValues(h.beta, { provider: 'codex' }));
    const client = await h.connect(gina);

    expect(await read(client, 'automator://repositories/api')).toMatchObject({
      provider: 'codex',
      models: ['codex-model'],
      defaultModel: 'codex-model',
    });
    expect(await read(client, 'automator://repositories/pages')).toMatchObject({ provider: 'copilot' });
  });

  test('names the default Agents: its own assignment first, then the installation-wide one', async () => {
    const agent = (name: string) => {
      const result = h.core.agents.createAgent({ name, instructions: 'x' });
      return result.ok ? result.value.name : '';
    };
    const global = agent('Global');
    const local = agent('Local');
    h.core.agents.assign(null, 'mr-watch', global);
    h.core.agents.assign(null, 'free-watch', global);
    h.core.agents.assign(null, 'jira-watch', global);
    h.core.agents.assign('pages', 'free-watch', local);

    const repository = await read(await h.connect(alice), 'automator://repositories/pages');

    expect(repository.defaultAgents).toEqual({ mr: global, jira: global, free: local });
  });

  test('names no default Agent when its own assignment was emptied', async () => {
    const agent = (name: string) => {
      const result = h.core.agents.createAgent({ name, instructions: 'x' });
      return result.ok ? result.value.name : '';
    };
    const local = agent('Local');
    h.core.agents.assign(null, 'free-watch', agent('Global'));
    h.core.agents.assign('pages', 'free-watch', local);
    h.core.agents.deleteAgent(local);

    const repository = await read(await h.connect(alice), 'automator://repositories/pages');

    expect(repository.defaultAgents.free).toBeNull();
  });

  test('is read by its encoded name, ignoring case', async () => {
    h.addRepository('a b,c/d');
    const client = await h.connect(gina);

    expect((await read(client, 'automator://repositories/a%20b%2Cc%2Fd')).name).toBe('a b,c/d');
    expect((await read(client, 'automator://repositories/PAGES')).name).toBe('pages');
  });

  test.each(['api', 'nope'])('that is hidden or unknown (%s) is not found', async (name) => {
    const error = await readError(await h.connect(alice), `automator://repositories/${name}`);

    expect(error.data).toMatchObject({ code: 'NOT_FOUND' });
    expect(error.message).not.toContain('pages');
  });
});

describe('connections and Agents', () => {
  test('connections are those of visible Repositories, without secrets', async () => {
    addGitHubRepository();

    expect(await read(await h.connect(gina), 'automator://connections')).toEqual({
      items: [
        { type: 'github', name: 'public', host: 'github.com' },
        { type: 'gitlab', name: 'corp', host: 'gitlab.example.com' },
        { type: 'jira', name: 'corp', host: 'jira.example.com' },
      ],
      nextCursor: null,
    });
    expect((await read(await h.connect(gina, '?project=Beta'), 'automator://connections')).items).toEqual([
      { type: 'gitlab', name: 'corp', host: 'gitlab.example.com' },
    ]);
  });

  test('Agents are listed by name only, 10 per page', async () => {
    const seeded = h.core.agents.listAgents().length;
    for (let i = seeded + 1; i <= 11; i++)
      h.core.agents.createAgent({ name: `Agent-${i}`, instructions: 'secret recipe' });
    const client = await h.connect(alice);

    const first = await read(client, 'automator://agents');
    const second = await read(client, `automator://agents?cursor=${first.nextCursor}`);

    expect(first.items).toHaveLength(10);
    expect(Object.keys(first.items[0])).toEqual(['name', 'description']);
    expect(names(second)).toEqual(['Agent-11']);
    expect(second.nextCursor).toBeNull();
  });

  test('a host written with a port and no scheme is shown as written', async () => {
    await h.close();
    h = setup({ config: { gitlab: { bare: { host: 'git.example.com:8443', tokenEnv: 'T' } } } });
    const { folder } = h.core.repositories.get('pages')!;
    unwrap(
      h.core.repositories.create({ name: 'ported', folder, gitlab: 'bare', github: null, jira: null, validate: [] }),
    );

    const { items } = await read(await h.connect(), 'automator://connections');

    expect(items).toContainEqual({ type: 'gitlab', name: 'bare', host: 'git.example.com:8443' });
  });

  test('connections are ordered by type, then name', async () => {
    await h.close();
    const extra = { host: 'https://git2.example.com', tokenEnv: 'T' };
    h = setup({ config: { gitlab: { zeta: extra, alpha: extra } } });
    const { folder } = h.core.repositories.get('pages')!;
    // Repository order is the reverse of connection order.
    for (const [name, gitlab] of [
      ['a-repo', 'zeta'],
      ['z-repo', 'alpha'],
    ] as const) {
      unwrap(h.core.repositories.create({ name, folder, gitlab, github: null, jira: null, validate: [] }));
    }

    const { items } = await read(await h.connect(), 'automator://connections');

    expect(items.map((c: { type: string; name: string }) => `${c.type}/${c.name}`)).toEqual([
      'gitlab/alpha',
      'gitlab/corp',
      'gitlab/zeta',
      'jira/corp',
    ]);
  });

  test('connections page at 10', async () => {
    const connections = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`extra-${i}`, { host: `https://git${i}.example.com`, tokenEnv: 'T' }]),
    );
    await h.close();
    h = setup({ config: { gitlab: connections } });
    const { folder } = h.core.repositories.get('pages')!;
    for (const name of Object.keys(connections)) {
      unwrap(h.core.repositories.create({ name, folder, gitlab: name, github: null, jira: null, validate: [] }));
    }

    const page = await read(await h.connect(), 'automator://connections');

    expect(page.items).toHaveLength(10);
    expect(page.nextCursor).not.toBeNull();
  });
});

test('no response reveals a secret, a token variable or a folder', async () => {
  const client = await h.connect(gina);
  const { id } = unwrap(
    h.core.watches.create({ target: 'https://example.com/s', repository: 'pages', instructions: 'Watch it' }),
  );
  const run = h.core.queue.enqueueWatch({
    watchId: id,
    repository: 'pages',
    trigger: 'schedule',
    reason: 'due',
    model: 'claude-sonnet-4.5',
  });
  const uris = [
    ...['projects', 'repositories', 'repositories/pages', 'agents', 'connections', 'needs-you'],
    ...['automations', `automations/${id}`, `automations/${id}/runs`, `runs/${run.id}`],
  ];

  const text = JSON.stringify(await Promise.all(uris.map((path) => read(client, `automator://${path}`))));

  for (const secret of ['GITLAB_TOKEN', 'JIRA_TOKEN', 'GITHUB_TOKEN', h.config.configDir]) {
    expect(text).not.toContain(secret);
  }
});

test('the server lists and describes its resources', async () => {
  const client = await h.connect(alice);

  expect((await client.listResources()).resources.map((r) => r.uri)).toEqual(
    expect.arrayContaining([
      'automator://projects',
      'automator://repositories',
      'automator://agents',
      'automator://connections',
    ]),
  );
  expect((await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate)).toEqual(
    expect.arrayContaining([
      'automator://projects{?cursor}',
      'automator://repositories{?cursor}',
      'automator://repositories/{name}',
      'automator://agents{?cursor}',
      'automator://connections{?cursor}',
    ]),
  );
  const instructions = client.getInstructions()!;
  expect(instructions).toContain('percent-encoded');
  const uris = [
    ...(await client.listResources()).resources.map((r) => r.uri),
    ...(await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate),
  ];
  for (const uri of uris) expect(instructions).toContain(uri);
});

describe('preview_target', () => {
  const preview = async (actor: Actor, args: Record<string, unknown>) =>
    call(await h.connect(actor), 'preview_target', args);
  const mrUrl = 'https://gitlab.example.com/g/p/-/merge_requests/7';

  test('is listed as read-only, with its inputs', async () => {
    const { tools } = await (await h.connect(alice)).listTools();
    const tool = tools.find((t) => t.name === 'preview_target')!;

    expect(tool.annotations).toEqual({ readOnlyHint: true });
    expect(tool.inputSchema).toMatchObject({
      type: 'object',
      properties: { target: { type: 'string' }, repository: { type: 'string' } },
      required: ['target', 'repository'],
      additionalProperties: false,
    });
  });

  test('describes a merge request', async () => {
    expect(await preview(alice, { target: mrUrl, repository: 'pages' })).toEqual({
      isError: false,
      body: { kind: 'mr', preview: mr },
    });
  });

  test('accepts the Repository name in any case', async () => {
    unwrap(h.core.projects.setRepositories(h.alpha, ['pages']));

    expect(await preview(alice, { target: mrUrl, repository: 'PAGES' })).toEqual({
      isError: false,
      body: { kind: 'mr', preview: mr },
    });
  });

  test('describes a pull request', async () => {
    addGitHubRepository();
    h.core.projects.setRepositories(h.alpha, ['pages', 'web']);

    const result = await preview(alice, { target: 'https://github.com/o/r/pull/3', repository: 'web' });

    expect(result.body).toEqual({ kind: 'mr', preview: pr });
  });

  test('still returns the kind when the preview is unavailable, without server paths', async () => {
    gitlabFails = true;

    expect((await preview(alice, { target: mrUrl, repository: 'pages' })).body).toEqual({
      kind: 'mr',
      preview: null,
      previewError: 'GitLab said no, see <path>',
    });
  });

  test.each([
    ['an invalid target', { target: 'nonsense', repository: 'pages' }, 'INVALID_TARGET'],
    ['a hidden Repository', { target: mrUrl, repository: 'api' }, 'NOT_FOUND'],
    ['an unknown Repository', { target: mrUrl, repository: 'nope' }, 'NOT_FOUND'],
    ['a missing field', { target: mrUrl }, 'INVALID_INPUT'],
    ['a wrong type', { target: 7, repository: 'pages' }, 'INVALID_INPUT'],
    ['an unknown field', { target: mrUrl, repository: 'pages', extra: 1 }, 'INVALID_INPUT'],
  ])('%s gives an error', async (_name, args, code) => {
    const result = await preview(alice, args);

    expect(result.isError).toBe(true);
    expect(result.body.error).toMatchObject({ code, message: expect.any(String), isRetryable: false });
    expect(JSON.stringify(result.body)).not.toContain('tools');
  });

  test('names the offending field', async () => {
    expect((await preview(alice, { target: mrUrl })).body.error.field).toBe('repository');
    expect((await preview(alice, { target: mrUrl, repository: 'pages', extra: 1 })).body.error.field).toBe('extra');
  });

  test('needs write access', async () => {
    const result = await preview(ron, { target: mrUrl, repository: 'pages' });
    expect(result.body.error).toMatchObject({ code: 'FORBIDDEN', isRetryable: false });
  });

  test('an unknown tool is a protocol error', async () => {
    const client = await h.connect(alice);
    await expect(client.callTool({ name: 'nope', arguments: {} })).rejects.toThrow('Unknown tool');
  });
});
