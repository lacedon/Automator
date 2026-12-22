import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { send, setup, type Harness } from './testing';

vi.mock('../../lib/core', async () => {
  const { holder } = await import('./testHolder');
  return { getCore: () => holder.core };
});

let h: Harness;
beforeEach(() => {
  h = setup();
});
afterEach(() => h.close());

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
