import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { testConfig } from '../../../../test/helpers/config';
import { resolveSecrets } from '../../config/load';
import type { SubAgentLaunch, SubAgentSpec } from '../../runs/subagents/types';
import { createAcpDriver, type AcpProvider } from './acpDriver';
import { createPiRpcDriver } from './piRpcDriver';
import type { SessionHandle, ToolPolicy } from './sessionDriver';

const FAKE_ACP = path.resolve('test/fixtures/fake-acp-agent.mjs');
const FAKE_PI = path.resolve('test/fixtures/fake-pi-rpc.mjs');
const open: ToolPolicy = { allowAll: true, allowed: [], blocked: [], denyTools: [] };
const cleanups: (() => void)[] = [];
const handles: SessionHandle[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.kill();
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

type Rec = {
  type: string;
  argv?: string[];
  env?: Record<string, string>;
  message?: { method?: string; params?: Record<string, unknown> };
};

function setup(provider: AcpProvider | 'pi') {
  const config = testConfig({
    providers: {
      pi: { bin: FAKE_PI, defaultModel: 'pi-model', models: [] },
      copilot: { bin: FAKE_ACP, defaultModel: 'm', models: [] },
      opencode: { bin: FAKE_ACP, defaultModel: 'm', models: [] },
      'claude-code': { bin: 'claude', acpBin: FAKE_ACP, defaultModel: 'm', models: [] },
      codex: { bin: 'codex', acpBin: FAKE_ACP, defaultModel: 'm', models: [] },
    },
  });
  cleanups.push(() => fs.rmSync(config.configDir, { recursive: true, force: true }));
  const dir = path.join(config.configDir, 'session');
  fs.mkdirSync(dir, { recursive: true });
  const record = path.join(dir, 'record.jsonl');
  const logPath = path.join(dir, 'session.log');
  const subDir = path.join(config.configDir, 'chat-subagents', 'abc');
  const env = { ...process.env, FAKE_ACP_RECORD: record, FAKE_PI_RECORD: record, FAKE_ACP_SCRIPT: '{}' };
  const secrets = resolveSecrets(config, env);
  const driver =
    provider === 'pi'
      ? createPiRpcDriver(config, secrets, { stdinGraceMs: 150, killGraceMs: 150, requestTimeoutMs: 2000 })
      : createAcpDriver(provider, config, secrets, { stdinGraceMs: 150, killGraceMs: 150, requestTimeoutMs: 2000 });
  const subAgents: SubAgentLaunch = {
    agents: [agent('reviewer', { blockedTools: ['Edit'] }), agent('developer')],
    runAgent: agent('developer'),
    dir: subDir,
    providerVersion: '2.3.2',
  };
  const start = (withSubAgents: boolean) => {
    const handle = driver.start({
      cwd: dir,
      model: 'm',
      env,
      logPath,
      tools: open,
      sessionDir: path.join(dir, 'pi-sessions'),
      ...(withSubAgents ? { subAgents } : {}),
    });
    handles.push(handle);
    return handle;
  };
  const received = (): Rec[] =>
    fs.existsSync(record)
      ? fs
          .readFileSync(record, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Rec)
      : [];
  return { start, received, subDir, logPath };
}

describe('ACP driver sub-agents (AC43)', () => {
  test('claude-code: agents go into session/new _meta, depth env is set, unchanged when undefined', async () => {
    const plain = setup('claude-code');
    await plain.start(false).ready;
    const plainNew = plain.received().find((r) => r.message?.method === 'session/new');
    expect(plainNew?.message?.params).not.toHaveProperty('_meta');
    expect(plain.received().find((r) => r.type === 'start')?.env?.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBeUndefined();

    const s = setup('claude-code');
    const handle = s.start(true);
    await handle.ready;
    const created = s.received().find((r) => r.message?.method === 'session/new');
    const meta = created?.message?.params?._meta as { claudeCode: { options: { agents: Record<string, unknown> } } };
    expect(Object.keys(meta.claudeCode.options.agents)).toEqual(['reviewer']);
    expect(s.received().find((r) => r.type === 'start')?.env?.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe('1');
  });

  test('copilot: Chat still starts, the limitation is logged', async () => {
    const s = setup('copilot');
    const handle = s.start(true);
    await handle.ready;
    expect(fs.readFileSync(s.logPath, 'utf8')).toMatch(/Copilot.*no sub-agents/i);
    expect(fs.existsSync(s.subDir)).toBe(false);
  });

  test('opencode: ACP chat is a logged limitation', async () => {
    const s = setup('opencode');
    await s.start(true).ready;
    expect(fs.readFileSync(s.logPath, 'utf8')).toMatch(/opencode.*sub-agents/i);
    expect(s.received().find((r) => r.type === 'start')?.argv).toEqual(['acp']);
  });
});

describe('pi RPC driver sub-agents (AC43)', () => {
  test('extension and manifest exist while the session lives and are removed when it stops', async () => {
    const s = setup('pi');
    const handle = s.start(true);
    await handle.ready;
    const start = s.received().find((r) => r.type === 'start')!;
    const argv = start.argv!;
    expect(argv.filter((a) => a === '-e')).toHaveLength(2);
    expect(argv.some((a) => /piSubagentExtension\.mjs$/.test(a))).toBe(true);
    expect(start.env?.AUTOMATOR_SUBAGENTS).toBe(path.join(s.subDir, 'manifest.json'));
    expect(fs.existsSync(path.join(s.subDir, 'manifest.json'))).toBe(true);

    await handle.stop();
    await handle.exited;
    expect(fs.existsSync(s.subDir)).toBe(false);
  });

  test('killed session (crash) also cleans up; without subAgents nothing changes', async () => {
    const s = setup('pi');
    const handle = s.start(true);
    await handle.ready;
    handle.kill();
    await handle.exited;
    expect(fs.existsSync(s.subDir)).toBe(false);

    const plain = setup('pi');
    await plain.start(false).ready;
    const argv = plain.received().find((r) => r.type === 'start')!.argv!;
    expect(argv.filter((a) => a === '-e')).toHaveLength(1);
    expect(plain.received().find((r) => r.type === 'start')!.env?.AUTOMATOR_SUBAGENTS).toBeUndefined();
  });
});

describe('pi RPC driver sub-agents: spawn failure', () => {
  test('a synchronous spawn failure removes the materialization', () => {
    const s = setup('pi');
    const config = testConfig({ providers: { pi: { bin: FAKE_PI, defaultModel: 'pi-model', models: [] } } });
    cleanups.push(() => fs.rmSync(config.configDir, { recursive: true, force: true }));
    const driver = createPiRpcDriver(config, resolveSecrets(config, process.env));
    const subDir = path.join(config.configDir, 'chat-subagents', 'leak');
    expect(() =>
      driver.start({
        cwd: config.configDir,
        model: 'm',
        env: process.env,
        logPath: path.join(config.configDir, 'missing-dir', 'session.log'),
        tools: open,
        subAgents: { agents: [agent('reviewer')], dir: subDir },
      }),
    ).toThrow();
    expect(fs.existsSync(subDir)).toBe(false);
    expect(s.subDir).toBeDefined();
  });
});
