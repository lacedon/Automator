import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { testConfig } from '../../../../test/helpers/config';
import { resolveSecrets } from '../../config/load';
import type { ProviderName } from '../../domain/types';
import { createClaudeCodeLauncher } from '../claudeCodeLauncher';
import { createCodexLauncher } from '../codexLauncher';
import { createCopilotLauncher } from '../copilotLauncher';
import { createOpenCodeLauncher } from '../opencodeLauncher';
import { createPiLauncher } from '../piLauncher';
import type { ProviderLauncher, ProviderStartOptions } from '../providerLauncher';
import type { SubAgentLaunch, SubAgentSpec } from './types';

const SNAPSHOT = path.resolve('test/fixtures/fake-snapshot.mjs');
const FAKE = path.resolve('test/fixtures/fake-copilot.mjs');
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const agent = (name: string, over: Partial<SubAgentSpec> = {}): SubAgentSpec => ({
  name,
  description: `${name} description`,
  instructions: `Instructions of ${name}`,
  allowAllTools: true,
  allowedTools: [],
  blockedTools: [],
  ...over,
});

type Snapshot = {
  argv: string[];
  agentsFile: Record<string, Record<string, unknown>> | null;
  manifest: { agents: { name: string }[] } | null;
  opencodeAgents: Record<string, string> | null;
};

