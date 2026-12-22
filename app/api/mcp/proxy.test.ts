import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createCore, type Core } from '@core/index';
import { testConfig } from '../../../test/helpers/config';

const holder = vi.hoisted(() => ({ core: null as unknown }));
vi.mock('../../lib/core', () => ({ getCore: () => holder.core }));

const { proxy } = await import('../../../proxy');

let core: Core;
let token: string;

beforeEach(() => {
  const config = testConfig();
  core = createCore(config, { notifier: { async notifyNeedsYou() {} } }, { repositories: config.repositories });
  holder.core = core;
  const user = core.users.create('alice', 'correct-horse-battery');
  if (!user.ok) throw new Error(JSON.stringify(user.error));
  const created = core.users.createToken(user.value.id, 'mcp', null);
  if (!created.ok) throw new Error(JSON.stringify(created.error));
  token = created.value.token;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  core.close();
});

const call = (headers: Record<string, string>) =>
  proxy(new NextRequest('http://x/api/mcp', { method: 'POST', headers }));
const basic = () => `Basic ${Buffer.from('alice:correct-horse-battery').toString('base64')}`;

test('a valid token passes through to the MCP route', () => {
  const response = call({ authorization: `Bearer ${token}` });

  expect(response.status).toBe(200);
  expect(response.headers.get('x-middleware-next')).toBe('1');
});

test.each([
  ['no credentials', () => ({})],
  ['a wrong token', () => ({ authorization: 'Bearer atk_wrong' })],
  ['Basic auth', () => ({ authorization: basic() })],
  [
    'a session cookie',
    () => ({ cookie: `automator-session=${core.users.signIn('alice', 'correct-horse-battery')!.token}` }),
  ],
])('%s on /api/mcp gets 401 with a Bearer challenge', (_name, headers) => {
  const response = call(headers());

  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer realm="Automator"');
});

test.each([
  [
    'an expired',
    (userId: number) => {
      const created = core.users.createToken(userId, 'old', Date.now() + 1000);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2000 });
      return created;
    },
  ],
  [
    'a revoked',
    (userId: number) => {
      const created = core.users.createToken(userId, 'gone', null);
      if (created.ok) core.users.revokeToken(userId, created.value.id);
      return created;
    },
  ],
  [
    'a disabled user’s',
    (userId: number) => {
      const created = core.users.createToken(userId, 'mine', null);
      core.users.setDisabled(userId, true);
      return created;
    },
  ],
])('%s token gets 401', (_name, make) => {
  const userId = core.users.list().find((u) => u.username === 'alice')!.id;
  const created = make(userId);
  if (!created.ok) throw new Error(JSON.stringify(created.error));

  expect(call({ authorization: `Bearer ${created.value.token}` }).status).toBe(401);
});

test('a busy database answers 503', async () => {
  vi.spyOn(core.users, 'userForToken').mockImplementation(() => {
    throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  });

  const response = call({ authorization: `Bearer ${token}` });

  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { code: 'UNAVAILABLE', isRetryable: true } });
});

test('other API paths still accept Basic auth', () => {
  const response = proxy(new NextRequest('http://x/api/runs', { method: 'POST', headers: { authorization: basic() } }));

  expect(response.headers.get('x-middleware-next')).toBe('1');
});
