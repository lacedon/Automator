import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { fakeClock } from '../../../test/helpers/clock';
import { testConfig, type DeepPartial } from '../../../test/helpers/config';
import { insertWatch, tempDb } from '../../../test/helpers/db';
import { testRepositories } from '../../../test/helpers/repositories';
import { resolveSecrets } from '../config/load';
import type { Config } from '../config/schema';
import { AgentRegistry, type RegisteredAgent } from '../agents/agentRegistry';
import type { AgentInput } from '../agents/agentService';
import type { AgentsConfig } from '../config/agents';
import type { Database } from '../db/open';
import { toRun, toWatch } from '../db/rows';
import type { NeedsYouEvent, Run, WatchKind, WorkflowType } from '../domain/types';
import { DataDir } from '../files/dataDir';
import { createReadModels } from '../read-models/index';
import { ChatSessionService } from '../chats/chatSessionService';
import { QueueService } from '../queue/queueService';
import { HttpError } from '../http/fetchWithRetry';
import { FreeformPrecheck } from '../prechecks/freeform';
import type { Prechecks } from '../prechecks/index';
import type { JiraPrecheck } from '../prechecks/jira';
import type { Precheck, Snapshot } from '../prechecks/types';
import { createCopilotLauncher, type CopilotExit, type CopilotLauncher, type RunningProcess } from './copilotLauncher';
import { copilotResultSchema, RunExecutor, type InteractiveTurns, type ResultFileV1 } from './runExecutor';
import type { ProviderExit } from './providerLauncher';
import type { TurnHandle } from '../chats/sessionManager';

const FAKE = path.resolve('test/fixtures/fake-copilot.mjs');
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const candidate = { lastNoteId: 9, handledPipelineId: null, handledConflictSha: null };
const oldCursor = { lastNoteId: 1, handledPipelineId: null, handledConflictSha: null };

type SnapshotFn = () => Promise<Snapshot>;

type SetupOpts = {
  mode?: string;
  config?: DeepPartial<Config>;
  snapshot?: SnapshotFn;
  launcher?: CopilotLauncher;
  codexLauncher?: CopilotLauncher;
  jiraHasToken?: boolean;
  authorize?: (run: Run) => string | null;
  credentialEnv?: (run: Run) => Record<string, string>;
  chatSessions?: InteractiveTurns;
  agents?: Partial<AgentsConfig>;
};

function createAgent(agents: AgentRegistry, input: AgentInput): RegisteredAgent {
  const result = agents.create(input);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

function setup(opts: SetupOpts = {}) {
  const t = tempDb();
  cleanups.push(t.cleanup);
  const clock = fakeClock();
  const config = testConfig({
    providers: { copilot: { bin: FAKE } },
    ...opts.config,
    runs: { timeoutMs: 1500, ...opts.config?.runs },
  });
  const secrets = resolveSecrets(config, {});
  const dataDir = new DataDir(config.dataDir);
  const repositories = testRepositories(t.db, config);
  const real = createCopilotLauncher(config, secrets);
  const starts: Parameters<CopilotLauncher['start']>[0][] = [];
  const codexStarts: Parameters<CopilotLauncher['start']>[0][] = [];
  const launcher: CopilotLauncher = opts.launcher ?? {
    start(o) {
      starts.push(o);
      return real.start({ ...o, env: { ...o.env, FAKE_COPILOT_MODE: opts.mode ?? 'nothing' } });
    },
  };
  const codexLauncher: CopilotLauncher = opts.codexLauncher ?? {
    start(o) {
      codexStarts.push(o);
      return real.start({ ...o, env: { ...o.env, FAKE_COPILOT_MODE: opts.mode ?? 'nothing' } });
    },
  };
  const snapshot: SnapshotFn =
    opts.snapshot ??
    (async () => ({ events: [], cursorCandidate: candidate, title: 'New title', sourceBranch: 'feat/x' }));
  const stub: Precheck = { check: () => Promise.reject(new Error('not used')), snapshot };
  const prechecks: Prechecks = {
    mr: stub,
    jira: { ...stub, hasToken: () => opts.jiraHasToken ?? false } as unknown as JiraPrecheck,
    free: new FreeformPrecheck(),
  };
  const events: NeedsYouEvent[] = [];
  const onNeedsYou = vi.fn(async (e: NeedsYouEvent) => {
    events.push(e);
  });
  const currentBranch = vi.fn(async () => 'feat/x');
  t.db.prepare("UPDATE agents SET instructions = 'Default test Agent instructions.'").run();
  const agentsDir = path.join(path.dirname(t.file), 'agent-files');
  const agentsConfig: AgentsConfig = { source: 'db', dir: agentsDir, saveTo: 'file', ...opts.agents };
  const agents = new AgentRegistry({ db: t.db, agentsConfig: () => agentsConfig });
  const executor = new RunExecutor({
    db: t.db,
    agents,
    clock,
    config,
    repositories,
    dataDir,
    queue: new QueueService(t.db, clock, dataDir, config, repositories, new ChatSessionService(t.db, clock)),
    launchers: { copilot: launcher, 'claude-code': launcher, codex: codexLauncher, opencode: launcher, pi: launcher },
    prechecks,
    currentBranch,
    onNeedsYou,
    ...(opts.chatSessions === undefined ? {} : { chatSessions: opts.chatSessions }),
    ...(opts.authorize === undefined ? {} : { authorize: opts.authorize }),
    ...(opts.credentialEnv === undefined ? {} : { credentialEnv: opts.credentialEnv }),
  });
  return {
    db: t.db,
    agents,
    agentsConfig,
    clock,
    config,
    repositories,
    dataDir,
    executor,
    starts,
    codexStarts,
    events,
    onNeedsYou,
    currentBranch,
  };
}

function addWatch(db: Database, kind: WatchKind = 'mr', repository = 'pages'): number {
  const id = insertWatch(db, { kind, repository });
  db.prepare('UPDATE watches SET cursor_json = ?, next_check_at = ? WHERE id = ?').run(
    JSON.stringify(oldCursor),
    1,
    id,
  );
  return id;
}

function defaultWorkflowType(db: Database, watchId: number | null): WorkflowType {
  if (watchId === null) return 'free-adhoc';
  const row = db.prepare('SELECT kind FROM watches WHERE id = ?').get(watchId) as { kind: WatchKind };
  return `${row.kind}-watch` as WorkflowType;
}

function claim(
  db: Database,
  startedAt: number,
  watchId: number | null,
  extra: {
    adhocPrompt?: string;
    repository?: string;
    parentRunId?: number;
    sessionId?: string;
    workflowType?: WorkflowType;
  } = {},
): Run {
  return toRun(
    db
      .prepare(
        `INSERT INTO runs (watch_id, repository, status, trigger, priority, reason, adhoc_prompt, parent_run_id, session_id, model, queued_at, started_at, workflow_type)
         VALUES (?, ?, 'running', ?, ?, 'new comment', ?, ?, ?, 'm1', ?, ?, ?) RETURNING *`,
      )
      .get(
        watchId,
        extra.repository ?? 'pages',
        watchId === null ? 'adhoc' : 'schedule',
        watchId === null ? 0 : 1,
        extra.adhocPrompt ?? null,
        extra.parentRunId ?? null,
        extra.sessionId ?? null,
        startedAt,
        startedAt,
        extra.workflowType ?? defaultWorkflowType(db, watchId),
      ),
  );
}

const watchOf = (db: Database, id: number) => toWatch(db.prepare('SELECT * FROM watches WHERE id = ?').get(id));
const runOf = (db: Database, id: number) => toRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id));
const readResult = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as ResultFileV1;

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('copilotResultSchema', () => {
  test('requires a valid outcome', () => {
    expect(copilotResultSchema.safeParse({ outcome: 'maybe', summary: 's' }).success).toBe(false);
    expect(copilotResultSchema.safeParse({ summary: 's' }).success).toBe(false);
  });
});

