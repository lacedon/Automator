import { isDatabaseBusy } from './auth';

export type ErrorCode =
  | 'UNAVAILABLE'
  | 'INTERNAL_ERROR'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'INVALID_INPUT'
  | 'INVALID_TARGET'
  | 'MISSING_INSTRUCTIONS'
  | 'DUPLICATE_WATCH'
  | 'INVALID_STATE'
  | 'NAME_TAKEN'
  | 'CONFLICT'
  | 'JIRA_DISABLED';

// A failure whose message is safe to show the client.
export class McpFailure extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }

  // True only when the same call may succeed shortly and this one changed nothing.
  get isRetryable(): boolean {
    return this.code === 'UNAVAILABLE';
  }
}

export const notFound = (what = 'Not found') => new McpFailure('NOT_FOUND', what);
export const invalidInput = (field: string, message: string) => new McpFailure('INVALID_INPUT', message, field);

// Anything that is not an McpFailure is logged here and never described to the client.
export function toFailure(error: unknown): McpFailure {
  if (error instanceof McpFailure) return error;
  if (isDatabaseBusy(error)) return new McpFailure('UNAVAILABLE', 'The database is busy; try again shortly');
  console.error(`${new Date().toISOString()} mcp: unexpected failure`, error);
  return new McpFailure('INTERNAL_ERROR', 'Unexpected error; check the current state before trying again');
}
