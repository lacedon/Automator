import type { Database } from '../db/open';
import type { AppError } from '../domain/result';

// Validates an Agent chosen for a new Automation, Ad-hoc run or Chat: it must exist now. Returns the stored
// spelling of the name (references keep the canonical case), or the error to report.
export function checkAgentRef(db: Database, name: string): { name: string } | { error: AppError } {
  const stored = db.prepare('SELECT name FROM agents WHERE name = ? COLLATE NOCASE').pluck().get(name) as
    string | undefined;
  return stored === undefined
    ? { error: { code: 'INVALID_INPUT', field: 'agent', message: `Agent "${name}" does not exist` } }
    : { name: stored };
}
