import fs from 'node:fs/promises';
import type { Run } from '@core/index';
import { runItem, visibleAutomation } from './automations';
import type { Context } from './context';
import { notFound } from './errors';
import { PAGE_SIZE, decodeCursor, encodeCursor } from './paging';
import { hidePaths } from './paths';
import { uriOf } from './uri';

export const TRANSCRIPT_PAGE_CHARS = 20_000;

// Keyed by the last Run id of the previous page, so Runs added in between cause no repeats.
export function runList(ctx: Context, automationId: number, cursor: string | undefined) {
  const watch = visibleAutomation(ctx, automationId);
  const runs = ctx.core.read.automationRuns(watch.id, { before: decodeCursor(cursor), limit: PAGE_SIZE + 1 });
  const items = runs.slice(0, PAGE_SIZE);
  return {
    items: items.map(runItem),
    nextCursor: runs.length > PAGE_SIZE ? encodeCursor(items.at(-1)!.id) : null,
  };
}

// Only Runs of Automations; Ad-hoc runs are not part of this server.
function visibleRun(ctx: Context, id: number): Run & { watchId: number } {
  const run = ctx.core.read.run(id);
  if (run === null || run.watchId === null || !ctx.sees(run.repository)) throw notFound('Run not found');
  return run as Run & { watchId: number };
}

export function runDetail(ctx: Context, id: number) {
  const run = visibleRun(ctx, id);
  return {
    ...runItem(run),
    automationUri: uriOf('automations', run.watchId),
    trigger: run.trigger,
    provider: run.provider,
    model: run.model,
    branch: run.branch,
    error: run.error === null ? null : { code: run.error.code, message: hidePaths(ctx.core, run.error.message) },
    transcriptUri: uriOf('runs', run.id, 'transcript'),
  };
}

const isContinuation = (byte: number) => (byte & 0xc0) === 0x80;
const sequenceLength = (lead: number) => (lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1);

// The byte length of the first `limit` characters, leaving out a character that is still being written.
function pageLength(buffer: Buffer, limit: number): number {
  let characters = 0;
  let last = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (isContinuation(buffer[i]!)) continue;
    if (characters === limit) return i;
    characters += 1;
    last = i;
  }
  return buffer.length > 0 && last + sequenceLength(buffer[last]!) > buffer.length ? last : buffer.length;
}

// The cursor is a byte offset, so a transcript that is still growing can be followed.
export async function transcriptPage(ctx: Context, id: number, cursor: string | undefined) {
  const run = visibleRun(ctx, id);
  const offset = decodeCursor(cursor) ?? 0;
  let file: fs.FileHandle;
  try {
    file = await fs.open(run.transcriptPath ?? ctx.core.dataDir.transcriptPath(run.id), 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: '', nextCursor: null };
    throw error;
  }
  try {
    const { size } = await file.stat();
    // A character takes at most 4 bytes; the extra ones show whether more follows.
    const buffer = Buffer.alloc(Math.max(0, Math.min(size - offset, TRANSCRIPT_PAGE_CHARS * 4 + 4)));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    const length = pageLength(buffer.subarray(0, bytesRead), TRANSCRIPT_PAGE_CHARS);
    const end = offset + length;
    // Nothing but an unfinished character left means this is the current end.
    const more = length > 0 && end < size && pageLength(buffer.subarray(length, bytesRead), 1) > 0;
    return { text: buffer.toString('utf8', 0, length), nextCursor: more ? encodeCursor(end) : null };
  } finally {
    await file.close();
  }
}
