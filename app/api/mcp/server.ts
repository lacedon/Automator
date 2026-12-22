import { McpServer } from '@modelcontextprotocol/server';

// One server per request (stateless). The handlers are set on the low-level server because the plan needs its own URI
// matching and error shapes.
export function createServer(): McpServer {
  const mcp = new McpServer({ name: 'automator', version: '1' }, { capabilities: { resources: {}, tools: {} } });
  mcp.server.setRequestHandler('resources/list', () => ({ resources: [] }));
  mcp.server.setRequestHandler('resources/templates/list', () => ({ resourceTemplates: [] }));
  mcp.server.setRequestHandler('tools/list', () => ({ tools: [] }));
  return mcp;
}
