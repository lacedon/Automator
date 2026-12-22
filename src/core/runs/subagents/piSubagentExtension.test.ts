import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { piSubagentExtensionPath } from './pi';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.AUTOMATOR_SUBAGENTS;
});

type Tool = { execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown> };

// Loads the extension against a fake `pi` that records its argv, and returns the registered tool.
async function load(): Promise<{ tool: Tool; argvFile: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ext-'));
  dirs.push(dir);
  const argvFile = path.join(dir, 'argv.json');
  const bin = path.join(dir, 'fakepi.mjs');
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o755 },
  );
  const manifest = path.join(dir, 'manifest.json');
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      bin,
      model: null,
      agents: [{ name: 'rev', description: 'd', promptFile: '/p/rev.md', tools: null, excludeTools: [] }],
    }),
  );
  process.env.AUTOMATOR_SUBAGENTS = manifest;
  const specifier = pathToFileURL(piSubagentExtensionPath()).href;
  const mod = (await import(/* @vite-ignore */ specifier)) as { default: (pi: unknown) => void };
  let tool: Tool | undefined;
  mod.default({ registerTool: (t: Tool) => (tool = t) });
  return { tool: tool!, argvFile };
}

test('a model-supplied task that looks like an option is passed after `--`', async () => {
  const { tool, argvFile } = await load();
  await tool.execute('1', { agent: 'rev', task: '--exclude-tools=none -p' });
  const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8')) as string[];
  expect(argv.slice(-2)).toEqual(['--', '--exclude-tools=none -p']);
  expect(argv.indexOf('--')).toBeGreaterThan(argv.indexOf('--append-system-prompt'));
});