describe('RunExecutor', () => {
  test('executor selects the Run provider', async () => {
    const s = setup();
    const created = claim(s.db, s.clock.now(), null, { adhocPrompt: 'do it' });
    s.db.prepare("UPDATE runs SET provider = 'codex' WHERE id = ?").run(created.id);

    await s.executor.execute(runOf(s.db, created.id));

    expect(s.starts).toHaveLength(0);
    expect(s.codexStarts).toHaveLength(1);
    expect(s.codexStarts[0]).toMatchObject({ model: 'm1' });
  });

  test('acted run writes result.json v1, transcript and advances cursor', async () => {
    const s = setup({ mode: 'acted' });
    const persistedFolder = path.join(s.config.configDir, 'persisted-pages');
    fs.mkdirSync(persistedFolder);
    cleanups.push(() => fs.rmSync(persistedFolder, { recursive: true, force: true }));
    s.db
      .prepare('UPDATE repositories SET folder = ?, validate_json = ? WHERE name = ?')
      .run(persistedFolder, JSON.stringify(['npm run persisted-check']), 'pages');
    const watchId = addWatch(s.db);
    const run = claim(s.db, s.clock.now(), watchId);
    s.clock.advance(4000);

    const final = await s.executor.execute(run);

    expect(final).toMatchObject({ resultStatus: 'success', outcome: 'acted', summary: 'fake acted', exitCode: 0 });
    const result = readResult(s.dataDir.resultPath(run.id));
    expect(result).toEqual({
      schemaVersion: 1,
      runId: run.id,
      watchId,
      repository: 'pages',
      trigger: 'schedule',
      startedAt: new Date(run.startedAt!).toISOString(),
      endedAt: new Date(run.startedAt! + 4000).toISOString(),
      status: 'success',
      outcome: 'acted',
      summary: 'fake acted',
      error: null,
      exitCode: 0,
      transcriptPath: s.dataDir.transcriptPath(run.id),
    });
    expect(fs.readFileSync(s.dataDir.transcriptPath(run.id), 'utf8')).toContain('fake transcript');
    expect(fs.readFileSync(s.dataDir.promptPath(run.id), 'utf8')).toContain(s.dataDir.copilotResultPath(run.id));
    expect(s.starts[0]).toMatchObject({
      cwd: persistedFolder,
      model: 'm1',
      transcriptPath: s.dataDir.transcriptPath(run.id),
      logPath: s.dataDir.cliLogPath(run.id),
    });
    expect(fs.readFileSync(s.dataDir.promptPath(run.id), 'utf8')).toContain('- `npm run persisted-check`');

    const row = runOf(s.db, run.id);
    expect(row).toMatchObject({
      status: 'finished',
      resultStatus: 'success',
      outcome: 'acted',
      cursorCandidate: candidate,
      promptPath: s.dataDir.promptPath(run.id),
      transcriptPath: s.dataDir.transcriptPath(run.id),
      resultPath: s.dataDir.resultPath(run.id),
    });
    expect(row.pid).toBeGreaterThan(0);
    const w = watchOf(s.db, watchId);
    expect(w).toMatchObject({ cursor: candidate, title: 'New title', mrSourceBranch: 'feat/x', state: 'active' });
    expect(s.executor.activeCount()).toBe(0);
  });

  test('needs-you outcome moves watch to needs_you and calls onNeedsYou once', async () => {
    const s = setup({ mode: 'needs-you' });
    const watchId = addWatch(s.db);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final).toMatchObject({ resultStatus: 'success', outcome: 'needs-you' });
    expect(watchOf(s.db, watchId)).toMatchObject({
      state: 'needs_you',
      needsYouReason: 'fake needs-you',
      cursor: oldCursor,
    });
    expect(s.onNeedsYou).toHaveBeenCalledTimes(1);
    expect(s.events[0]).toMatchObject({ watchId, runId: final.runId });
  });

  test('onNeedsYou errors are ignored', async () => {
    const s = setup({ mode: 'needs-you' });
    s.onNeedsYou.mockRejectedValueOnce(new Error('teams down'));
    const watchId = addWatch(s.db);
    await expect(s.executor.execute(claim(s.db, s.clock.now(), watchId))).resolves.toMatchObject({
      outcome: 'needs-you',
    });
  });

  test.each([
    ['exit-1', 'EXIT_NONZERO', 'Copilot exited with code 1', 1],
    ['no-result', 'RESULT_MISSING', 'Copilot did not write copilot-result.json', 0],
    ['invalid-json', 'RESULT_INVALID', 'Invalid copilot-result.json: ', 0],
  ])('%s is %s error', async (mode, code, message, exitCode) => {
    const s = setup({ mode });
    const watchId = addWatch(s.db);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final).toMatchObject({ resultStatus: 'error', outcome: null, exitCode, interrupted: null });
    expect(final.error?.code).toBe(code);
    expect(final.error?.message.startsWith(message)).toBe(true);
    const result = readResult(final.resultPath);
    expect(result).toMatchObject({ status: 'error', outcome: null, error: final.error, exitCode });
    expect(result.transcriptPath).toBe(s.dataDir.transcriptPath(final.runId));
    expect(watchOf(s.db, watchId)).toMatchObject({
      state: 'needs_you',
      needsYouReason: final.error?.message,
      cursor: oldCursor,
    });
    expect(s.onNeedsYou).toHaveBeenCalledTimes(1);
  });

  test('accepts long summary by truncating and ignores extra keys', async () => {
    const s = setup({ mode: 'long-summary' });
    const watchId = addWatch(s.db);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final).toMatchObject({ resultStatus: 'success', outcome: 'acted', summary: 'x'.repeat(500) });
    expect(readResult(final.resultPath)).not.toHaveProperty('extra');
    expect(watchOf(s.db, watchId).cursor).toEqual(candidate);
  });

  test('accepts a result without summary as empty summary', async () => {
    const s = setup({ mode: 'no-summary' });
    const watchId = addWatch(s.db);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final).toMatchObject({ resultStatus: 'success', outcome: 'acted', summary: '' });
    expect(watchOf(s.db, watchId).cursor).toEqual(candidate);
  });

  test('internal error after the run finalizes as INTERNAL_ERROR and moves watch to needs_you', async () => {
    const s = setup({ mode: 'acted' });
    s.currentBranch.mockRejectedValueOnce(new Error('git exploded'));
    const watchId = addWatch(s.db);
    const run = claim(s.db, s.clock.now(), watchId);
    const final = await s.executor.execute(run);
    expect(final).toMatchObject({
      resultStatus: 'error',
      error: { code: 'INTERNAL_ERROR', message: 'Internal error: git exploded' },
    });
    expect(runOf(s.db, run.id)).toMatchObject({ status: 'finished', error: final.error });
    expect(readResult(final.resultPath).error).toEqual(final.error);
    expect(watchOf(s.db, watchId).state).toBe('needs_you');
    expect(s.onNeedsYou).toHaveBeenCalledTimes(1);
    expect(s.executor.activeCount()).toBe(0);
  });

  describe('finalize failure never leaves the run running', () => {
    const silenceErrors = () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      cleanups.push(() => spy.mockRestore());
      return spy;
    };

    test('result.json write failure finalizes in the DB as INTERNAL_ERROR and moves watch to needs_you', async () => {
      const logged = silenceErrors();
      const s = setup({ mode: 'acted' });
      const watchId = addWatch(s.db);
      const run = claim(s.db, s.clock.now(), watchId);
      fs.mkdirSync(path.join(s.dataDir.resultPath(run.id), 'blocker'), { recursive: true });

      const final = await s.executor.execute(run);

      expect(final.error?.code).toBe('INTERNAL_ERROR');
      expect(final.error?.message).toMatch(/^Internal error: /);
      expect(runOf(s.db, run.id)).toMatchObject({ status: 'finished', resultStatus: 'error', error: final.error });
      expect(watchOf(s.db, watchId)).toMatchObject({ state: 'needs_you', needsYouRunId: run.id, cursor: oldCursor });
      expect(s.onNeedsYou).toHaveBeenCalledTimes(1);
      expect(s.executor.activeCount()).toBe(0);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining(`Run #${run.id}: finalizing failed`));
    });

    test('applyOutcome failure falls back to an INTERNAL_ERROR outcome', async () => {
      silenceErrors();
      const s = setup({ mode: 'acted' });
      s.db.exec(
        "CREATE TRIGGER no_success BEFORE UPDATE OF status ON runs WHEN NEW.result_status = 'success' BEGIN SELECT RAISE(ABORT, 'db is busy'); END",
      );
      const watchId = addWatch(s.db);
      const run = claim(s.db, s.clock.now(), watchId);

      const final = await s.executor.execute(run);

      expect(final.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal error: db is busy' });
      expect(runOf(s.db, run.id)).toMatchObject({ status: 'finished', resultStatus: 'error', error: final.error });
      expect(watchOf(s.db, watchId).state).toBe('needs_you');
      expect(s.onNeedsYou).toHaveBeenCalledTimes(1);
      expect(s.executor.activeCount()).toBe(0);
    });

    test('when applyOutcome keeps failing, a guarded UPDATE still finishes the run', async () => {
      const logged = silenceErrors();
      const s = setup({ mode: 'acted' });
      const watchId = addWatch(s.db);
      s.db.exec(
        "CREATE TRIGGER no_watch_update BEFORE UPDATE ON watches BEGIN SELECT RAISE(ABORT, 'watch locked'); END",
      );
      const run = claim(s.db, s.clock.now(), watchId);

      const final = await s.executor.execute(run);

      expect(final.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal error: watch locked' });
      expect(runOf(s.db, run.id)).toMatchObject({ status: 'finished', resultStatus: 'error', error: final.error });
      expect(watchOf(s.db, watchId).state).toBe('active');
      expect(s.onNeedsYou).not.toHaveBeenCalled();
      expect(s.executor.activeCount()).toBe(0);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('applying the failure outcome failed: watch locked'));
    });
  });

  test('db failure storing pid kills the started process and is INTERNAL_ERROR, not SPAWN_FAILED', async () => {
    const kills: string[] = [];
    const proc: RunningProcess = {
      pid: 4321,
      sessionId: Promise.resolve(null),
      exited: new Promise(() => {}),
      kill: (sig) => kills.push(sig),
    };
    const s = setup({ launcher: { start: () => proc } });
    s.db.exec("CREATE TRIGGER no_pid BEFORE UPDATE OF pid ON runs BEGIN SELECT RAISE(ABORT, 'pid write failed'); END");
    const watchId = addWatch(s.db);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal error: pid write failed' });
    expect(kills).toEqual(['SIGKILL']);
    expect(runOf(s.db, final.runId).status).toBe('finished');
  });

  test('timeout kills process and records interrupted timeout', async () => {
    const s = setup({ mode: 'hang' });
    const watchId = addWatch(s.db);
    const run = claim(s.db, s.clock.now(), watchId);
    const pending = s.executor.execute(run);
    await waitFor(() => runOf(s.db, run.id).pid !== null);
    expect(s.executor.activeCount()).toBe(1);

    s.clock.advance(1500);
    s.executor.watchdog();
    expect(runOf(s.db, run.id).status).toBe('running');
    s.clock.advance(1);
    s.executor.watchdog();

    const final = await pending;
    expect(final).toMatchObject({
      resultStatus: 'error',
      interrupted: 'timeout',
      error: { code: 'INTERRUPTED', message: 'Run timed out after 0 min' },
    });
    expect(runOf(s.db, run.id)).toMatchObject({ status: 'finished', interrupted: 'timeout' });
    expect(watchOf(s.db, watchId).state).toBe('needs_you');
    expect(s.executor.activeCount()).toBe(0);
  });

  test('copy isolation runs in a copy of the Repository folder and deletes it afterwards', async () => {
    const s = setup({ mode: 'nothing' });
    const folder = s.config.repositories.pages.folder;
    fs.writeFileSync(path.join(folder, 'untracked.txt'), 'x');
    const run = claim(s.db, s.clock.now(), null, { adhocPrompt: 'do it' });
    s.db.prepare("UPDATE runs SET isolation = 'copy' WHERE id = ?").run(run.id);

    const final = await s.executor.execute(run);

    expect(final.resultStatus).toBe('success');
    const cwd = s.starts[0]!.cwd;
    expect(cwd).toBe(s.dataDir.workspacePath(run.id, folder));
    expect(cwd).not.toBe(folder);
    expect(fs.existsSync(cwd)).toBe(false);
    expect(fs.existsSync(path.join(folder, 'untracked.txt'))).toBe(true);
    expect(s.currentBranch).toHaveBeenCalledWith(cwd);
  });

  test('Runs in different Repositories execute at the same time and one cancel leaves the other running', async () => {
    const s = setup({ mode: 'hang' });
    const a = claim(s.db, s.clock.now(), null, { adhocPrompt: 'a', repository: 'pages' });
    const b = claim(s.db, s.clock.now(), null, { adhocPrompt: 'b', repository: 'api' });
    const pendingA = s.executor.execute(a);
    const pendingB = s.executor.execute(b);
    await waitFor(() => runOf(s.db, a.id).pid !== null && runOf(s.db, b.id).pid !== null);
    expect(s.executor.activeCount()).toBe(2);

    s.db.prepare('UPDATE runs SET cancel_requested_at = ? WHERE id = ?').run(s.clock.now(), a.id);
    s.executor.watchdog();
    expect(await pendingA).toMatchObject({ interrupted: 'cancelled' });
    expect(runOf(s.db, b.id).status).toBe('running');
    expect(s.executor.activeCount()).toBe(1);

    s.executor.killActive();
    await pendingB;
    expect(s.executor.activeCount()).toBe(0);
  });

  test('killActive SIGKILLs the running copilot process group', async () => {
    const s = setup({ mode: 'hang' });
    const watchId = addWatch(s.db);
    const run = claim(s.db, s.clock.now(), watchId);
    const pending = s.executor.execute(run);
    await waitFor(() => runOf(s.db, run.id).pid !== null);
    const { pid } = runOf(s.db, run.id);

    s.executor.killActive();

    const final = await pending;
    expect(final.exitCode).toBeNull();
    expect(() => process.kill(-pid!, 0)).toThrow();
    s.executor.killActive();
  });

  test('cancel request kills process and records interrupted cancelled', async () => {
    const s = setup({ mode: 'hang' });
    const watchId = addWatch(s.db);
    const run = claim(s.db, s.clock.now(), watchId);
    const pending = s.executor.execute(run);
    await waitFor(() => runOf(s.db, run.id).pid !== null);

    s.executor.watchdog();
    s.db.prepare('UPDATE runs SET cancel_requested_at = ? WHERE id = ?').run(s.clock.now(), run.id);
    s.clock.advance(5000);
    s.executor.watchdog();

    const final = await pending;
    expect(final).toMatchObject({ interrupted: 'cancelled', error: { code: 'INTERRUPTED', message: 'Run cancelled' } });
    expect(readResult(final.resultPath).error).toEqual({ code: 'INTERRUPTED', message: 'Run cancelled' });
  });

  test('a Run whose owner lost access fails before starting and is not spawned', async () => {
    const s = setup({ authorize: () => 'The Run owner no longer has write access to this Repository' });
    const watchId = addWatch(s.db);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));

    expect(final.error).toMatchObject({ code: 'FORBIDDEN' });
    expect(s.starts).toHaveLength(0);
  });

  test('revoking the owner mid-Run stops the process', async () => {
    let allowed = true;
    const s = setup({ mode: 'hang', authorize: () => (allowed ? null : 'access revoked') });
    const watchId = addWatch(s.db);
    const run = claim(s.db, s.clock.now(), watchId);
    const pending = s.executor.execute(run);
    await waitFor(() => runOf(s.db, run.id).pid !== null);

    allowed = false;
    s.executor.watchdog();
    s.clock.advance(5000);
    s.executor.watchdog();

    expect(await pending).toMatchObject({
      interrupted: 'cancelled',
      error: { code: 'FORBIDDEN', message: 'access revoked' },
    });
  });

  test("the owner's credentials reach the provider environment", async () => {
    const s = setup({ credentialEnv: () => ({ GH_TOKEN: 'owner-token' }) });
    const watchId = addWatch(s.db);
    await s.executor.execute(claim(s.db, s.clock.now(), watchId));

    expect(s.starts[0]!.env.GH_TOKEN).toBe('owner-token');
  });

  test('cancel requested before copilot starts never spawns it and finishes as cancelled', async () => {
    let runId = 0;
    const s = setup({
      snapshot: async () => {
        s.db.prepare('UPDATE runs SET cancel_requested_at = ? WHERE id = ?').run(s.clock.now(), runId);
        return { events: [], cursorCandidate: candidate, title: 'New title', sourceBranch: 'feat/x' };
      },
    });
    const watchId = addWatch(s.db);
    const run = claim(s.db, s.clock.now(), watchId);
    runId = run.id;

    const final = await s.executor.execute(run);

    expect(s.starts).toHaveLength(0);
    expect(final).toMatchObject({ interrupted: 'cancelled', error: { code: 'INTERRUPTED', message: 'Run cancelled' } });
    expect(runOf(s.db, run.id)).toMatchObject({ status: 'finished', interrupted: 'cancelled', pid: null });
    expect(watchOf(s.db, watchId).cursor).toEqual(oldCursor);
  });

  test('watchdog sends SIGTERM once, prefers cancel, and SIGKILL 10 s later', async () => {
    const kills: string[] = [];
    let exit!: (e: CopilotExit) => void;
    const proc: RunningProcess = {
      pid: 99999,
      sessionId: Promise.resolve(null),
      exited: new Promise((r) => (exit = r)),
      kill: (sig) => kills.push(sig),
    };
    const s = setup({ launcher: { start: () => proc } });
    const watchId = addWatch(s.db);
    const run = claim(s.db, s.clock.now(), watchId);
    const pending = s.executor.execute(run);
    await waitFor(() => runOf(s.db, run.id).pid !== null);

    s.clock.advance(1501);
    s.db.prepare('UPDATE runs SET cancel_requested_at = ? WHERE id = ?').run(s.clock.now(), run.id);
    s.executor.watchdog();
    s.executor.watchdog();
    expect(kills).toEqual(['SIGTERM']);
    s.clock.advance(9999);
    s.executor.watchdog();
    expect(kills).toEqual(['SIGTERM']);
    s.clock.advance(1);
    s.executor.watchdog();
    s.executor.watchdog();
    expect(kills).toEqual(['SIGTERM', 'SIGKILL']);

    exit({ code: null, signal: 'SIGKILL' });
    expect(await pending).toMatchObject({ interrupted: 'cancelled', exitCode: null, error: { code: 'INTERRUPTED' } });
  });

  test('missing repository folder fails preflight without transcript', async () => {
    const s = setup();
    const watchId = addWatch(s.db);
    fs.rmSync(s.config.repositories.pages!.folder, { recursive: true });
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final.error).toEqual({
      code: 'REPOSITORY_UNAVAILABLE',
      message: `Repository folder not found: ${s.config.repositories.pages!.folder}`,
    });

    expect(final).toMatchObject({ transcriptPath: null, promptPath: null, branch: null, exitCode: null });
    expect(readResult(final.resultPath).transcriptPath).toBeNull();
    expect(s.starts).toHaveLength(0);
    expect(watchOf(s.db, watchId).state).toBe('needs_you');
  });

  test('missing Repository connection fails preflight without starting Copilot', async () => {
    const s = setup();
    const watchId = addWatch(s.db);
    s.db.prepare('UPDATE repositories SET gitlab = ? WHERE name = ?').run('missing-connection', 'pages');

    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));

    expect(final.error).toMatchObject({
      code: 'REPOSITORY_UNAVAILABLE',
      message: expect.stringContaining('Unknown GitLab connection "missing-connection"'),
    });
    expect(s.starts).toHaveLength(0);
  });

  test('unknown repository fails preflight', async () => {
    const s = setup();
    const watchId = addWatch(s.db, 'mr', 'ghost');
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId, { repository: 'ghost' }));
    expect(final.error).toEqual({ code: 'REPOSITORY_UNAVAILABLE', message: 'Unknown Repository "ghost"' });
  });

  test('jira disabled fails preflight with JIRA_DISABLED', async () => {
    const s = setup();
    const watchId = addWatch(s.db, 'jira');
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final.error).toEqual({ code: 'JIRA_DISABLED', message: 'Jira checking is off (jira.enabled is false)' });
    expect(s.starts).toHaveLength(0);
  });

  test('jira run passes hasJiraToken to the prompt', async () => {
    const s = setup({ config: { jira: { enabled: true } }, jiraHasToken: false });
    const watchId = addWatch(s.db, 'jira');
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final.resultStatus).toBe('success');
    expect(fs.readFileSync(s.dataDir.promptPath(final.runId), 'utf8')).toContain('No Jira REST token is configured');
  });

  test.each([
    ['http', new HttpError('GitLab returned 500', 500, false)],
    ['syntax', new SyntaxError('Unexpected token')],
  ])('snapshot failure is PRECHECK_FAILED (%s)', async (_name, error) => {
    const s = setup({ snapshot: () => Promise.reject(error) });
    const watchId = addWatch(s.db);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final.error).toEqual({ code: 'PRECHECK_FAILED', message: error.message });
    expect(final.transcriptPath).toBeNull();
    expect(s.starts).toHaveLength(0);
  });

  test("snapshot reporting merged closes watch and finishes success nothing 'Closed: merged' without Copilot", async () => {
    const s = setup({
      snapshot: async () => ({ events: [], cursorCandidate: candidate, title: 't', close: 'merged' }),
    });
    const watchId = addWatch(s.db);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final).toMatchObject({
      resultStatus: 'success',
      outcome: 'nothing',
      summary: 'Closed: merged',
      transcriptPath: null,
    });
    expect(watchOf(s.db, watchId)).toMatchObject({ state: 'closed', closedReason: 'merged' });
    expect(s.starts).toHaveLength(0);
    expect(s.onNeedsYou).not.toHaveBeenCalled();
    expect(readResult(final.resultPath)).toMatchObject({
      status: 'success',
      outcome: 'nothing',
      summary: 'Closed: merged',
    });
  });

  const cases: [string, WorkflowType, () => (s: ReturnType<typeof setup>) => Run][] = [
    ['mr Automation', 'mr-watch', () => (s) => claim(s.db, s.clock.now(), addWatch(s.db, 'mr'))],
    ['jira Automation', 'jira-watch', () => (s) => claim(s.db, s.clock.now(), addWatch(s.db, 'jira'))],
    ['free Automation', 'free-watch', () => (s) => claim(s.db, s.clock.now(), addWatch(s.db, 'free'))],
    ['ticket ad-hoc', 'ticket-adhoc', () => (s) => claim(s.db, s.clock.now(), null, { workflowType: 'ticket-adhoc' })],
    ['free ad-hoc', 'free-adhoc', () => (s) => claim(s.db, s.clock.now(), null, { workflowType: 'free-adhoc' })],
  ];

  test.each(cases)('%s Run resolves its assigned Agent and template', async (_name, type, make) => {
    const s = setup({ config: { jira: { enabled: true } } });
    const agent = createAgent(s.agents, { name: 'A', instructions: `AGENT-FOR-${type}` });
    s.agents.assign('pages', type, agent.name);
    s.agents.setTemplate(type, `TEMPLATE-FOR-${type}`);
    const final = await s.executor.execute(make()(s));
    const prompt = fs.readFileSync(s.dataDir.promptPath(final.runId), 'utf8');
    expect(prompt).toContain(`AGENT-FOR-${type}`);
    expect(prompt).toContain(`TEMPLATE-FOR-${type}`);
    expect(prompt.indexOf(`AGENT-FOR-${type}`)).toBeLessThan(prompt.indexOf(`TEMPLATE-FOR-${type}`));
    expect(s.starts).toHaveLength(1);
  });

  test.each([
    [
      'Watch',
      (s: ReturnType<typeof setup>, name: string) => {
        const watchId = addWatch(s.db);
        s.db.prepare('UPDATE watches SET agent = ? WHERE id = ?').run(name, watchId);
        return claim(s.db, s.clock.now(), watchId);
      },
    ],
    [
      'ad-hoc',
      (s: ReturnType<typeof setup>, name: string) => {
        const run = claim(s.db, s.clock.now(), null, { workflowType: 'free-adhoc' });
        s.db.prepare('UPDATE runs SET agent = ? WHERE id = ?').run(name, run.id);
        return { ...run, agent: name };
      },
    ],
  ])('a %s Run uses its chosen Agent instead of the type default', async (_name, make) => {
    const s = setup();
    const chosen = createAgent(s.agents, { name: 'C', instructions: 'CHOSEN-AGENT' });
    const final = await s.executor.execute(make(s, chosen.name));
    const prompt = fs.readFileSync(s.dataDir.promptPath(final.runId), 'utf8');
    expect(prompt).toContain('CHOSEN-AGENT');
    expect(prompt).not.toContain('Default test Agent instructions.');
  });

  test('an empty template does not block the Run', async () => {
    const s = setup();
    s.agents.setTemplate('mr-watch', null);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), addWatch(s.db)));
    expect(final.error).toBeNull();
    expect(s.starts).toHaveLength(1);
  });

  test('a follow-up uses the Agent of the inherited workflow type', async () => {
    const s = setup();
    const agent = createAgent(s.agents, { name: 'T', instructions: 'TICKET-AGENT' });
    s.agents.assign('pages', 'ticket-adhoc', agent.name);
    const parent = claim(s.db, s.clock.now(), null, { workflowType: 'ticket-adhoc' });
    s.db.prepare("UPDATE runs SET status = 'finished' WHERE id = ?").run(parent.id);
    const run = claim(s.db, s.clock.now(), null, {
      adhocPrompt: 'More',
      parentRunId: parent.id,
      sessionId: 'parent-session',
      workflowType: 'ticket-adhoc',
    });
    const final = await s.executor.execute(run);
    expect(fs.readFileSync(s.dataDir.promptPath(final.runId), 'utf8')).toContain('TICKET-AGENT');
  });

  test.each([
    [
      'blank',
      (s: ReturnType<typeof setup>) =>
        s.agents.assign('pages', 'mr-watch', createAgent(s.agents, { name: 'B', instructions: '  \n' }).name),
    ],
    [
      'blocked',
      (s: ReturnType<typeof setup>) =>
        s.db
          .prepare(
            "INSERT INTO agent_assignments (repository, workflow_type, agent) VALUES ('pages', 'mr-watch', NULL)",
          )
          .run(),
    ],
    [
      'absent',
      (s: ReturnType<typeof setup>) =>
        s.db.prepare("DELETE FROM agent_assignments WHERE workflow_type = 'mr-watch'").run(),
    ],
  ])('%s Agent is PROMPT_FAILED without launching Copilot', async (_name, arrange) => {
    const s = setup();
    arrange(s);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), addWatch(s.db)));
    expect(final.error?.code).toBe('PROMPT_FAILED');
    expect(final.error?.message).toContain('"pages"');
    expect(final.error?.message).toContain('"mr-watch"');
    expect(final).toMatchObject({ promptPath: null, transcriptPath: null });
    expect(s.starts).toHaveLength(0);
  });

  describe('an Agent named by the Automation or Run that no source holds (AC12)', () => {
    test.each([
      [
        'Watch',
        (s: ReturnType<typeof setup>) => {
          const watchId = addWatch(s.db);
          s.db.prepare("UPDATE watches SET agent = 'ghost' WHERE id = ?").run(watchId);
          return claim(s.db, s.clock.now(), watchId);
        },
      ],
      [
        'ad-hoc',
        (s: ReturnType<typeof setup>) => {
          const run = claim(s.db, s.clock.now(), null, { workflowType: 'free-adhoc' });
          s.db.prepare("UPDATE runs SET agent = 'ghost' WHERE id = ?").run(run.id);
          return { ...run, agent: 'ghost' };
        },
      ],
    ])(
      '%s Run fails with AGENT_NOT_FOUND before any provider starts and does not use assignments',
      async (_n, make) => {
        const s = setup();
        const final = await s.executor.execute(make(s));
        expect(final.error?.code).toBe('AGENT_NOT_FOUND');
        expect(final.error?.message).toContain('"ghost"');
        expect(s.starts).toHaveLength(0);
      },
    );

    test('a renamed Agent is found through its alias', async () => {
      const s = setup();
      createAgent(s.agents, { name: 'before', instructions: 'ALIASED-AGENT' });
      s.agents.update('before', { name: 'after', instructions: 'ALIASED-AGENT' });
      const watchId = addWatch(s.db);
      s.db.prepare("UPDATE watches SET agent = 'before' WHERE id = ?").run(watchId);
      const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
      expect(fs.readFileSync(s.dataDir.promptPath(final.runId), 'utf8')).toContain('ALIASED-AGENT');
    });
  });

  describe('file agents and the Run record (AC10, AC11, AC16)', () => {
    const putFile = (s: ReturnType<typeof setup>, file: string, text: string) => {
      fs.mkdirSync(s.agentsConfig.dir, { recursive: true });
      fs.writeFileSync(path.join(s.agentsConfig.dir, file), text);
    };
    const recorded = (s: ReturnType<typeof setup>, runId: number) =>
      s.db.prepare('SELECT resolved_agent, agent_source, agent_hash FROM runs WHERE id = ?').get(runId);

    test('a Run records the resolved file agent name, source and content hash', async () => {
      const s = setup({ agents: { source: 'both' } });
      putFile(s, 'filey.md', '---\nname: filey\n---\nFILE-AGENT-BODY\n');
      const watchId = addWatch(s.db);
      s.db.prepare("UPDATE watches SET agent = 'FILEY' WHERE id = ?").run(watchId);
      const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
      expect(fs.readFileSync(s.dataDir.promptPath(final.runId), 'utf8')).toContain('FILE-AGENT-BODY');
      const agent = s.agents.find('filey')!;
      expect(recorded(s, final.runId)).toEqual({
        resolved_agent: 'filey',
        agent_source: 'file',
        agent_hash: agent.hash,
      });
      expect(s.db.prepare('SELECT agent FROM runs WHERE id = ?').pluck().get(final.runId)).toBeNull();
    });

    test('a Run records a DB agent with source db', async () => {
      const s = setup();
      const agent = createAgent(s.agents, { name: 'Dbby', instructions: 'DB-AGENT' });
      const watchId = addWatch(s.db);
      s.db.prepare("UPDATE watches SET agent = 'dbby' WHERE id = ?").run(watchId);
      const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
      expect(recorded(s, final.runId)).toEqual({ resolved_agent: 'Dbby', agent_source: 'db', agent_hash: agent.hash });
    });

    test('the Run read model exposes the resolved agent fields', async () => {
      const s = setup({ agents: { source: 'files' } });
      putFile(s, 'filey.md', '---\nname: filey\n---\nBODY\n');
      const watchId = addWatch(s.db);
      s.db.prepare("UPDATE watches SET agent = 'filey' WHERE id = ?").run(watchId);
      const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
      const run = toRun(s.db.prepare('SELECT * FROM runs WHERE id = ?').get(final.runId));
      expect(run).toMatchObject({
        resolvedAgent: 'filey',
        agentSource: 'file',
        agentHash: s.agents.find('filey')!.hash,
      });
    });

    test('a file agent name is AGENT_NOT_FOUND once the source no longer includes files', async () => {
      const s = setup({ agents: { source: 'both' } });
      putFile(s, 'filey.md', '---\nname: filey\n---\nBODY\n');
      s.agentsConfig.source = 'db';
      const watchId = addWatch(s.db);
      s.db.prepare("UPDATE watches SET agent = 'filey' WHERE id = ?").run(watchId);
      const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
      expect(final.error?.code).toBe('AGENT_NOT_FOUND');
      expect(s.starts).toHaveLength(0);
      expect(recorded(s, final.runId)).toEqual({ resolved_agent: null, agent_source: null, agent_hash: null });
    });

    test('an empty-body file agent blocks the Run like an empty DB agent', async () => {
      const s = setup({ agents: { source: 'files' } });
      putFile(s, 'empty.md', '---\nname: empty\n---\n');
      const watchId = addWatch(s.db);
      s.db.prepare("UPDATE watches SET agent = 'empty' WHERE id = ?").run(watchId);
      const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
      expect(final.error?.code).toBe('PROMPT_FAILED');
      expect(s.starts).toHaveLength(0);
    });

    test('a renamed file agent is found through its alias when a follow-up runs (AC13)', async () => {
      const s = setup({ agents: { source: 'files' } });
      putFile(s, 'before.md', '---\nname: before\n---\nFILE-ALIASED\n');
      const watchId = addWatch(s.db);
      s.db.prepare("UPDATE watches SET agent = 'before' WHERE id = ?").run(watchId);
      const saved = s.agents.update('before', { name: 'after', instructions: 'FILE-ALIASED' });
      expect(saved.ok).toBe(true);
      // The rename moved the Automation's reference; a stale reference (a queued follow-up) still resolves.
      s.db.prepare("UPDATE watches SET agent = 'before' WHERE id = ?").run(watchId);
      const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
      expect(fs.readFileSync(s.dataDir.promptPath(final.runId), 'utf8')).toContain('FILE-ALIASED');
      expect(recorded(s, final.runId)).toMatchObject({ resolved_agent: 'after', agent_source: 'file' });
    });
  });

  test('spawn failure becomes SPAWN_FAILED error result', async () => {
    const s = setup({ config: { providers: { copilot: { bin: '/nonexistent/copilot' } } } });
    const watchId = addWatch(s.db);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final).toMatchObject({ resultStatus: 'error', exitCode: null, transcriptPath: null });
    expect(final.error?.code).toBe('SPAWN_FAILED');
    expect(final.error?.message).toContain('ENOENT');
    expect(final.promptPath).toBe(s.dataDir.promptPath(final.runId));
    expect(watchOf(s.db, watchId).state).toBe('needs_you');
    expect(s.onNeedsYou).toHaveBeenCalledTimes(1);
  });

  test('synchronous launcher throw becomes SPAWN_FAILED', async () => {
    const s = setup({
      launcher: {
        start: () => {
          throw new Error('bad arg');
        },
      },
    });
    const watchId = addWatch(s.db);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final.error).toEqual({ code: 'SPAWN_FAILED', message: 'bad arg' });
  });

  test('adhoc run uses adhoc prompt and leaves watches untouched', async () => {
    const s = setup({ mode: 'needs-you' });
    const watchId = addWatch(s.db);
    const before = watchOf(s.db, watchId);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), null, { adhocPrompt: 'Bump the version' }));
    expect(final).toMatchObject({ resultStatus: 'success', outcome: 'needs-you' });
    const prompt = fs.readFileSync(s.dataDir.promptPath(final.runId), 'utf8');
    expect(prompt).toContain('Bump the version');
    expect(prompt).not.toContain('## Automation');
    expect(watchOf(s.db, watchId)).toEqual(before);
    expect(s.onNeedsYou).not.toHaveBeenCalled();
    expect(readResult(final.resultPath)).toMatchObject({ watchId: null, trigger: 'adhoc' });
    expect(runOf(s.db, final.runId).cursorCandidate).toBeNull();
  });

  describe('Copilot sessions', () => {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const finishedParent = (db: Database, sessionId: string | null): number =>
      (
        db
          .prepare(
            `INSERT INTO runs (repository, status, trigger, priority, reason, adhoc_prompt, model, queued_at, ended_at, session_id)
             VALUES ('pages', 'finished', 'adhoc', 0, 'r', 'first', 'm', 1, 2, ?) RETURNING id`,
          )
          .get(sessionId) as { id: number }
      ).id;

    test('ad-hoc Run gets a generated session id, saved before Copilot exits', async () => {
      const s = setup({ mode: 'hang' });
      const run = claim(s.db, s.clock.now(), null, { adhocPrompt: 'Do it' });
      const done = s.executor.execute(run);
      await waitFor(() => s.starts.length === 1);
      const sessionId = s.starts[0].sessionId;
      expect(sessionId).toMatch(UUID);
      expect(runOf(s.db, run.id).sessionId).toBe(sessionId);
      s.executor.killActive();
      await done;
    });

    test('follow-up Run resumes the session id it carries', async () => {
      const s = setup();
      const parentRunId = finishedParent(s.db, 'parent-session');
      const run = claim(s.db, s.clock.now(), null, { adhocPrompt: 'More', parentRunId, sessionId: 'parent-session' });
      const final = await s.executor.execute(run);
      expect(s.starts[0].sessionId).toBe('parent-session');
      expect(runOf(s.db, run.id).sessionId).toBe('parent-session');
      expect(fs.readFileSync(s.dataDir.promptPath(final.runId), 'utf8')).toContain('## Follow-up message');
    });

    test('follow-up Run with a parent but no session fails with SESSION_RESUME_FAILED', async () => {
      const s = setup();
      const parentRunId = finishedParent(s.db, null);
      const run = claim(s.db, s.clock.now(), null, { adhocPrompt: 'More', parentRunId });
      const final = await s.executor.execute(run);
      expect(final.error?.code).toBe('SESSION_RESUME_FAILED');
      expect(s.starts).toHaveLength(0);
      expect(runOf(s.db, run.id).sessionId).toBeNull();
    });

    test('follow-up that fails before Copilot starts keeps its session and the thread offers a reply on it', async () => {
      const s = setup();
      const queue = new QueueService(
        s.db,
        s.clock,
        s.dataDir,
        s.config,
        s.repositories,
        new ChatSessionService(s.db, s.clock),
      );
      const parentRunId = finishedParent(s.db, 'parent-session');
      const queued = (queue.requestFollowUp(parentRunId, 'More') as { value: { run: Run } }).value.run;
      s.db.prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?").run(s.clock.now(), queued.id);
      fs.rmSync(s.config.repositories.pages!.folder, { recursive: true });

      const final = await s.executor.execute(runOf(s.db, queued.id));

      expect(final.error?.code).toBe('REPOSITORY_UNAVAILABLE');
      expect(s.starts).toHaveLength(0);
      expect(runOf(s.db, queued.id).sessionId).toBe('parent-session');
      s.db.prepare("UPDATE runs SET status = 'finished', ended_at = ? WHERE id = ?").run(s.clock.now(), queued.id);
      fs.mkdirSync(s.config.repositories.pages!.folder, { recursive: true });
      const read = createReadModels({
        db: s.db,
        config: s.config,
        dataDir: s.dataDir,
        clock: s.clock,
        repositories: s.repositories,
      });
      expect((await read.runDetail(parentRunId))!.thread).toMatchObject({
        replyToRunId: queued.id,
        replyBlockedReason: null,
      });
    });

    test('follow-up whose parent was deleted while queued still resumes the session with follow-up framing', async () => {
      const s = setup();
      const queue = new QueueService(
        s.db,
        s.clock,
        s.dataDir,
        s.config,
        s.repositories,
        new ChatSessionService(s.db, s.clock),
      );
      const parentRunId = finishedParent(s.db, 'parent-session');
      const queued = (queue.requestFollowUp(parentRunId, 'More') as { value: { run: Run } }).value.run;
      expect(queue.deleteAdhoc(parentRunId)).toEqual({ ok: true, value: undefined });
      s.db.prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?").run(s.clock.now(), queued.id);
      const run = runOf(s.db, queued.id);
      expect(run.parentRunId).toBeNull();

      const final = await s.executor.execute(run);

      expect(s.starts[0].sessionId).toBe('parent-session');
      expect(fs.readFileSync(s.dataDir.promptPath(final.runId), 'utf8')).toContain('## Follow-up message');
    });

    test('Automation Run passes no session id', async () => {
      const s = setup();
      const watchId = addWatch(s.db);
      const run = claim(s.db, s.clock.now(), watchId);
      await s.executor.execute(run);
      expect(s.starts[0].sessionId).toBeUndefined();
      expect(runOf(s.db, run.id).sessionId).toBeNull();
    });
  });

  test('includes the last 3 finished runs of the watch in the prompt', async () => {
    const s = setup();
    const watchId = addWatch(s.db);
    const insert = s.db.prepare(
      `INSERT INTO runs (watch_id, repository, status, trigger, priority, reason, model, queued_at, ended_at, outcome, summary)
       VALUES (?, 'pages', 'finished', 'schedule', 1, 'r', 'm', 1, ?, 'acted', ?)`,
    );
    for (const n of [1, 2, 3, 4]) insert.run(watchId, n * 1000, `old run ${n}`);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    const prompt = fs.readFileSync(s.dataDir.promptPath(final.runId), 'utf8');
    expect(prompt).toContain('old run 4');
    expect(prompt).toContain('old run 2');
    expect(prompt).not.toContain('old run 1');
  });

  test('stores branch from currentBranch', async () => {
    const s = setup();
    s.currentBranch.mockResolvedValueOnce('feature/branch-after');
    const watchId = addWatch(s.db);
    const final = await s.executor.execute(claim(s.db, s.clock.now(), watchId));
    expect(final.branch).toBe('feature/branch-after');
    expect(runOf(s.db, final.runId).branch).toBe('feature/branch-after');
    expect(s.currentBranch).toHaveBeenCalledWith(s.config.repositories.pages!.folder);
  });
});

