import { invalidInput } from './errors';

export const PAGE_SIZE = 10;

export type Page<T> = { items: T[]; nextCursor: string | null };

// Cursors are opaque to clients: a base64url number whose meaning depends on the list.
export const encodeCursor = (value: number): string => Buffer.from(`c${value}`).toString('base64url');

export function decodeCursor(cursor: string | undefined): number | null {
  if (cursor === undefined) return null;
  const match = /^c(\d{1,15})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (match === null) throw invalidInput('cursor', 'Invalid cursor');
  return Number(match[1]);
}

export function paginate<T>(items: T[], cursor: string | undefined): Page<T> {
  const start = decodeCursor(cursor) ?? 0;
  const end = start + PAGE_SIZE;
  return { items: items.slice(start, end), nextCursor: end < items.length ? encodeCursor(end) : null };
}
