import { getCore } from '../../lib/core';
import { json } from '../http';

// The MCP endpoint takes an access token only: no Basic auth and no session cookie. Shared by proxy.ts and the route.
export type Authentication = { ok: true; userId: number } | { ok: false; response: Response };

export const isDatabaseBusy = (error: unknown): boolean =>
  /^SQLITE_(BUSY|LOCKED)/.test(String((error as { code?: unknown } | null)?.code));

function refused(status: number, code: string, message: string, isRetryable: boolean): Authentication {
  return { ok: false, response: json({ error: { code, message, isRetryable } }, status) };
}

export function authenticate(header: string | null): Authentication {
  const token = /^Bearer\s+(\S+)$/i.exec(header ?? '')?.[1];
  let userId: number | undefined;
  try {
    userId = getCore().users.userForToken(token)?.id;
  } catch (error) {
    // Using a token records its last use, so even authentication can meet a locked database.
    if (!isDatabaseBusy(error)) throw error;
    return refused(503, 'UNAVAILABLE', 'The database is busy; try again shortly', true);
  }
  if (userId !== undefined) return { ok: true, userId };
  const result = refused(401, 'UNAUTHENTICATED', 'A valid access token is required', false);
  if (!result.ok) result.response.headers.set('WWW-Authenticate', 'Bearer realm="Automator"');
  return result;
}