describe('Interactive Chat guard', () => {
  test('a Run of an Interactive Chat fails with PROVIDER_CAPABILITY_UNSUPPORTED while the provider is unsupported', async () => {
    const s = setup();
    const session = s.db
      .prepare(
        `INSERT INTO chat_sessions (mode, repository, provider, model, created_at, last_activity_at)
         VALUES ('interactive', 'pages', 'copilot', 'm1', 1, 1) RETURNING id`,
      )
      .get() as { id: number };
    const run = claim(s.db, s.clock.now(), null, { adhocPrompt: 'hello' });
    s.db.prepare('UPDATE runs SET chat_session_id = ? WHERE id = ?').run(session.id, run.id);

    const final = await s.executor.execute(runOf(s.db, run.id));

    expect(final.error?.code).toBe('PROVIDER_CAPABILITY_UNSUPPORTED');
    expect(s.starts).toEqual([]);
    expect(runOf(s.db, run.id)).toMatchObject({ status: 'finished', resultStatus: 'error' });
  });
});

type Turn = {
  handle: TurnHandle;
  kills: string[];
  settle(exit: ProviderExit): void;
};

function fakeTurn(last: string | null = 'All done.'): Turn {
  const kills: string[] = [];
  let settle!: (exit: ProviderExit) => void;
  const exited = new Promise<ProviderExit>((resolve) => {
    settle = resolve;
  });
  return {
    kills,
    settle,
    handle: {
      pid: 0,
      sessionId: Promise.resolve(null),
      exited,
      kill: (signal) => {
        kills.push(signal);
        if (signal === 'SIGTERM')
          settle({ code: null, signal: null, error: { code: 'PROVIDER_ERROR', message: 'cancelled' } });
      },
      lastMessage: () => last,
    },
  };
}

