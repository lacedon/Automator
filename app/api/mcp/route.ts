import { createMcpHandler } from '@modelcontextprotocol/server';
import { getCore } from '../../lib/core';
import { json } from '../http';
import { authenticate, isDatabaseBusy } from './auth';
import { Context } from './context';
import { createServer } from './server';

export const dynamic = 'force-dynamic';

const refuse = (status: number, code: string, message: string) =>
  json({ error: { code, message, isRetryable: false } }, status);

// The order of these checks is part of the contract: authentication, Origin, the mcp.enabled setting, the query.
async function handle(request: Request): Promise<Response> {
  const authentication = authenticate(request.headers.get('authorization'));
  if (!authentication.ok) return authentication.response;
  // MCP clients are not web pages. Refusing every Origin rules out DNS rebinding.
  if (request.headers.has('origin')) return refuse(403, 'FORBIDDEN', 'Browser requests are not accepted');
  if (!getCore().configs.base.mcp.enabled) return refuse(404, 'NOT_FOUND', 'MCP is disabled');
  let context: Context | null;
  try {
    context = Context.from(getCore(), authentication.userId, new URL(request.url).searchParams);
  } catch (error) {
    if (!isDatabaseBusy(error)) throw error;
    return json({ error: { code: 'UNAVAILABLE', message: 'The database is busy', isRetryable: true } }, 503);
  }
  if (context === null) return refuse(403, 'FORBIDDEN', 'The project parameter is not accepted');
  if (request.method !== 'POST') {
    const response = refuse(405, 'INVALID_INPUT', 'Use POST: this server is stateless');
    response.headers.set('Allow', 'POST');
    return response;
  }
  const ctx = context;
  // No subscriptions: they would hold a connection open for as long as the client likes.
  return createMcpHandler(() => createServer(ctx), { maxSubscriptions: 0 }).fetch(request);
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
