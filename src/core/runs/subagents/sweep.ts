import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Where sub-agent materializations live (always inside the Data Dir, never in a provider folder or a Repository).
export const CHAT_SUBAGENTS_DIR = 'chat-subagents';

export function runSubAgentsDir(dataRoot: string, runId: number): string {
  return path.join(dataRoot, 'runs', String(runId), 'subagents');
}

// One directory per session process (a restart of the same Chat gets a fresh one), so processes never share files.
export function chatSubAgentsDir(dataRoot: string, sessionId: number): string {
  return path.join(dataRoot, CHAT_SUBAGENTS_DIR, `${sessionId}-${randomUUID()}`);
}

// Startup recovery: no provider process survives a worker restart, so every materialization is an orphan
// (a resumed Chat materializes again when its process starts). Returns how many were removed.
export function sweepSubAgentDirs(dataRoot: string): number {
  let removed = 0;
  const remove = (target: string) => {
    if (!fs.existsSync(target)) return;
    fs.rmSync(target, { recursive: true, force: true });
    removed += 1;
  };
  try {
    for (const entry of fs.readdirSync(path.join(dataRoot, 'runs'), { withFileTypes: true })) {
      if (entry.isDirectory()) remove(path.join(dataRoot, 'runs', entry.name, 'subagents'));
    }
  } catch {
    // No runs directory yet.
  }
  const chatRoot = path.join(dataRoot, CHAT_SUBAGENTS_DIR);
  try {
    for (const entry of fs.readdirSync(chatRoot)) remove(path.join(chatRoot, entry));
  } catch {
    // No chat directory yet.
  }
  fs.rmSync(chatRoot, { recursive: true, force: true });
  return removed;
}