function interactive(
  opts: {
    provider?: 'pi' | 'claude-code';
    turn?: (n: number) => Turn;
    config?: DeepPartial<Config>;
    // The start hangs (copying, spawning, handshaking) until its signal aborts, as a stuck provider would.
    hangStart?: boolean;
  } = {},
) {
  const calls: { run: Run; prompt: string; start: Parameters<InteractiveTurns['startTurn']>[3] }[] = [];
  const turns: Turn[] = [];
  const chatSessions: InteractiveTurns = {
    async startTurn(run, _session, prompt, start) {
      calls.push({ run, prompt, start });
      if (opts.hangStart === true) {
        const signal = start.signal!;
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          pid: 0,
          sessionId: Promise.resolve(null),
          exited: Promise.resolve({ code: null, signal: null, error: { code: 'INTERRUPTED', message: 'aborted' } }),
          kill() {},
          lastMessage: () => null,
        };
      }
      const turn = opts.turn?.(calls.length) ?? fakeTurn();
      turns.push(turn);
      if (opts.turn === undefined) turn.settle({ code: 0, signal: null });
      return turn.handle;
    },
  };
  const s = setup({ chatSessions, ...(opts.config === undefined ? {} : { config: opts.config }) });
  const provider = opts.provider ?? 'pi';
  const session = s.db
    .prepare(
      `INSERT INTO chat_sessions (mode, repository, provider, model, created_at, last_activity_at)
       VALUES ('interactive', 'pages', ?, 'm1', 1, 1) RETURNING id`,
    )
    .get(provider) as { id: number };
  const turnRun = (prompt: string) => {
    const run = claim(s.db, s.clock.now(), null, { adhocPrompt: prompt });
    s.db
      .prepare("UPDATE runs SET chat_session_id = ?, provider = ?, isolation = 'copy' WHERE id = ?")
      .run(session.id, provider, run.id);
    return runOf(s.db, run.id);
  };
  return { ...s, calls, turns, sessionId: session.id, turnRun };
}

