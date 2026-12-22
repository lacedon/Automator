import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { fakeClock } from '../../../../test/helpers/clock';
import { testConfig } from '../../../../test/helpers/config';
import { tempDb } from '../../../../test/helpers/db';
import { testRepositories } from '../../../../test/helpers/repositories';
import { AgentRegistry } from '../../agents/agentRegistry';
import { resolveSecrets } from '../../config/load';
import { toRun } from '../../db/rows';
import type { ProviderName, Run } from '../../domain/types';
import { DataDir } from '../../files/dataDir';
import { QueueService } from '../../queue/queueService';
import { ChatSessionService } from '../../chats/chatSessionService';
import { FreeformPrecheck } from '../../prechecks/freeform';
import type { Prechecks } from '../../prechecks/index';
import { createClaudeCodeLauncher } from '../claudeCodeLauncher';
import { createCodexLauncher } from '../codexLauncher';
import { createCopilotLauncher } from '../copilotLauncher';
import { createOpenCodeLauncher } from '../opencodeLauncher';
import { createPiLauncher } from '../piLauncher';
import type { ProviderLauncher } from '../providerLauncher';
import { RunExecutor } from '../runExecutor';
import { runSubAgentsDir } from './sweep';

// AC39-AC44 end to end: RunExecutor builds the sub-agents from the registry and the real launcher (over a fake
// provider binary) materializes them.

const SNAPSHOT = path.resolve('test/fixtures/fake-snapshot.mjs');
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

type Snapshot = {
  argv: string[];
  agentsFile: Record<string, unknown> | null;
  manifest: { agents: { name: string }[] } | null;
  opencodeAgents: Record<string, string> | null;
};

const PROVIDERS: {
  provider: ProviderName;
  bin: string;
  target?: string;
  expose: (snap: Snapshot) => string[] | null;
}[] = [
  {
    provider: 'claude-code',
    bin: SNAPSHOT,
    target: 'fake-claude.mjs',
    expose: (snap) => Object.keys(snap.agentsFile ?? {}),
  },
  {
    provider: 'pi',
    bin: SNAPSHOT,
    target: 'fake-pi.mjs',
    expose: (snap) => snap.manifest?.agents.map((a) => a.name) ?? [],
  },
  {
    provider: 'opencode',
    bin: SNAPSHOT,
    target: 'fake-opencode.mjs',
    expose: (snap) => Object.keys(snap.opencodeAgents ?? {}).map((f) => f.replace(/\.md$/, '')),
  },
  { provider: 'copilot', bin: path.resolve('test/fixtures/fake-copilot.mjs'), expose: () => null },
  { provider: 'codex', bin: path.resolve('test/fixtures/fake-codex.mjs'), expose: () => null },
];

function setup(provider: ProviderName, bin: string, target: string | undefined, denyTools: string[] = []) {
  const t = tempDb();
  const clock = fakeClock();
  const config = testConfig({
    providers: { [provider]: { bin, defaultModel: 'selected-model', models: ['selected-model'] } },
    runs: { denyTools, timeoutMs: 10_000 },
  });
  cleanups.push(() => {
    t.cleanup();
    fs.rmSync(config.configDir, { recursive: true, force: true });
  });
  const secrets = resolveSecrets(config, {});
  const dataDir = new DataDir(config.dataDir);
  const repositories = testRepositories(t.db, config);
  const agentsDir = path.join(config.configDir, 'agent-files');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, 'filey.md'), '---\nname: filey\ndescription: A file agent\n---\nFILE BODY\n');
  const agents = new AgentRegistry({
    db: t.db,
    agentsConfig: () => ({ source: 'both', dir: agentsDir, saveTo: 'db' }),
  });
  t.db.prepare("UPDATE agents SET instructions = 'Default instructions'").run();
  const created = agents.create({ name: 'Dbby', instructions: 'DB BODY' });
  if (!created.ok) throw new Error('could not create Dbby');

  const runDir = (id: number) => dataDir.runDir(id);
  const snapshot = path.join(config.configDir, 'snapshot.json');
  const record = path.join(config.configDir, 'record.json');
  const launchers = {
    'claude-code': createClaudeCodeLauncher(config, secrets),
    pi: createPiLauncher(config, secrets),
    opencode: createOpenCodeLauncher(config, secrets),
    copilot: createCopilotLauncher(config, secrets),
    codex: createCodexLauncher(config, secrets),
  } as Record<ProviderName, ProviderLauncher>;
  const wrapped = Object.fromEntries(
    Object.entries(launchers).map(([name, launcher]) => [
      name,
      {
        start: (o: Parameters<ProviderLauncher['start']>[0]) =>
          launcher.start({
            ...o,
            env: {
              ...o.env,
              FAKE_SNAPSHOT: snapshot,
              FAKE_SNAPSHOT_TARGET: target ?? '',
              FAKE_CLAUDE_RECORD: record,
              FAKE_PI_RECORD: record,
              FAKE_OPENCODE_RECORD: record,
              FAKE_CODEX_RECORD: record,
              FAKE_COPILOT_RECORD: record,
              FAKE_COPILOT_MODE: 'nothing',
            },
          }),
      },
    ]),
  ) as Record<ProviderName, ProviderLauncher>;
  const prechecks = { free: new FreeformPrecheck() } as unknown as Prechecks;
  const executor = new RunExecutor({
    db: t.db,
    agents,
    clock,
    config,
    repositories,
    dataDir,
    queue: new QueueService(t.db, clock, dataDir, config, repositories, new ChatSessionService(t.db, clock)),
    launchers: wrapped,
    prechecks,
    currentBranch: async () => 'main',
    onNeedsYou: async () => {},
  });
  const claim = (agent: string): Run => {
    const row = t.db
      .prepare(
        `INSERT INTO runs (watch_id, repository, status, trigger, priority, reason, adhoc_prompt, model, provider, agent, queued_at, started_at, workflow_type)
         VALUES (NULL, 'pages', 'running', 'adhoc', 0, 'ad-hoc', 'do it', 'selected-model', ?, ?, ?, ?, 'free-adhoc') RETURNING *`,
      )
      .get(provider, agent, clock.now(), clock.now());
    return toRun(row);
  };
  const read = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  const stored = (runId: number) =>
    t.db.prepare('SELECT sub_agents_json FROM runs WHERE id = ?').pluck().get(runId) as string | null;
  return { db: t.db, executor, claim, snapshot, read, runDir, dataDir, stored, config };
}

