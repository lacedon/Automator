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

// For lists whose members come and go between two pages: the cursor is the last id shown, so nothing is skipped.
// The items must be in ascending id order.
export function paginateById<T extends { id: number }>(items: T[], cursor: string | undefined): Page<T> {
  const after = decodeCursor(cursor) ?? 0;
  const rest = items.filter((item) => item.id > after);
  const page = rest.slice(0, PAGE_SIZE);
  return { items: page, nextCursor: rest.length > PAGE_SIZE ? encodeCursor(page.at(-1)!.id) : null };
}