describe('sub-agent wiring (AC39-AC43)', () => {
  test('a one-shot Run hands over every other selectable agent of both sources, with the Run agent policy', async () => {
    const s = setup({ agents: { source: 'both' } });
    fs.mkdirSync(s.agentsConfig.dir, { recursive: true });
    fs.writeFileSync(path.join(s.agentsConfig.dir, 'filey.md'), '---\nname: filey\n---\nFILE\n');
    createAgent(s.agents, { name: 'Dbby', instructions: 'DB', description: 'A DB agent' });
    createAgent(s.agents, { name: 'Owner', instructions: 'OWN', allowAllTools: false, allowedTools: ['Read'] });
    const run = claim(s.db, s.clock.now(), null, { adhocPrompt: 'go' });
    s.db.prepare("UPDATE runs SET agent = 'Owner' WHERE id = ?").run(run.id);
    await s.executor.execute(runOf(s.db, run.id));
    const launch = s.starts[0]!.subAgents!;
    expect(launch.agents.map((a) => a.name)).toContain('filey');
    expect(launch.agents.map((a) => a.name)).toContain('Dbby');
    expect(launch.agents.map((a) => a.name)).not.toContain('Owner');
    expect(launch.agents.find((a) => a.name === 'filey')!.description).toBe('Automator agent filey');
    expect(launch.agents.find((a) => a.name === 'Dbby')!.description).toBe('A DB agent');
    expect(launch.runAgent).toMatchObject({ name: 'Owner', allowAllTools: false, allowedTools: ['Read'] });
    expect(launch.dir).toBe(path.join(s.dataDir.root, 'runs', String(run.id), 'subagents'));
  });

  test('without other agents nothing is passed', async () => {
    const s = setup();
    s.db.prepare('DELETE FROM agent_assignments').run();
    const only = s.agents.list();
    for (const a of only.slice(1)) s.agents.delete(a.name);
    s.db.prepare("UPDATE agents SET instructions = 'x'").run();
    const run = claim(s.db, s.clock.now(), null, { adhocPrompt: 'go' });
    s.db.prepare('UPDATE runs SET agent = ? WHERE id = ?').run(only[0]!.name, run.id);
    await s.executor.execute(runOf(s.db, run.id));
    expect(s.starts[0]!.subAgents).toBeUndefined();
  });

  test('an Interactive Chat turn hands the sources over, not a directory (the session manager owns it)', async () => {
    const s = interactive();
    createAgent(s.agents, { name: 'Helper', instructions: 'HELP' });
    await s.executor.execute(s.turnRun('go'));
    const source = s.calls[0]!.start.subAgentSource!;
    expect(source.agents.map((a) => a.name)).toContain('Helper');
    expect(source.runAgent).not.toBeNull();
    expect(source.agents.map((a) => a.name)).not.toContain(source.runAgent!.name);
    expect((s.calls[0]!.start as Record<string, unknown>).subAgents).toBeUndefined();
  });
});

