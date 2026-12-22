import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { names, read, readError, send, setup, type Actor, type Harness } from './testing';

vi.mock('../../lib/core', async () => {
  const { holder } = await import('./testHolder');
  return { getCore: () => holder.core };
});

let h: Harness;
let alice: Actor; // reads Alpha only
let gina: Actor; // reads everything

beforeEach(() => {
  h = setup();
  alice = h.user('alice', ['read', h.alpha]);
  gina = h.user('gina', ['read', null]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.close();
});

const projects = async (actor: Actor, query = '') =>
  names(await read(await h.connect(actor, query), 'automator://projects'));
const repositories = async (actor: Actor, query = '') =>
  names(await read(await h.connect(actor, query), 'automator://repositories'));

describe('what a user sees', () => {
  test('without a project parameter: everything the user can read, unassigned included', async () => {
    expect(await projects(gina)).toEqual(['Alpha', 'Beta']);
    expect(await repositories(gina)).toEqual(['api', 'pages', 'tools']);
    expect(await projects(alice)).toEqual(['Alpha']);
    expect(await repositories(alice)).toEqual(['pages']);
  });

  test('a project parameter narrows to that Project and hides unassigned Repositories', async () => {
    expect(await projects(gina, '?project=Beta')).toEqual(['Beta']);
    expect(await repositories(gina, '?project=Beta')).toEqual(['api']);
    expect(await repositories(alice, '?project=Alpha')).toEqual(['pages']);
  });

  test('two project parameters show both; case and repeats do not matter', async () => {
    expect(await repositories(gina, '?project=alpha&project=BETA&project=Alpha')).toEqual(['api', 'pages']);
  });

  test('a user with no roles sees nothing', async () => {
    const nobody = h.user('nobody');
    expect(await projects(nobody)).toEqual([]);
    expect(await repositories(nobody)).toEqual([]);
  });

  test('items have the documented fields', async () => {
    const client = await h.connect(gina);

    expect(await read(client, 'automator://projects')).toEqual({
      items: [
        { id: h.alpha, name: 'Alpha', repositories: ['pages'] },
        { id: h.beta, name: 'Beta', repositories: ['api'] },
      ],
      nextCursor: null,
    });
    expect((await read(client, 'automator://repositories')).items[2]).toEqual({
      uri: 'automator://repositories/tools',
      name: 'tools',
      project: null,
      connections: { gitlab: 'corp', github: null, jira: null },
      problems: [],
    });
  });

  test('a problem with a Repository folder is reported without the path', async () => {
    const folder = h.addRepository('broken');
    (await import('node:fs')).rmSync(folder, { recursive: true });

    const page = await read(await h.connect(gina), 'automator://repositories');

    expect(page.items.find((item: { name: string }) => item.name === 'broken').problems).toEqual([
      'Folder does not exist: <path>',
    ]);
  });
});

describe('a rejected project parameter', () => {
  const forbidden = {
    error: { code: 'FORBIDDEN', message: 'The project parameter is not accepted', isRetryable: false },
  };

  test.each([
    ['an unknown Project', '?project=Nope'],
    ['an unreadable Project', '?project=Beta'],
    ['one unreadable Project among readable ones', '?project=Alpha&project=Beta'],
    ['an empty value', '?project='],
    ['a misspelled parameter', '?projects=Alpha'],
    ['any other parameter', '?project=Alpha&debug=1'],
  ])('%s gets the same 403', async (_name, query) => {
    const response = await send(h.url(query), {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.token}` },
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(forbidden);
  });
});

describe('paging', () => {
  const pages = async (actor: Actor) => {
    const client = await h.connect(actor);
    const result: string[][] = [];
    let cursor: string | null = null;
    do {
      const page: { items: { name: string }[]; nextCursor: string | null } = await read(
        client,
        cursor === null ? 'automator://repositories' : `automator://repositories?cursor=${cursor}`,
      );
      result.push(names(page));
      cursor = page.nextCursor;
    } while (cursor !== null);
    return result;
  };
  const add = (count: number, projectId: number | null) => {
    for (let i = 0; i < count; i++) h.addRepository(`repo-${String(i).padStart(2, '0')}`, projectId);
  };

  test('25 Repositories come in pages of 10, 10 and 5 with none repeated or missed', async () => {
    add(22, null);

    const result = await pages(gina);

    expect(result.map((page) => page.length)).toEqual([10, 10, 5]);
    expect(new Set(result.flat()).size).toBe(25);
  });

  test('exactly 10 give one page', async () => {
    add(7, null);
    expect((await pages(gina)).map((page) => page.length)).toEqual([10]);
  });

  test('hidden Repositories do not shorten a page', async () => {
    add(10, h.alpha);
    expect((await pages(alice)).map((page) => page.length)).toEqual([10, 1]);
  });
});

describe('resource URIs and errors', () => {
  const invalid = (uri: string) => ({ uri, code: 'INVALID_INPUT', isRetryable: false });

  test.each([
    'automator://projects?cursor=nonsense',
    'automator://projects?state=active',
    'automator://projects?cursor=',
  ])('%s is invalid', async (uri) => {
    const error = await readError(await h.connect(gina), uri);
    expect(error.code).toBe(-32602);
    expect(error.data).toEqual(invalid(uri));
  });

  test('an unknown resource is not found', async () => {
    const error = await readError(await h.connect(gina), 'automator://nothing');

    expect(error.code).toBe(-32602);
    expect(error.data).toEqual({ uri: 'automator://nothing', code: 'NOT_FOUND', isRetryable: false });
  });

  test('a Repository uri is percent-encoded', async () => {
    h.addRepository('a b,c/d');

    const page = await read(await h.connect(gina), 'automator://repositories');

    expect(page.items[0].uri).toBe('automator://repositories/a%20b%2Cc%2Fd');
  });

  test.each([
    ['a busy database', 'SQLITE_BUSY', 'UNAVAILABLE', true],
    ['an unexpected failure', 'BOOM', 'INTERNAL_ERROR', false],
  ])('%s is reported without its internal message', async (_name, sqliteCode, code, isRetryable) => {
    const client = await h.connect(gina);
    vi.spyOn(h.core.repositories, 'list').mockImplementation(() => {
      throw Object.assign(new Error('secret internals'), { code: sqliteCode });
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const error = await readError(client, 'automator://repositories');

    expect(error.code).toBe(-32603);
    expect(error.data).toEqual({ uri: 'automator://repositories', code, isRetryable });
    expect(error.message).not.toContain('secret');
  });
});
