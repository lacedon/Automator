import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { call, setup, unwrap, type Actor, type Harness } from './testing';

vi.mock('../../lib/core', async () => {
  const { holder } = await import('./testHolder');
  return { getCore: () => holder.core };
});

let h: Harness;
let alice: Actor; // writes Alpha
let ron: Actor; // only reads Alpha

beforeEach(() => {
  h = setup({
    config: {
      jira: { enabled: true },
      github: { public: { host: 'github.com', tokenEnv: 'AUTOMATOR_GITHUB_TOKEN' } },
    },
  });
  const { folder } = h.core.repositories.get('pages')!;
  unwrap(h.core.repositories.create({ name: 'web', folder, gitlab: null, github: 'public', jira: null, validate: [] }));
  unwrap(h.core.projects.setRepositories(h.alpha, ['pages', 'web']));
  alice = h.user('alice', ['write', h.alpha]);
  ron = h.user('ron', ['read', h.alpha]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.close();
});

const mrUrl = 'https://gitlab.example.com/g/p/-/merge_requests/7';
const freeUrl = 'https://example.com/status';
const free = { target: freeUrl, repository: 'pages', instructions: 'Watch it' };

const create = async (args: Record<string, unknown>, actor = alice, query = '') =>
  call(await h.connect(actor, query), 'create_automation', args);

describe('creating', () => {
  test.each([
    ['a merge request', { target: mrUrl, repository: 'pages' }, 'mr'],
    ['a pull request', { target: 'https://github.com/o/r/pull/3', repository: 'web' }, 'mr'],
    ['a Jira ticket', { target: 'PROJ-1', repository: 'pages' }, 'jira'],
    ['a free-form target', free, 'free'],
  ])('%s creates an Automation owned by the token user', async (_name, args, kind) => {
    const { isError, body } = await create(args);

    expect(isError).toBe(false);
    expect(body.automation).toMatchObject({ kind, repository: args.repository, state: 'active' });
    expect(body.automation.uri).toBe(`automator://automations/${body.automation.id}`);
    expect(h.core.access.ownerOf('watches', body.automation.id)).toBe(alice.id);
  });

  test('stores name, interval, model, Agent and initial review', async () => {
    h.core.agents.createAgent({ name: 'Reviewer', instructions: 'x' });

    const { body } = await create({
      target: mrUrl,
      repository: 'PAGES',
      name: 'Login MR',
      interval: '30m',
      model: 'claude-sonnet-4.5',
      agent: 'reviewer',
      initialReview: 'unresolved',
    });

    expect(body.automation).toMatchObject({
      name: 'Login MR',
      repository: 'pages',
      interval: '30m',
      intervalIsDefault: false,
      model: 'claude-sonnet-4.5',
      modelIsDefault: false,
      agent: 'Reviewer',
      initialReview: 'unresolved',
      initialReviewIsDefault: false,
    });
  });

  test('leaves nothing behind when the owner cannot be stored', async () => {
    vi.spyOn(h.core.access, 'setOwner').mockImplementation(() => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    });

    const { body } = await create(free);

    expect(body.error).toMatchObject({ code: 'UNAVAILABLE', isRetryable: true });
    expect(h.core.watches.list()).toEqual([]);
  });

  test('cannot set a pre-check: the tool has no such input', async () => {
    const { tools } = await (await h.connect(alice)).listTools();
    const inputs = Object.keys(tools.find((t) => t.name === 'create_automation')!.inputSchema.properties!);

    expect(inputs.sort()).toEqual(
      ['agent', 'initialReview', 'instructions', 'interval', 'model', 'name', 'repository', 'target'].sort(),
    );
  });
});

describe('a refused create', () => {
  test.each([
    ['an invalid target', { target: 'nonsense', repository: 'pages' }, 'INVALID_TARGET'],
    ['free-form without instructions', { target: freeUrl, repository: 'pages' }, 'MISSING_INSTRUCTIONS'],
    ['an unknown model', { ...free, model: 'nope' }, 'INVALID_INPUT'],
    ['an unknown Agent', { ...free, agent: 'ghost' }, 'INVALID_INPUT'],
    ['a bad interval', { ...free, interval: 'soon' }, 'INVALID_INPUT'],
    ['a name that is too long', { ...free, name: 'x'.repeat(121) }, 'INVALID_INPUT'],
    ['a missing field', { repository: 'pages' }, 'INVALID_INPUT'],
    ['a wrong type', { ...free, agent: 1 }, 'INVALID_INPUT'],
    ['the removed agentId', { ...free, agentId: 1 }, 'INVALID_INPUT'],
    ['a pre-check script', { ...free, precheckScript: 'rm -rf /' }, 'INVALID_INPUT'],
    ['pre-check instructions', { ...free, precheckInstructions: 'check' }, 'INVALID_INPUT'],
    ['a hidden Repository', { ...free, repository: 'api' }, 'NOT_FOUND'],
    ['an unknown Repository', { ...free, repository: 'nope' }, 'NOT_FOUND'],
  ])('%s creates nothing', async (_name, args, code) => {
    const { isError, body } = await create(args);

    expect(isError).toBe(true);
    expect(body.error).toMatchObject({ code, message: expect.any(String), isRetryable: false });
    expect(JSON.stringify(body)).not.toContain('tools');
    expect(h.core.watches.list()).toEqual([]);
  });

  test('agentId is rejected with a message pointing at agent (AC15)', async () => {
    const { body } = await create({ ...free, agentId: 1 });

    expect(body.error).toMatchObject({ code: 'INVALID_INPUT', field: 'agentId' });
    expect(body.error.message).toMatch(/agentId.*agent.*name/i);
  });

  test('a duplicate names the existing Automation', async () => {
    const first = (await create(free)).body.automation.id;

    const { body } = await create(free);

    expect(body.error).toEqual({
      code: 'DUPLICATE_WATCH',
      message: `Already automated: Automation #${first}`,
      isRetryable: false,
    });
    expect(h.core.watches.list()).toHaveLength(1);
  });

  test('a Jira ticket while Jira checking is disabled', async () => {
    unwrap(h.core.configs.setValues(h.alpha, { 'jira/enabled': 'false' }));

    const { body } = await create({ target: 'PROJ-1', repository: 'pages' });

    expect(body.error).toMatchObject({ code: 'JIRA_DISABLED', isRetryable: false });
    expect(h.core.watches.list()).toEqual([]);
  });

  test('without write access', async () => {
    const { body } = await create(free, ron);

    expect(body.error).toMatchObject({ code: 'FORBIDDEN', isRetryable: false });
    expect(h.core.watches.list()).toEqual([]);
  });

  test('outside the Projects of the URL, even with write access', async () => {
    const both = h.user('both', ['write', null]);

    const { body } = await create(free, both, '?project=Beta');

    expect(body.error).toMatchObject({ code: 'NOT_FOUND' });
    expect(h.core.watches.list()).toEqual([]);
  });
});
