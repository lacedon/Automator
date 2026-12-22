// Test harness for the MCP endpoint: a real core on a temporary database, real users and roles, and the SDK client
// calling the route handler in process. Each test file must mock '../../lib/core' with `holder.core`.
import fs from 'node:fs';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createCore, type Core, type Deps, type Permission } from '@core/index';
import { fakeClock } from '../../../test/helpers/clock';
import { testConfig, type DeepPartial } from '../../../test/helpers/config';
import type { Config } from '../../../src/core/config/schema';
import { DELETE, GET, POST } from './route';
import { holder } from './testHolder';

const handlers: Record<string, (request: Request) => Promise<Response>> = { GET, POST, DELETE };

export const send = async (url: string | URL, init?: RequestInit) => {
  const request = new Request(url, init);
  return handlers[request.method]!(request);
};

export type Actor = { id: number; token: string };

export function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

export function setup(options: { config?: DeepPartial<Config>; deps?: Partial<Deps> } = {}) {
  const config = testConfig(options.config);
  const clock = fakeClock();
  const core: Core = createCore(
    config,
    { clock, notifier: { async notifyNeedsYou() {} }, ...options.deps },
    { repositories: config.repositories },
  );
  holder.core = core;

  // Alpha holds `pages`, Beta holds `api`, and `tools` belongs to no Project.
  const addRepository = (name: string, projectId: number | null = null) => {
    const folder = path.join(config.configDir, 'repos', `r${core.repositories.list().length}`);
    fs.mkdirSync(folder, { recursive: true });
    unwrap(core.repositories.create({ name, folder, gitlab: 'corp', github: null, jira: null, validate: [] }));
    if (projectId !== null) {
      const current = core.projects.get(projectId)!.repositories;
      unwrap(core.projects.setRepositories(projectId, [...current, name]));
    }
    return folder;
  };
  const alpha = unwrap(core.projects.create('Alpha')).id;
  const beta = unwrap(core.projects.create('Beta')).id;
  unwrap(core.projects.setRepositories(alpha, ['pages']));
  unwrap(core.projects.setRepositories(beta, ['api']));
  addRepository('tools');

  const actorOf = (id: number): Actor => ({ id, token: unwrap(core.users.createToken(id, 'mcp', null)).token });
  const admin = actorOf(core.users.list().find((u) => u.username === 'admin')!.id);

  let roles = 0;
  const user = (name: string, ...grants: [Permission, number | null][]): Actor => {
    const { id } = unwrap(core.users.create(name, 'correct-horse-battery'));
    for (const [permission, projectId] of grants) {
      roles += 1;
      const role = unwrap(core.access.createRole(`role-${roles}`, [permission]));
      unwrap(core.access.assign(id, role.id, projectId));
    }
    return actorOf(id);
  };

  const url = (query = '') => `http://x/api/mcp${query}`;
  const clients: Client[] = [];
  const connect = async (actor: Actor = admin, query = ''): Promise<Client> => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url(query)), {
        fetch: send,
        requestInit: { headers: { authorization: `Bearer ${actor.token}` } },
      }),
    );
    clients.push(client);
    return client;
  };

  const close = async () => {
    for (const client of clients.splice(0)) await client.close();
    core.close();
  };

  return { core, clock, config, alpha, beta, admin, user, addRepository, connect, url, close };
}

export type Harness = ReturnType<typeof setup>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function read(client: Client, uri: string): Promise<any> {
  const result = await client.readResource({ uri });
  const content = result.contents[0]!;
  if (!('text' in content)) throw new Error('Expected a text resource');
  return JSON.parse(content.text);
}

// The protocol error of a resource read that must fail.
export async function readError(
  client: Client,
  uri: string,
): Promise<{ code: number; message: string; data: unknown }> {
  try {
    await client.readResource({ uri });
  } catch (error) {
    const { code, message, data } = error as { code: number; message: string; data: unknown };
    return { code, message, data };
  }
  throw new Error(`Reading ${uri} did not fail`);
}

// A tool call's parsed payload; failures carry `error`.
export async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content[0]!;
  if (content.type !== 'text') throw new Error('Expected a text result');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { isError: result.isError === true, body: JSON.parse(content.text) as any };
}

export const names = (page: { items: { name: string }[] }) => page.items.map((item) => item.name);
