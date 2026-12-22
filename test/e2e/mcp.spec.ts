import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, test } from '@playwright/test';
import { bootstrap } from '../../src/core/index';

// The MCP endpoint of the built app, on the same port as the web UI. No browser is involved.
let token: string;
const created: number[] = [];

const withCore = <T>(action: (core: ReturnType<typeof bootstrap>) => T): T => {
  const core = bootstrap({ configPath: process.env.AUTOMATOR_E2E_CONFIG! });
  try {
    return action(core);
  } finally {
    core.close();
  }
};

test.beforeAll(() => {
  token = withCore((core) => {
    const admin = core.users.list().find((user) => user.username === 'admin')!;
    const result = core.users.createToken(admin.id, 'e2e-mcp', null);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.value.token;
  });
});

// Other specs count the seeded Automations.
test.afterAll(() => withCore((core) => created.forEach((id) => core.watches.delete(id))));

test('a client reads a resource and creates an Automation', async ({ baseURL }) => {
  const client = new Client({ name: 'e2e', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/api/mcp', baseURL), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  try {
    const repositories = await client.readResource({ uri: 'automator://repositories' });
    expect(JSON.stringify(repositories.contents)).toContain('automator://repositories/pages');

    const result = await client.callTool({
      name: 'create_automation',
      arguments: { target: 'https://example.com/mcp-e2e', repository: 'pages', instructions: 'Watch it' },
    });
    expect(result.isError).toBeFalsy();
    const [content] = result.content;
    const { automation } = JSON.parse((content as { text: string }).text) as { automation: { id: number } };
    created.push(automation.id);

    const read = await client.readResource({ uri: `automator://automations/${automation.id}` });
    expect(JSON.stringify(read.contents)).toContain('https://example.com/mcp-e2e');
  } finally {
    await client.close();
  }
});

test('without a token the endpoint answers 401 with a Bearer challenge', async ({ baseURL }) => {
  const response = await fetch(new URL('/api/mcp', baseURL), { method: 'POST', body: '{}' });

  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer realm="Automator"');
});
