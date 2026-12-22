import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { send, setup, type Harness } from './testing';

vi.mock('../../lib/core', async () => {
  const { holder } = await import('./testHolder');
  return { getCore: () => holder.core };
});

let h: Harness;
beforeEach(() => {
  h = setup();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.close();
});

const REVISION = '2026-07-28';

test('subscriptions are refused at once, so no connection stays open', async () => {
  const response = await send(h.url(), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${h.admin.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': REVISION,
      'mcp-method': 'subscriptions/listen',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'subscriptions/listen',
      params: {
        notifications: { resourcesListChanged: true },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': REVISION,
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });

  // Reading the body to its end only finishes if the server closes the stream.
  expect(await response.text()).toContain('Subscription limit reached');
}, 2000);

const callTool = async (version: string, params: Record<string, unknown>) => {
  const modern = version === REVISION;
  const response = await send(h.url(), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${h.admin.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': version,
      ...(modern ? { 'mcp-method': 'tools/call' } : {}),
      ...(modern && typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        ...params,
        ...(modern
          ? {
              _meta: {
                'io.modelcontextprotocol/protocolVersion': REVISION,
                'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            }
          : {}),
      },
    }),
  });
  const text = await response.text();
  return JSON.parse(text.startsWith('{') ? text : text.split('data: ')[1]!);
};

describe.each(['2025-11-25', REVISION])('a malformed tool call (%s)', (version) => {
  test.each([
    ['a string', 'TOP-SECRET'],
    ['null', null],
    ['an array', ['TOP-SECRET']],
  ])('with %s as arguments is an ordinary tool error and is logged', async (_name, args) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { result } = await callTool(version, { name: 'pause_automation', arguments: args });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      error: { code: 'INVALID_INPUT', message: 'arguments must be an object', isRetryable: false, field: 'arguments' },
    });
    expect(log.mock.calls.join('\n')).toContain(`mcp pause_automation user=${h.admin.id} result="INVALID_INPUT"`);
  });

  test.each([{ arguments: {} }, { name: 7 }])('without a tool name (%j) is refused in plain words', async (params) => {
    const { error } = await callTool(version, params);

    expect(error.code).toBe(-32602);
    expect(error.message).not.toContain('invalid_type');
  });
});