function setup(provider: ProviderName, target: string, denyTools: string[] = [], bin = SNAPSHOT) {
  const model = 'selected-model';
  const config = testConfig({
    providers: { [provider]: { bin, defaultModel: model, models: [model] } },
    runs: { denyTools },
  });
  cleanups.push(() => fs.rmSync(config.configDir, { recursive: true, force: true }));
  const repo = path.join(config.configDir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const runDir = path.join(config.configDir, 'runs', '7');
  fs.mkdirSync(runDir, { recursive: true });
  const snapshot = path.join(runDir, 'snapshot.json');
  const record = path.join(runDir, 'record.json');
  const env = {
    ...process.env,
    FAKE_SNAPSHOT: snapshot,
    FAKE_SNAPSHOT_TARGET: target,
    FAKE_CLAUDE_RECORD: record,
    FAKE_PI_RECORD: record,
    FAKE_OPENCODE_RECORD: record,
    FAKE_CODEX_RECORD: record,
    FAKE_COPILOT_RECORD: record,
  };
  const subDir = path.join(runDir, 'subagents');
  const prompt = `prompt text ${path.join(runDir, 'result.json')}`;
  const base: ProviderStartOptions = {
    cwd: repo,
    prompt,
    model,
    transcriptPath: path.join(runDir, 'transcript.md'),
    logPath: path.join(runDir, 'cli.log'),
    env,
  };
  const subAgents = (over: Partial<SubAgentLaunch> = {}): SubAgentLaunch => ({
    agents: [agent('reviewer'), agent('developer')],
    runAgent: agent('developer'),
    dir: subDir,
    providerVersion: '2.3.2',
    ...over,
  });
  const secrets = resolveSecrets(config, env);
  const read = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  return { config, base, subDir, snapshot, record, subAgents, secrets, prompt, read, logPath: base.logPath };
}

async function run(launcher: ProviderLauncher, options: ProviderStartOptions) {
  const process = launcher.start(options);
  return process.exited;
}

describe('Claude Code launcher', () => {
  test('without subAgents nothing changes: no --agents, no depth env, no dir', async () => {
    const s = setup('claude-code', 'fake-claude.mjs');
    expect(await run(createClaudeCodeLauncher(s.config, s.secrets), s.base)).toEqual({ code: 0, signal: null });
    const snap = s.read<Snapshot>(s.snapshot);
    expect(snap.argv).not.toContain('--agents');
    expect(snap.agentsFile).toBeNull();
    expect(s.read<{ env: Record<string, string> }>(s.record).env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBeUndefined();
    expect(fs.existsSync(s.subDir)).toBe(false);
  });

  test('with subAgents: --agents file exists while running, env is set, dir is removed afterwards (AC42)', async () => {
    const s = setup('claude-code', 'fake-claude.mjs');
    const seen: unknown[] = [];
    const launcher = createClaudeCodeLauncher(s.config, s.secrets);
    const exit = await run(launcher, {
      ...s.base,
      subAgents: s.subAgents({
        agents: [agent('reviewer', { blockedTools: ['Bash(git push *)'] }), agent('developer')],
        onPrepared: (report) => seen.push(report),
      }),
    });
    expect(exit).toEqual({ code: 0, signal: null });
    const snap = s.read<Snapshot>(s.snapshot);
    expect(Object.keys(snap.agentsFile ?? {})).toEqual(['reviewer']);
    expect(snap.argv.at(snap.argv.indexOf('--agents') + 1)).toBe(path.join(s.subDir, 'agents.json'));
    expect(s.read<{ env: Record<string, string> }>(s.record).env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe('1');
    expect(fs.existsSync(s.subDir)).toBe(false);
    // AC41: the warning reaches the Run log and the caller.
    expect(fs.readFileSync(s.logPath, 'utf8')).toMatch(/WARNING.*claude-code.*Bash\(git push \*\)/);
    expect(seen).toHaveLength(1);
    expect((seen[0] as { warnings: string[] }).warnings).toHaveLength(1);
  });

  test('denyTools still fails the Run before anything is materialized (AC44)', async () => {
    const s = setup('claude-code', 'fake-claude.mjs', ['Bash']);
    const exit = await run(createClaudeCodeLauncher(s.config, s.secrets), { ...s.base, subAgents: s.subAgents() });
    expect(exit.error?.code).toBe('PROVIDER_CAPABILITY_UNSUPPORTED');
    expect(fs.existsSync(s.subDir)).toBe(false);
  });

  test('the dir is also removed when the provider cannot be spawned', async () => {
    const s = setup('claude-code', 'fake-claude.mjs', [], path.join('/nonexistent', 'claude'));
    const exit = await run(createClaudeCodeLauncher(s.config, s.secrets), { ...s.base, subAgents: s.subAgents() });
    expect(exit.error?.code).toBe('SPAWN_FAILED');
    expect(fs.existsSync(s.subDir)).toBe(false);
  });
});

describe('pi launcher', () => {
  test('without subAgents nothing changes', async () => {
    const s = setup('pi', 'fake-pi.mjs');
    await run(createPiLauncher(s.config, s.secrets), s.base);
    const snap = s.read<Snapshot>(s.snapshot);
    expect(snap.argv).not.toContain('-e');
    expect(snap.manifest).toBeNull();
  });

  test('extension and manifest are passed before the prompt; denyTools reach the manifest and the main process', async () => {
    const s = setup('pi', 'fake-pi.mjs', ['write']);
    const exit = await run(createPiLauncher(s.config, s.secrets), { ...s.base, subAgents: s.subAgents() });
    expect(exit).toEqual({ code: 0, signal: null });
    const snap = s.read<Snapshot>(s.snapshot);
    expect(snap.argv.at(-1)).toBe(s.prompt);
    expect(snap.argv[snap.argv.indexOf('-e') + 1]).toMatch(/piSubagentExtension\.mjs$/);
    expect(snap.argv).toContain('--exclude-tools');
    expect(snap.manifest?.agents.map((a) => a.name)).toEqual(['reviewer']);
    expect(fs.existsSync(s.subDir)).toBe(false);
  });
});

describe('opencode launcher', () => {
  test('without subAgents nothing changes: args still start with --auto run', async () => {
    const s = setup('opencode', 'fake-opencode.mjs');
    await run(createOpenCodeLauncher(s.config, s.secrets), s.base);
    const snap = s.read<Snapshot>(s.snapshot);
    expect(snap.argv.slice(0, 2)).toEqual(['--auto', 'run']);
    expect(snap.opencodeAgents).toBeNull();
  });

  test('--standalone leads the args, config dir env is set, prompt stays last', async () => {
    const s = setup('opencode', 'fake-opencode.mjs');
    const exit = await run(createOpenCodeLauncher(s.config, s.secrets), { ...s.base, subAgents: s.subAgents() });
    expect(exit).toEqual({ code: 0, signal: null });
    const snap = s.read<Snapshot>(s.snapshot);
    expect(snap.argv.slice(0, 3)).toEqual(['--standalone', '--auto', 'run']);
    expect(snap.argv.at(-1)).toBe(s.prompt);
    expect(Object.keys(snap.opencodeAgents ?? {})).toEqual(['reviewer.md']);
    expect(fs.existsSync(s.subDir)).toBe(false);
  });
});

describe('Copilot and Codex launchers: limitation note, Run still starts (AC39)', () => {
  test('copilot', async () => {
    const s = setup('copilot', 'unused', [], FAKE);
    const launcher = createCopilotLauncher(s.config, s.secrets);
    const exit = await run(launcher, { ...s.base, subAgents: s.subAgents() });
    expect(exit.error).toBeUndefined();
    const argv = s.read<{ argv: string[] }>(s.record).argv;
    expect(argv.filter((arg) => arg.startsWith('--agent'))).toEqual([]);
    expect(fs.readFileSync(s.logPath, 'utf8')).toMatch(/Copilot.*no sub-agents/i);
    expect(fs.existsSync(s.subDir)).toBe(false);
  });

  test('codex', async () => {
    const s = setup('codex', 'unused', [], path.resolve('test/fixtures/fake-codex.mjs'));
    const exit = await run(createCodexLauncher(s.config, s.secrets), { ...s.base, subAgents: s.subAgents() });
    expect(exit.error).toBeUndefined();
    expect(fs.readFileSync(s.logPath, 'utf8')).toMatch(/Codex.*no sub-agents/i);
    expect(fs.existsSync(s.subDir)).toBe(false);
  });
});