describe('Interactive turns', () => {
  test('an interactive turn finishes done with the last agent message as summary and without copilot-result.json', async () => {
    const s = interactive();
    const run = s.turnRun('Fix the footer');

    const final = await s.executor.execute(run);

    expect(final).toMatchObject({ resultStatus: 'success', outcome: 'done', summary: 'All done.', error: null });
    expect(runOf(s.db, run.id)).toMatchObject({ status: 'finished', outcome: 'done', summary: 'All done.' });
    expect(fs.existsSync(s.dataDir.copilotResultPath(run.id))).toBe(false);
    expect(s.starts).toEqual([]);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.prompt).toContain('Fix the footer');
    expect(s.calls[0]!.prompt).not.toContain('write exactly this JSON');
    expect(s.calls[0]!.start.tools).toEqual({ allowAll: true, allowed: [], blocked: [], denyTools: [] });
    expect(s.calls[0]!.start.model).toBe('m1');
  });

  test('summary is cut to 500 characters', async () => {
    const s = interactive({ turn: () => fakeTurn('x'.repeat(900)) });
    const run = s.turnRun('go');
    const pending = s.executor.execute(run);
    await waitFor(() => s.turns.length === 1);
    s.turns[0]!.settle({ code: 0, signal: null });
    expect((await pending).summary).toHaveLength(500);
  });

  test('result.json is still written for interactive turns', async () => {
    const s = interactive();
    const run = s.turnRun('go');

    await s.executor.execute(run);

    expect(readResult(s.dataDir.resultPath(run.id))).toMatchObject({
      status: 'success',
      outcome: 'done',
      runId: run.id,
    });
  });

  test('only the first turn carries the rules; later turns send just the message', async () => {
    const s = interactive();
    await s.executor.execute(s.turnRun('first'));
    await s.executor.execute(s.turnRun('second'));

    expect(s.calls[0]!.prompt).toContain('## Rules');
    expect(s.calls[1]!.prompt).toBe('second');
    expect(fs.readFileSync(s.dataDir.promptPath(s.calls[1]!.run.id), 'utf8')).toBe('second');
  });

  test('a failed first turn sends the full prompt again', async () => {
    const s = interactive({ turn: (n) => fakeTurn(n === 1 ? null : 'ok') });
    const first = s.executor.execute(s.turnRun('first'));
    await waitFor(() => s.turns.length === 1);
    s.turns[0]!.settle({ code: null, signal: null, error: { code: 'SPAWN_FAILED', message: 'no binary' } });
    expect((await first).error?.code).toBe('SPAWN_FAILED');

    const second = s.executor.execute(s.turnRun('second'));
    await waitFor(() => s.turns.length === 2);
    s.turns[1]!.settle({ code: 0, signal: null });
    await second;

    expect(s.calls[1]!.prompt).toContain('## Rules');
  });

  test('cancel during an interactive turn cancels the turn and records interrupted', async () => {
    const s = interactive({ turn: () => fakeTurn() });
    const run = s.turnRun('long');
    const pending = s.executor.execute(run);
    await waitFor(() => s.turns.length === 1);

    s.db.prepare('UPDATE runs SET cancel_requested_at = ? WHERE id = ?').run(s.clock.now(), run.id);
    s.executor.watchdog();
    const final = await pending;

    expect(s.turns[0]!.kills).toEqual(['SIGTERM']);
    expect(final).toMatchObject({ resultStatus: 'error', interrupted: 'cancelled', error: { code: 'INTERRUPTED' } });
  });

  test('cancel while the turn is still starting aborts the start', async () => {
    const s = interactive({ hangStart: true });
    const run = s.turnRun('long');
    const pending = s.executor.execute(run);
    await waitFor(() => s.calls.length === 1);
    expect(s.calls[0]!.start.signal!.aborted).toBe(false);

    s.db.prepare('UPDATE runs SET cancel_requested_at = ? WHERE id = ?').run(s.clock.now(), run.id);
    s.executor.watchdog();
    const final = await pending;

    expect(s.calls[0]!.start.signal!.aborted).toBe(true);
    expect(final).toMatchObject({ resultStatus: 'error', interrupted: 'cancelled', error: { code: 'INTERRUPTED' } });
  });

  test('timeout applies while the turn is still starting', async () => {
    const s = interactive({ hangStart: true });
    const run = s.turnRun('long');
    const pending = s.executor.execute(run);
    await waitFor(() => s.calls.length === 1);

    s.clock.advance(1600);
    s.executor.watchdog();
    const final = await pending;

    expect(s.calls[0]!.start.signal!.aborted).toBe(true);
    expect(final).toMatchObject({ interrupted: 'timeout', error: { code: 'INTERRUPTED' } });
  });

  test('a forced exit aborts a turn that is still starting', async () => {
    const s = interactive({ hangStart: true });
    const run = s.turnRun('long');
    const pending = s.executor.execute(run);
    await waitFor(() => s.calls.length === 1);

    s.executor.killActive();
    await pending;

    expect(s.calls[0]!.start.signal!.aborted).toBe(true);
  });

  test('timeout applies to interactive turns', async () => {
    const s = interactive({ turn: () => fakeTurn() });
    const run = s.turnRun('long');
    const pending = s.executor.execute(run);
    await waitFor(() => s.turns.length === 1);

    s.clock.advance(1600);
    s.executor.watchdog();
    const final = await pending;

    expect(final).toMatchObject({ interrupted: 'timeout', error: { code: 'INTERRUPTED' } });
  });

  describe('adopted agent turns', () => {
    // An `agent` Run is inserted as running by the session manager while the provider already works on it.
    const agentRun = (s: ReturnType<typeof interactive>) => {
      const run = s.turnRun('unused');
      s.db.prepare("UPDATE runs SET trigger = 'agent', reason = 'agent', adhoc_prompt = NULL WHERE id = ?").run(run.id);
      return runOf(s.db, run.id);
    };

    test('adopted agent turns are supervised and finalized done', async () => {
      const s = interactive();
      const run = agentRun(s);
      const turn = fakeTurn('Timer fired and I checked the build.');

      const pending = s.executor.adoptTurn(run, turn.handle);
      expect(s.executor.activeCount()).toBe(1);
      turn.settle({ code: 0, signal: null });
      const final = await pending;

      expect(final).toMatchObject({ resultStatus: 'success', outcome: 'done', error: null });
      expect(runOf(s.db, run.id)).toMatchObject({
        status: 'finished',
        trigger: 'agent',
        outcome: 'done',
        summary: 'Timer fired and I checked the build.',
      });
      expect(readResult(s.dataDir.resultPath(run.id))).toMatchObject({
        status: 'success',
        outcome: 'done',
        trigger: 'agent',
      });
      expect(s.executor.activeCount()).toBe(0);
      expect(s.calls).toHaveLength(0); // no prompt is sent: the provider started the turn itself
    });

    test('cancelling an agent turn cancels it', async () => {
      const s = interactive();
      const run = agentRun(s);
      const turn = fakeTurn();
      const pending = s.executor.adoptTurn(run, turn.handle);

      s.db.prepare('UPDATE runs SET cancel_requested_at = ? WHERE id = ?').run(s.clock.now(), run.id);
      s.executor.watchdog();
      const final = await pending;

      expect(turn.kills).toEqual(['SIGTERM']);
      expect(final).toMatchObject({ resultStatus: 'error', interrupted: 'cancelled', error: { code: 'INTERRUPTED' } });
    });

    test('an agent turn times out like any other turn', async () => {
      const s = interactive();
      const run = agentRun(s);
      const turn = fakeTurn();
      const pending = s.executor.adoptTurn(run, turn.handle);

      s.clock.advance(1600);
      s.executor.watchdog();

      expect(await pending).toMatchObject({ interrupted: 'timeout', error: { code: 'INTERRUPTED' } });
    });

    test('a provider crash fails the agent turn', async () => {
      const s = interactive();
      const run = agentRun(s);
      const turn = fakeTurn();
      const pending = s.executor.adoptTurn(run, turn.handle);
      turn.settle({
        code: 9,
        signal: null,
        error: { code: 'PROVIDER_ERROR', message: 'Provider exited with code 9.' },
      });

      expect(await pending).toMatchObject({ resultStatus: 'error', error: { code: 'PROVIDER_ERROR' } });
      expect(runOf(s.db, run.id).status).toBe('finished');
    });

    test('adopting a Run that already executes is refused', async () => {
      const s = interactive();
      const run = agentRun(s);
      const turn = fakeTurn();
      const pending = s.executor.adoptTurn(run, turn.handle);
      await expect(s.executor.adoptTurn(run, fakeTurn().handle)).rejects.toThrow(/already executing/);
      turn.settle({ code: 0, signal: null });
      await pending;
    });
  });

  test('a provider crash fails the turn', async () => {
    const s = interactive({ turn: () => fakeTurn() });
    const run = s.turnRun('boom');
    const pending = s.executor.execute(run);
    await waitFor(() => s.turns.length === 1);
    s.turns[0]!.settle({
      code: 9,
      signal: null,
      error: { code: 'PROVIDER_ERROR', message: 'Provider exited with code 9.' },
    });

    expect(await pending).toMatchObject({ resultStatus: 'error', error: { code: 'PROVIDER_ERROR' } });
  });

  test('a resume failure is a visible SESSION_RESUME_FAILED', async () => {
    const s = interactive({ turn: () => fakeTurn() });
    const pending = s.executor.execute(s.turnRun('x'));
    await waitFor(() => s.turns.length === 1);
    s.turns[0]!.settle({ code: null, signal: null, error: { code: 'SESSION_RESUME_FAILED', message: 'gone' } });

    expect((await pending).error).toEqual({ code: 'SESSION_RESUME_FAILED', message: 'gone' });
  });

  test('an Agent with tool permissions fails for pi with PROVIDER_CAPABILITY_UNSUPPORTED before the turn starts', async () => {
    const s = interactive();
    s.db.prepare('UPDATE agents SET allow_all_tools = 0, allowed_tools = \'["shell"]\'').run();
    const run = s.turnRun('x');

    const final = await s.executor.execute(run);

    expect(final.error?.code).toBe('PROVIDER_CAPABILITY_UNSUPPORTED');
    expect(s.calls).toEqual([]);
  });

  test('runs.denyTools is rejected for claude-code but passed to pi', async () => {
    const claude = interactive({ provider: 'claude-code', config: { runs: { denyTools: ['gitlab(merge)'] } } });
    expect((await claude.executor.execute(claude.turnRun('x'))).error?.code).toBe('PROVIDER_CAPABILITY_UNSUPPORTED');

    const pi = interactive({ config: { runs: { denyTools: ['gitlab(merge)'] } } });
    await pi.executor.execute(pi.turnRun('x'));
    expect(pi.calls[0]!.start.tools.denyTools).toEqual(['gitlab(merge)']);
  });

  test('Follow-up Runs still use the launcher path', async () => {
    const s = interactive();
    const run = claim(s.db, s.clock.now(), null, { adhocPrompt: 'plain' });

    await s.executor.execute(runOf(s.db, run.id));

    expect(s.calls).toEqual([]);
    expect(s.starts).toHaveLength(1);
  });
});
