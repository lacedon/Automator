import { McpServer, ProtocolError } from '@modelcontextprotocol/server';
import type { Context } from './context';
import { toFailure, type McpFailure } from './errors';
import { RESOURCES, bareUri, isStatic, readResource, templateUri } from './resources';

const MIME = 'application/json';
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

function protocolError(uri: string, failure: McpFailure): ProtocolError {
  const { code, message, isRetryable } = failure;
  const rpcCode = code === 'UNAVAILABLE' || code === 'INTERNAL_ERROR' ? INTERNAL_ERROR : INVALID_PARAMS;
  return new ProtocolError(rpcCode, message, { uri, code, isRetryable });
}

// One server per request (stateless). The handlers are set on the low-level server because resources need their own URI
// matching and error shapes.
export function createServer(ctx: Context): McpServer {
  const mcp = new McpServer({ name: 'automator', version: '1' }, { capabilities: { resources: {}, tools: {} } });
  mcp.server.setRequestHandler('resources/list', () => ({
    resources: RESOURCES.filter(isStatic).map((resource) => ({
      uri: bareUri(resource),
      name: resource.name,
      description: resource.description,
      mimeType: MIME,
    })),
  }));
  mcp.server.setRequestHandler('resources/templates/list', () => ({
    resourceTemplates: RESOURCES.filter((r) => !isStatic(r) || r.query.length > 0).map((resource) => ({
      uriTemplate: templateUri(resource),
      name: resource.name,
      description: resource.description,
      mimeType: MIME,
    })),
  }));
  mcp.server.setRequestHandler('resources/read', async (request) => {
    const { uri } = request.params;
    try {
      const body = await readResource(ctx, uri);
      return { contents: [{ uri, mimeType: MIME, text: JSON.stringify(body) }] };
    } catch (error) {
      throw protocolError(uri, toFailure(error));
    }
  });
  mcp.server.setRequestHandler('tools/list', () => ({ tools: [] }));
  return mcp;
}
