import fs from 'node:fs';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { bootstrap, createCore, loadConfig, type Core } from '@core/index';
import { fakeClock } from '../../../test/helpers/clock';
import { testConfig, type DeepPartial } from '../../../test/helpers/config';
import type { Config } from '../../../src/core/config/schema';

const holder = vi.hoisted(() => ({ core: null as unknown }));
vi.mock('../../lib/core', () => ({ getCore: () => holder.core }));

const { GET, POST, DELETE } = await import('./route');
const handlers: Record<string, (request: Request) => Response | Promise<Response>> = { GET, POST, DELETE };

const URL_ = 'http://x/api/mcp';
const HOUR = 3_600_000;

let core: Core;
let clock: ReturnType<typeof fakeClock>;
let userId: number;
let tokenId: number;
let token: string;

function start(overrides: DeepPartial<Config> = {}): void {
  const config = testConfig(overrides);
  clock = fakeClock();
  core = createCore(config, { clock, notifier: { async notifyNeedsYou() {} } }, { repositories: config.repositories });
  signUp(clock.now() + HOUR);
}

function signUp(expiresAt: number | null): void {
  holder.core = core;
  const user = core.users.create('alice', 'correct-horse-battery');
  if (!user.ok) throw new Error(JSON.stringify(user.error));
  userId = user.value.id;
  const created = core.users.createToken(userId, 'mcp', expiresAt);
  if (!created.ok) throw new Error(JSON.stringify(created.error));
  ({ token, id: tokenId } = created.value);
}

beforeEach(() => start());
afterEach(() => {
  vi.restoreAllMocks();
  core.close();
});

const send = async (url: string | URL, init?: RequestInit) => {
  const request = new Request(url, init);
  return handlers[request.method]!(request);
};

const bearer = (value = token) => ({ authorization: `Bearer ${value}` });

const initialize = (headers: Record<string, string> = bearer()) =>
  send(URL_, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }),
  });

async function connect(mode: 'legacy' | { pin: string }): Promise<Client> {
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(URL_), { fetch: send, requestInit: { headers: bearer() } }),
  );
  return client;
}

describe('connecting', () => {
  test.each([
    ['2025', 'legacy' as const, '2025-11-25'],
    ['2026-07-28', { pin: '2026-07-28' }, '2026-07-28'],
  ])('a valid token connects and lists resources and tools (%s protocol)', async (_name, mode, version) => {
    const client = await connect(mode);

    expect(client.getNegotiatedProtocolVersion()).toBe(version);
    expect((await client.listResources()).resources.map((r) => r.uri)).toContain('automator://automations');
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('create_automation');
    await client.close();
  });
});

describe('authentication', () => {
  const rejected = async (headers: Record<string, string>) => {
    const response = await initialize(headers);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer realm="Automator"');
  };

  test('no credentials', () => rejected({}));

  test('a wrong token', () => rejected(bearer('atk_wrong')));

  test('an expired token', async () => {
    clock.advance(2 * HOUR);
    await rejected(bearer());
  });

  test('a revoked token', async () => {
    core.users.revokeToken(userId, tokenId);
    await rejected(bearer());
  });

  test('a disabled user', async () => {
    core.users.setDisabled(userId, true);
    await rejected(bearer());
  });

  test('Basic auth with the right password', () =>
    rejected({ authorization: `Basic ${Buffer.from('alice:correct-horse-battery').toString('base64')}` }));

  test('a session cookie', async () => {
    const session = core.users.signIn('alice', 'correct-horse-battery')!;
    await rejected({ cookie: `automator-session=${session.token}` });
  });

  test('a busy database answers 503 and can be retried', async () => {
    vi.spyOn(core.users, 'userForToken').mockImplementation(() => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    });

    const response = await initialize();

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ error: { code: 'UNAVAILABLE', isRetryable: true } });
    expect(JSON.stringify(body)).not.toContain('locked');
  });
});

describe('request handling', () => {
  test('a request with an Origin header is refused', async () => {
    expect((await initialize({ ...bearer(), origin: 'http://x' })).status).toBe(403);
  });

  test.each(['GET', 'DELETE'])('%s answers 405', async (method) => {
    const response = await send(URL_, { method, headers: bearer() });

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  test('a busy database while checking the Projects answers 503', async () => {
    vi.spyOn(core.projects, 'list').mockImplementation(() => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    });

    const response = await send(`${URL_}?project=Alpha`, { method: 'POST', headers: bearer() });

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'UNAVAILABLE', isRetryable: true } });
  });
});

describe('the mcp.enabled setting', () => {
  test('MCP is enabled when the config has no mcp block', async () => {
    expect(core.configs.base.mcp).toEqual({ enabled: true });
    expect((await initialize()).status).toBe(200);
  });

  test('enabled: true accepts a client', async () => {
    core.close();
    start({ mcp: { enabled: true } });

    expect((await initialize()).status).toBe(200);
  });

  test.each(['GET', 'POST', 'DELETE'])('enabled: false answers 404 to %s', async (method) => {
    core.close();
    start({ mcp: { enabled: false } });

    expect((await send(URL_, { method, headers: bearer() })).status).toBe(404);
  });

  test('the Origin check comes before the setting', async () => {
    core.close();
    start({ mcp: { enabled: false } });

    expect((await initialize({ ...bearer(), origin: 'http://x' })).status).toBe(403);
  });

  test('enabled: false still answers 401 without a token', async () => {
    core.close();
    start({ mcp: { enabled: false } });

    expect((await initialize({})).status).toBe(401);
  });

  function configFile(mcp: unknown): string {
    const dir = fs.mkdtempSync(path.resolve('test-results', 'tmp', 'mcp-'));
    const file = path.join(dir, 'automator.config.json');
    fs.writeFileSync(file, JSON.stringify({ dataDir: './data', mcp }));
    return file;
  }

  test('editing the config file takes effect without a restart', async () => {
    const file = configFile({ enabled: true });
    core.close();
    // bootstrap() runs on the real clock, so this token does not expire.
    core = bootstrap({ configPath: file });
    signUp(null);
    expect((await initialize()).status).toBe(200);

    fs.writeFileSync(file, JSON.stringify({ dataDir: './data', mcp: { enabled: false } }));

    expect((await initialize()).status).toBe(404);
  });

  test('a non-boolean value is a config error', () => {
    expect(() => loadConfig({ path: configFile({ enabled: 'no' }) })).toThrow('mcp.enabled');
  });
});
