import { McpServer, ProtocolError } from '@modelcontextprotocol/server';
import type { Context } from './context';
import { toFailure, type McpFailure } from './errors';
import { RESOURCES, bareUri, isStatic, readResource, templateUri } from './resources';
import { callTool, listTools } from './tools';

const MIME = 'application/json';
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

const INSTRUCTIONS = [
  'Automator follows up on merge requests, pull requests, Jira tickets and other URLs through Automations.',
  'Read data from resources; change it with tools.',
  'Before creating an Automation, read automator://repositories, then automator://repositories/{name}.',
  'Lists return 10 items and a nextCursor: pass it back as ?cursor=, keeping the other query parameters.',
  'automator://automations also takes ?state= and ?repository=. Names in URIs are percent-encoded.',
  'Resources:',
  ...RESOURCES.map((resource) => `- ${templateUri(resource)}: ${resource.description}`),
].join('\n');

function protocolError(uri: string, failure: McpFailure): ProtocolError {
  const { code, message, isRetryable } = failure;
  const rpcCode = code === 'UNAVAILABLE' || code === 'INTERNAL_ERROR' ? INTERNAL_ERROR : INVALID_PARAMS;
  return new ProtocolError(rpcCode, message, { uri, code, isRetryable });
}

// One server per request (stateless). The handlers are set on the low-level server because resources need their own URI
// matching and error shapes.
export function createServer(ctx: Context): McpServer {
  const mcp = new McpServer(
    { name: 'automator', version: '1' },
    { capabilities: { resources: {}, tools: {} }, instructions: INSTRUCTIONS },
  );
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
  mcp.server.setRequestHandler('tools/list', () => ({ tools: listTools() }));
  // Not setRequestHandler('tools/call'): the SDK would answer a malformed call itself, with its raw validation message
  // and no audit line. The fallback handler gets the request as sent.
  // McpServer installs its own handler for the declared tools capability.
  mcp.server.removeRequestHandler('tools/call');
  mcp.server.fallbackRequestHandler = async ({ method, params }) => {
    if (method !== 'tools/call') throw new ProtocolError(METHOD_NOT_FOUND, 'Method not found');
    const name = params?.name;
    if (typeof name !== 'string') throw new ProtocolError(INVALID_PARAMS, 'A tool name is required');
    return callTool(ctx, name, params?.arguments === undefined ? {} : params.arguments);
  };
  return mcp;
}
