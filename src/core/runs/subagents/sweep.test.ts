import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { chatSubAgentsDir, runSubAgentsDir, sweepSubAgentDirs } from './sweep';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('sub-agent directories (AC43)', () => {
  test('Run dirs live in runs/<id>/subagents; chat dirs are unique per start and outside runs/', () => {
    expect(runSubAgentsDir('/d', 5)).toBe(path.join('/d', 'runs', '5', 'subagents'));
    const a = chatSubAgentsDir('/d', 3);
    const b = chatSubAgentsDir('/d', 3);
    expect(a).not.toBe(b);
    expect(path.dirname(a)).toBe(path.join('/d', 'chat-subagents'));
  });

  test('sweep removes orphaned Run and chat materializations but keeps other Run files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
    roots.push(root);
    fs.mkdirSync(runSubAgentsDir(root, 1), { recursive: true });
    fs.writeFileSync(path.join(runSubAgentsDir(root, 1), 'agents.json'), '{}');
    fs.writeFileSync(path.join(root, 'runs', '1', 'transcript.md'), 'keep');
    fs.mkdirSync(runSubAgentsDir(root, 2), { recursive: true });
    const chat = chatSubAgentsDir(root, 9);
    fs.mkdirSync(chat, { recursive: true });
    fs.writeFileSync(path.join(chat, 'x'), 'x');

    expect(sweepSubAgentDirs(root)).toBe(3);

    expect(fs.existsSync(runSubAgentsDir(root, 1))).toBe(false);
    expect(fs.existsSync(runSubAgentsDir(root, 2))).toBe(false);
    expect(fs.existsSync(path.join(root, 'chat-subagents'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'runs', '1', 'transcript.md'), 'utf8')).toBe('keep');
  });

  test('sweep on a data dir without any is a no-op', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
    roots.push(root);
    expect(sweepSubAgentDirs(root)).toBe(0);
  });
});