describe.each(PROVIDERS)('RunExecutor sub-agents: $provider', ({ provider, bin, target, expose }) => {
  test('exposes file and DB agents, withholds the Run agent, persists the report, cleans up (AC39, AC40, AC42)', async () => {
    const s = setup(provider, bin, target);
    const run = s.claim('filey');
    await s.executor.execute(run);
    const report = JSON.parse(s.stored(run.id) ?? 'null') as {
      provider: string;
      exposed: string[];
      notes: string[];
    } | null;
    expect(report).not.toBeNull();
    expect(report!.provider).toBe(provider);
    const log = fs.readFileSync(s.dataDir.cliLogPath(run.id), 'utf8');
    if (provider === 'copilot' || provider === 'codex') {
      // AC39: documented limitation, the Run still starts.
      expect(log).toMatch(/no sub-agents/i);
      expect(report!.exposed).toEqual([]);
      expect(report!.notes.join(' ')).toMatch(/no sub-agents/i);
    } else {
      const names = (expose(s.read<Snapshot>(s.snapshot)) ?? []).sort();
      expect(names).toContain('Dbby');
      expect(names).toContain('Default');
      expect(names).not.toContain('filey');
      expect([...report!.exposed].sort()).toEqual(names);
    }
    // The materialization of the Run is gone once the process exited.
    expect(fs.existsSync(runSubAgentsDir(s.dataDir.root, run.id))).toBe(false);
  });

  test('the other source is exposed when the Run agent is a DB agent', async () => {
    const s = setup(provider, bin, target);
    const run = s.claim('Dbby');
    await s.executor.execute(run);
    if (expose({ argv: [], agentsFile: null, manifest: null, opencodeAgents: null }) === null) return;
    const names = expose(s.read<Snapshot>(s.snapshot)) ?? [];
    expect(names).toContain('filey');
    expect(names).not.toContain('Dbby');
  });

  test('a Run whose only agent is its own gets no sub-agents and nothing is materialized', async () => {
    const s = setup(provider, bin, target);
    s.db.prepare("DELETE FROM agents WHERE name <> 'Dbby'").run();
    fs.rmSync(path.join(s.config.configDir, 'agent-files', 'filey.md'));
    const run = s.claim('Dbby');
    await s.executor.execute(run);
    expect(s.stored(run.id)).toBeNull();
    expect(fs.existsSync(runSubAgentsDir(s.dataDir.root, run.id))).toBe(false);
  });
});

describe('AC44 and AC41 through the executor', () => {
  test('denyTools still precede: claude-code fails before anything is materialized', async () => {
    const s = setup('claude-code', SNAPSHOT, 'fake-claude.mjs', ['Bash']);
    const run = s.claim('filey');
    const final = await s.executor.execute(run);
    expect(final.error?.code).toBe('PROVIDER_CAPABILITY_UNSUPPORTED');
    expect(fs.existsSync(runSubAgentsDir(s.dataDir.root, run.id))).toBe(false);
  });

  test('a rule the provider cannot enforce is persisted as a structured warning (AC41)', async () => {
    const s = setup('claude-code', SNAPSHOT, 'fake-claude.mjs');
    s.db.prepare("UPDATE agents SET blocked_tools = '[\"Bash(git push *)\"]' WHERE name = 'Dbby'").run();
    const run = s.claim('filey');
    await s.executor.execute(run);
    const report = JSON.parse(s.stored(run.id) ?? 'null') as { warnings: string[] };
    expect(report.warnings.join(' ')).toMatch(/claude-code.*Bash\(git push \*\)/);
    const model = toRun(s.db.prepare('SELECT * FROM runs WHERE id = ?').get(run.id));
    expect(model.subAgents?.warnings).toEqual(report.warnings);
    expect(fs.readFileSync(s.dataDir.cliLogPath(run.id), 'utf8')).toMatch(/WARNING.*Bash\(git push \*\)/);
  });
});
