import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { z } from 'zod';
import type { QueueService } from '../queue/queueService';
import { interactiveSupport } from '../chats/capabilities';
import {
  interactivePolicyError,
  interactiveToolPolicy,
  isFirstTurn,
  lastMessageSummary,
} from '../chats/interactiveTurn';
import type { TurnHandle, TurnStart } from '../chats/sessionManager';
import { toChatSession } from '../db/rows';
import type { ChatSession } from '../domain/types';
import type { Secrets } from '../config/load';
import type { ConfigFor } from '../config/resolver';
import type { Config } from '../config/schema';
import type { Database } from '../db/open';
import { toWatch } from '../db/rows';
import type {
  Clock,
  Interrupted,
  NeedsYouEvent,
  Outcome,
  ProviderName,
  Run,
  RunError,
  Trigger,
  Watch,
} from '../domain/types';
import { writeJsonAtomic, writeTextAtomic } from '../files/atomic';
import type { DataDir } from '../files/dataDir';
import { precheckFor, type Prechecks } from '../prechecks/index';
import type { Snapshot } from '../prechecks/types';
import type { ProviderExit, ProviderLaunchers, RunningProcess } from './providerLauncher';
import { applyOutcome, type RunFinal } from './outcomeApplier';
import type { AgentRegistry } from '../agents/agentRegistry';
import { buildAdhocPrompt, buildInteractivePrompt, buildWatchPrompt } from './promptBuilder';
import { runSubAgentsDir } from './subagents/sweep';
import { recordSubAgentReport, subAgentSourceFor } from './subagents/specs';
import { closeWatch } from '../watches/needsYou';
import type { RepositoryService } from '../repositories/repositoryService';

const MAX_SUMMARY = 500;
const KILL_GRACE_MS = 10_000;
const RECENT_RUNS = 3;
const providerLabels: Record<ProviderName, string> = {
  copilot: 'Copilot',
  'claude-code': 'Claude Code',
  codex: 'Codex CLI',
  opencode: 'OpenCode',
  pi: 'pi',
};

export const copilotResultSchema = z.looseObject({
  outcome: z.enum(['nothing', 'acted', 'needs-you']),
  summary: z
    .string()
    .optional()
    .transform((s) => (s ?? '').slice(0, MAX_SUMMARY)),
});

export type ResultFileV1 = {
  schemaVersion: 1;
  runId: number;
  watchId: number | null;
  repository: string;
  trigger: Trigger;
  startedAt: string;
  endedAt: string;
  status: 'success' | 'error';
  outcome: Outcome | null;
  summary: string | null;
  error: RunError | null;
  exitCode: number | null;
  transcriptPath: string | null;
};

// The part of ChatSessionManager the executor needs: send one turn to the Chat's live process.
export interface InteractiveTurns {
  startTurn(run: Run, session: ChatSession, prompt: string, start: TurnStart): Promise<TurnHandle>;
}

export interface RunExecutorDeps {
  db: Database;
  clock: Clock;
  config: Config;
  configFor?: ConfigFor;
  secretsFor?: (config: Config) => Secrets;
  // Why the Run's owner may no longer run it (null: allowed); checked before the start and while it runs.
  authorize?: (run: Run) => string | null;
  // The owner's own credentials, added to the environment of the provider process.
  credentialEnv?: (run: Run) => Record<string, string>;
  repositories: RepositoryService;
  dataDir: DataDir;
  launchers: ProviderLaunchers;
  chatSessions?: InteractiveTurns;
  // Recovery uses it to turn an unpicked in-turn answer into an `answer` turn.
  queue: QueueService;
  prechecks: Prechecks;
  agents: Pick<AgentRegistry, 'resolve' | 'selectable'>;
  currentBranch?(cwd: string): Promise<string | null>;
  // Recovery only: whether `pid` still is one of our provider session processes (a pid can be reused by an unrelated
  // process after a reboot). `names` are the executable names to expect.
  ownsSessionProcess?(pid: number, names: string[]): boolean;
  onNeedsYou(e: NeedsYouEvent): Promise<void>;
}

function effectiveConfig(deps: RunExecutorDeps, repository: string): Config {
  return deps.configFor?.(repository) ?? deps.config;
}

export type RunConclusion = Pick<
  RunFinal,
  'exitCode' | 'resultStatus' | 'outcome' | 'summary' | 'error' | 'interrupted' | 'branch'
>;

export function gitCurrentBranch(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeout: 5000 }, (error, stdout) => {
      resolve(error ? null : stdout.trim() || null);
    });
  });
}

const failure = (code: string, message: string, extra: Partial<RunConclusion> = {}): RunConclusion => ({
  exitCode: null,
  resultStatus: 'error',
  outcome: null,
  summary: null,
  error: { code, message },
  interrupted: null,
  branch: null,
  ...extra,
});

const success = (outcome: Outcome, summary: string, exitCode: number | null): RunConclusion => ({
  exitCode,
  resultStatus: 'success',
  outcome,
  summary,
  error: null,
  interrupted: null,
  branch: null,
});

const existing = (file: string) => (fs.existsSync(file) ? file : null);
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Shared by the executor and restart recovery: result.json, then OutcomeApplier, then the notifier.
function toFinal(deps: RunExecutorDeps, run: Run, conclusion: RunConclusion): RunFinal {
  const { dataDir } = deps;
  return {
    runId: run.id,
    endedAt: deps.clock.now(),
    ...conclusion,
    promptPath: existing(dataDir.promptPath(run.id)),
    transcriptPath: existing(dataDir.transcriptPath(run.id)),
    resultPath: dataDir.resultPath(run.id),
  };
}

async function notifyNeedsYou(deps: RunExecutorDeps, needsYou: NeedsYouEvent | null): Promise<void> {
  if (needsYou === null) return;
  try {
    await deps.onNeedsYou(needsYou);
  } catch {
    // Best effort: the event row keeps its pending Teams status.
  }
}

export async function finalizeRun(deps: RunExecutorDeps, run: Run, conclusion: RunConclusion): Promise<RunFinal> {
  const final = toFinal(deps, run, conclusion);
  const startedAt = run.startedAt ?? final.endedAt;
  const file: ResultFileV1 = {
    schemaVersion: 1,
    runId: run.id,
    watchId: run.watchId,
    repository: run.repository,
    trigger: run.trigger,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(final.endedAt).toISOString(),
    status: final.resultStatus,
    outcome: final.outcome,
    summary: final.summary,
    error: final.error,
    exitCode: final.exitCode,
    transcriptPath: final.transcriptPath,
  };
  writeJsonAtomic(final.resultPath, file);

  const { needsYou } = applyOutcome(deps.db, effectiveConfig(deps, run.repository), final);
  await notifyNeedsYou(deps, needsYou);
  return final;
}

// Used when finalizeRun throws (disk full, SQLITE_BUSY, ...): a Run must never stay running, so record
// INTERNAL_ERROR in the DB only, through applyOutcome if possible, else with a bare guarded UPDATE.
async function finalizeAfterFailure(deps: RunExecutorDeps, run: Run, cause: unknown): Promise<RunFinal> {
  const final = toFinal(deps, run, failure('INTERNAL_ERROR', `Internal error: ${errorMessage(cause)}`));
  let needsYou: NeedsYouEvent | null = null;
  try {
    ({ needsYou } = applyOutcome(deps.db, effectiveConfig(deps, run.repository), final));
  } catch (e) {
    console.error(`Run #${run.id}: applying the failure outcome failed: ${errorMessage(e)}`);
    deps.db
      .prepare(
        `UPDATE runs SET status = 'finished', ended_at = ?, result_status = 'error', error_json = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(final.endedAt, JSON.stringify(final.error), run.id);
  }
  await notifyNeedsYou(deps, needsYou);
  return final;
}

type Active = {
  run: Run;
  startedAt: number;
  proc: RunningProcess | null;
  turn?: TurnHandle;
  exited: boolean;
  interrupted: Exclude<Interrupted, 'worker-restart'> | null;
  termSentAt: number | null;
  killSent: boolean;
  accessDenied: string | null;
};

export class RunExecutor {
  private readonly active = new Map<number, Active>();
  private readonly currentBranch: (cwd: string) => Promise<string | null>;

  constructor(private readonly deps: RunExecutorDeps) {
    this.currentBranch = deps.currentBranch ?? gitCurrentBranch;
  }

  activeCount(): number {
    return this.active.size;
  }

  async execute(run: Run): Promise<RunFinal> {
    return this.supervised(run, null, (active) => this.conclude(active));
  }

  // An unprompted `agent` turn (a native timer fired inside the live provider process): the session manager inserted
  // the Run as running, so it never passed claimNext. It gets the same watchdog (cancel, FORBIDDEN, timeout) and
  // finalization as any turn, but nothing is prompted or launched.
  async adoptTurn(run: Run, handle: TurnHandle): Promise<RunFinal> {
    return this.supervised(run, handle, async (active) => {
      this.deps.dataDir.ensureRunDir(run.id);
      if (handle.pid > 0) this.deps.db.prepare('UPDATE runs SET pid = ? WHERE id = ?').run(handle.pid, run.id);
      const exit = await handle.exited;
      active.exited = true;
      const conclusion = this.evaluate(active, exit, this.deps.dataDir.resultPath(run.id));
      const copy =
        run.chatSessionId === null
          ? undefined
          : (this.deps.db.prepare('SELECT copy_path FROM chat_sessions WHERE id = ?').get(run.chatSessionId) as
              { copy_path: string | null } | undefined);
      const branch = copy?.copy_path == null ? null : await this.currentBranch(copy.copy_path);
      return { ...conclusion, branch };
    });
  }

  private async supervised(
    run: Run,
    turn: TurnHandle | null,
    conclude: (active: Active) => Promise<RunConclusion>,
  ): Promise<RunFinal> {
    if (this.active.has(run.id)) throw new Error(`Run #${run.id} is already executing`);
    const active: Active = {
      run,
      startedAt: run.startedAt ?? this.deps.clock.now(),
      proc: turn,
      ...(turn === null ? {} : { turn }),
      exited: false,
      interrupted: null,
      termSentAt: null,
      killSent: false,
      accessDenied: null,
    };
    this.active.set(run.id, active);
    try {
      let conclusion: RunConclusion;
      try {
        conclusion = await conclude(active);
      } catch (e) {
        if (active.proc !== null && !active.exited) active.proc.kill('SIGKILL');
        conclusion = failure('INTERNAL_ERROR', `Internal error: ${errorMessage(e)}`);
      }
      try {
        return await finalizeRun(this.deps, run, conclusion);
      } catch (e) {
        console.error(`Run #${run.id}: finalizing failed: ${errorMessage(e)}`);
        return await finalizeAfterFailure(this.deps, run, e);
      }
    } finally {
      this.active.delete(run.id);
      this.deps.dataDir.removeWorkspace(run.id);
    }
  }

  // Last resort when the worker is forced to exit: never leave Copilot running in the checkout.
  // If the worker exits before finalizing, restart recovery finalizes the Run as INTERRUPTED.
  killActive(): void {
    for (const a of this.active.values()) if (a.proc !== null && !a.exited) a.proc.kill('SIGKILL');
  }

  // One Run's failure must not stop the others from being supervised.
  watchdog(): void {
    for (const a of this.active.values()) {
      try {
        this.supervise(a);
      } catch (e) {
        console.error(`Run #${a.run.id}: watchdog failed: ${errorMessage(e)}`);
      }
    }
  }

  private supervise(a: Active): void {
    if (a.proc === null || a.exited) return;
    const now = this.deps.clock.now();
    if (this.cancelRequested(a.run.id)) a.interrupted = 'cancelled';
    else if (a.interrupted === null && (a.accessDenied = this.deps.authorize?.(a.run) ?? null) !== null)
      a.interrupted = 'cancelled';
    else if (a.interrupted === null && now - a.startedAt > effectiveConfig(this.deps, a.run.repository).runs.timeoutMs)
      a.interrupted = 'timeout';
    if (a.interrupted === null) return;

    if (a.termSentAt === null) {
      a.termSentAt = now;
      a.proc.kill('SIGTERM');
    } else if (!a.killSent && now - a.termSentAt >= KILL_GRACE_MS) {
      a.killSent = true;
      a.proc.kill('SIGKILL');
    }
  }

  private cancelRequested(runId: number): boolean {
    const row = this.deps.db.prepare('SELECT cancel_requested_at FROM runs WHERE id = ?').get(runId) as
      { cancel_requested_at: number | null } | undefined;
    return row?.cancel_requested_at != null;
  }

  private async conclude(active: Active): Promise<RunConclusion> {
    const { db, dataDir, prechecks, launchers, clock } = this.deps;
    const { run } = active;
    const config = effectiveConfig(this.deps, run.repository);
    dataDir.ensureRunDir(run.id);

    // Defensive: Interactive Chats cannot be created for an unsupported provider, but never run one as a one-shot.
    if (run.chatSessionId !== null) {
      const support = interactiveSupport(run.provider);
      if (!support.supported) {
        return failure(
          'PROVIDER_CAPABILITY_UNSUPPORTED',
          support.reason ?? `Interactive mode is not available for provider "${run.provider}".`,
        );
      }
    }

    const denied = this.deps.authorize?.(run) ?? null;
    if (denied !== null) return failure('FORBIDDEN', denied);

    const repo = this.deps.repositories.get(run.repository);
    if (repo === null) return failure('REPOSITORY_UNAVAILABLE', `Unknown Repository "${run.repository}"`);
    const repositoryIssues = this.deps.repositories.status(repo.name);
    if (repositoryIssues.length > 0) {
      const missingFolder = repositoryIssues.find((issue) => issue === `Folder does not exist: ${repo.folder}`);
      return failure(
        'REPOSITORY_UNAVAILABLE',
        missingFolder
          ? `Repository folder not found: ${repo.folder}`
          : `Repository "${repo.name}" is invalid: ${repositoryIssues.join('; ')}`,
      );
    }

    const chosenAgent =
      run.watchId === null
        ? run.agent
        : ((
            db.prepare('SELECT agent FROM watches WHERE id = ?').get(run.watchId) as
              { agent: string | null } | undefined
          )?.agent ?? null);
    const { agent, template, missingAgent } = this.deps.agents.resolve(run.repository, run.workflowType, chosenAgent);
    if (missingAgent !== null) {
      return failure('AGENT_NOT_FOUND', `Agent "${missingAgent}" was not found`);
    }
    if (agent !== null) {
      db.prepare('UPDATE runs SET resolved_agent = ?, agent_source = ?, agent_hash = ? WHERE id = ?').run(
        agent.name,
        agent.source,
        agent.hash,
        run.id,
      );
    }
    const agentInstructions = agent?.instructions.trim() ?? '';
    if (agentInstructions === '') {
      return failure(
        'PROMPT_FAILED',
        `No Agent instructions assigned for Repository "${run.repository}" and Workflow type "${run.workflowType}"`,
      );
    }
    const operationTemplate = template?.instructions ?? null;
    const customTools =
      agent !== null && (!agent.allowAllTools || agent.allowedTools.length > 0 || agent.blockedTools.length > 0);
    const chatRow =
      run.chatSessionId === null
        ? undefined
        : db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(run.chatSessionId);
    if (run.chatSessionId !== null && chatRow === undefined) {
      return failure('INTERNAL_ERROR', `Chat session #${run.chatSessionId} not found`);
    }
    const subAgentSource = subAgentSourceFor(this.deps.agents, agent);
    const toolPolicy = interactiveToolPolicy(agent, config);
    if (chatRow !== undefined) {
      const policyError = interactivePolicyError(run, toolPolicy);
      if (policyError !== null) return failure(policyError.code, policyError.message, { error: policyError });
    } else if (customTools && run.provider !== 'copilot') {
      return failure(
        'PROVIDER_CAPABILITY_UNSUPPORTED',
        `Agent "${agent.name}" configures tool permissions, which only the Copilot provider enforces.`,
      );
    }

    const resultPath = dataDir.copilotResultPath(run.id);
    const projectPromptAddition =
      (
        db
          .prepare(
            `SELECT p.prompt_addition FROM projects p
             JOIN project_repositories pr ON pr.project_id = p.id
             WHERE pr.repository = ? COLLATE NOCASE`,
          )
          .get(repo.name) as { prompt_addition: string } | undefined
      )?.prompt_addition ?? null;
    let prompt: string;
    if (chatRow !== undefined) {
      try {
        prompt = buildInteractivePrompt({
          run,
          config,
          repository: repo,
          firstTurn: isFirstTurn(db, run),
          agentInstructions,
          operationTemplate,
          projectPromptAddition,
        });
      } catch (e) {
        return failure('PROMPT_FAILED', errorMessage(e));
      }
    } else if (run.watchId === null) {
      try {
        prompt = buildAdhocPrompt({
          run,
          config,
          repository: repo,
          resultPath,
          agentInstructions,
          operationTemplate,
          projectPromptAddition,
        });
      } catch (e) {
        return failure('PROMPT_FAILED', errorMessage(e));
      }
    } else {
      const watchRow = db.prepare('SELECT * FROM watches WHERE id = ?').get(run.watchId);
      if (watchRow === undefined) return failure('PRECHECK_FAILED', `Automation #${run.watchId} not found`);
      const watch = toWatch(watchRow);
      if (watch.kind === 'jira' && !config.jira.enabled) {
        return failure('JIRA_DISABLED', 'Jira checking is off (jira.enabled is false)');
      }

      let snapshot: Snapshot;
      try {
        snapshot = await precheckFor(prechecks, watch.kind).snapshot(watch, { reviewUnresolved: run.reviewUnresolved });
      } catch (e) {
        return failure('PRECHECK_FAILED', errorMessage(e));
      }
      if (snapshot.close !== undefined) {
        closeWatch(db, watch.id, snapshot.close, clock.now());
        return success('nothing', `Closed: ${snapshot.close}`, null);
      }

      const updated = this.saveSnapshot(watch, run, snapshot);
      try {
        prompt = buildWatchPrompt({
          watch: updated,
          run,
          snapshot,
          recent: this.recentRuns(watch.id, run.id),
          repository: repo,
          resultPath,
          hasJiraToken: watch.kind === 'jira' && prechecks.jira.hasToken(watch),
          agentInstructions,
          operationTemplate,
          projectPromptAddition,
        });
      } catch (e) {
        return failure('PROMPT_FAILED', errorMessage(e));
      }
    }

    const promptPath = dataDir.promptPath(run.id);
    writeTextAtomic(promptPath, prompt);
    db.prepare('UPDATE runs SET prompt_path = ? WHERE id = ?').run(promptPath, run.id);

    // The Chat's provider session id lives on the chat session, not the Run.
    if (chatRow !== undefined) {
      if (this.cancelRequested(run.id)) return failure('INTERRUPTED', 'Run cancelled', { interrupted: 'cancelled' });
      return this.concludeInteractive(active, toChatSession(chatRow), prompt, {
        model: run.model,
        env: { ...process.env, ...this.deps.credentialEnv?.(run) },
        tools: toolPolicy,
        ...(subAgentSource === undefined ? {} : { subAgentSource }),
        ...(this.deps.secretsFor === undefined ? {} : { scope: { config, secrets: this.deps.secretsFor(config) } }),
      });
    }

    let sessionId: string | undefined;
    if (run.watchId === null) {
      if (run.parentRunId !== null && run.sessionId === null) {
        return failure('SESSION_RESUME_FAILED', `Run #${run.parentRunId} has no provider session to continue`);
      }
      sessionId = run.sessionId ?? (run.provider === 'copilot' ? randomUUID() : undefined);
      if (run.sessionId === null && sessionId !== undefined) {
        db.prepare('UPDATE runs SET session_id = ? WHERE id = ?').run(sessionId, run.id);
      }
    }

    // The watchdog only sees the process once it runs; a cancel during the pre-check must stop the Run here.
    if (this.cancelRequested(run.id)) return failure('INTERRUPTED', 'Run cancelled', { interrupted: 'cancelled' });

    let cwd = repo.folder;
    const isolation = (
      db.prepare('SELECT isolation FROM runs WHERE id = ?').get(run.id) as { isolation: string } | undefined
    )?.isolation;
    if (isolation === 'copy') {
      cwd = dataDir.workspacePath(run.id, repo.folder);
      try {
        await fsp.cp(repo.folder, cwd, { recursive: true, verbatimSymlinks: true });
      } catch (e) {
        return failure('WORKSPACE_COPY_FAILED', `Could not copy the Repository folder: ${errorMessage(e)}`);
      }
      if (this.cancelRequested(run.id)) return failure('INTERRUPTED', 'Run cancelled', { interrupted: 'cancelled' });
    }

    const launcher = launchers[run.provider];
    let processStart: { ok: true; process: RunningProcess } | { ok: false; message: string };
    let exit: ProviderExit;
    try {
      processStart = {
        ok: true,
        process: launcher.start({
          cwd,
          prompt,
          model: run.model,
          transcriptPath: dataDir.transcriptPath(run.id),
          logPath: dataDir.cliLogPath(run.id),
          sessionId,
          env: { ...process.env, ...this.deps.credentialEnv?.(run) },
          ...(subAgentSource === undefined
            ? {}
            : {
                subAgents: {
                  ...subAgentSource,
                  dir: runSubAgentsDir(dataDir.root, run.id),
                  onPrepared: (report) => recordSubAgentReport(db, run.id, report),
                },
              }),
          ...(this.deps.secretsFor === undefined ? {} : { scope: { config, secrets: this.deps.secretsFor(config) } }),
          ...(agent === null
            ? {}
            : {
                tools: { allowAll: agent.allowAllTools, allowed: agent.allowedTools, blocked: agent.blockedTools },
              }),
        }),
      };
    } catch (e) {
      processStart = { ok: false, message: errorMessage(e) };
    }

    if (processStart.ok) {
      const started = processStart.process;
      active.proc = started;
      if (started.pid > 0) db.prepare('UPDATE runs SET pid = ? WHERE id = ?').run(started.pid, run.id);
      const session = started.sessionId.then((id) => {
        if (id !== null) db.prepare('UPDATE runs SET session_id = ? WHERE id = ?').run(id, run.id);
      });
      exit = await started.exited;
      active.exited = true;
      await session;
    } else {
      exit = {
        code: null,
        signal: null,
        error: { code: 'SPAWN_FAILED', message: processStart.message },
      };
    }

    const branch = await this.currentBranch(cwd);
    return { ...this.evaluate(active, exit, resultPath), branch };
  }

  // One turn on the Chat's live process. The turn handle is supervised like a provider process, so cancel,
  // FORBIDDEN, timeout and the SIGTERM/SIGKILL escalation work unchanged.
  private async concludeInteractive(
    active: Active,
    session: ChatSession,
    prompt: string,
    start: TurnStart,
  ): Promise<RunConclusion> {
    const { run } = active;
    const sessions = this.deps.chatSessions;
    if (sessions === undefined) {
      return failure('PROVIDER_CAPABILITY_UNSUPPORTED', 'Interactive mode is not available in this process.');
    }
    this.deps.db.prepare("UPDATE runs SET isolation = 'copy' WHERE id = ?").run(run.id);
    // Until the turn exists (copying the Repository, spawning, handshaking) the watchdog supervises a stand-in whose
    // kill aborts the start, so cancel, timeout, FORBIDDEN and a forced exit all work during it.
    const starting = new AbortController();
    active.proc = {
      pid: 0,
      sessionId: Promise.resolve(null),
      exited: new Promise<ProviderExit>(() => {}),
      kill: () => starting.abort(),
    };
    const turn = await sessions.startTurn(run, session, prompt, { ...start, signal: starting.signal });
    active.proc = turn;
    active.turn = turn;
    // Interrupted just as the start finished: the stand-in's abort came too late, so interrupt the live turn.
    if (active.interrupted !== null && !starting.signal.aborted) turn.kill('SIGTERM');
    if (turn.pid > 0) this.deps.db.prepare('UPDATE runs SET pid = ? WHERE id = ?').run(turn.pid, run.id);
    const exit = await turn.exited;
    active.exited = true;
    const conclusion = this.evaluate(active, exit, this.deps.dataDir.resultPath(run.id));
    const copy = this.deps.db.prepare('SELECT copy_path FROM chat_sessions WHERE id = ?').get(session.id) as
      { copy_path: string | null } | undefined;
    const branch = copy?.copy_path == null ? null : await this.currentBranch(copy.copy_path);
    return { ...conclusion, branch };
  }

  private evaluate(active: Active, exit: ProviderExit, resultPath: string): RunConclusion {
    const run = active.run;
    const exitCode = exit.code;
    if (active.accessDenied !== null)
      return failure('FORBIDDEN', active.accessDenied, { exitCode, interrupted: 'cancelled' });
    if (active.interrupted !== null) {
      const message =
        active.interrupted === 'cancelled'
          ? 'Run cancelled'
          : `Run timed out after ${Math.round((effectiveConfig(this.deps, run.repository).runs.timeoutMs / 60_000) * 10) / 10} min`;
      return failure('INTERRUPTED', message, { exitCode, interrupted: active.interrupted });
    }
    if (exit.error !== undefined) {
      return failure(exit.error.code, exit.error.message, { error: exit.error, exitCode });
    }
    if (exitCode !== 0) {
      const how = exitCode === null ? `signal ${exit.signal ?? 'unknown'}` : `code ${exitCode}`;
      return failure('EXIT_NONZERO', `${providerLabels[run.provider]} exited with ${how}`, { exitCode });
    }
    if (active.turn !== undefined) {
      return success('done', lastMessageSummary(active.turn.lastMessage()), exitCode);
    }
    if (!fs.existsSync(resultPath)) {
      const message =
        run.provider === 'copilot'
          ? 'Copilot did not write copilot-result.json'
          : `${providerLabels[run.provider]} did not write its normalized result file`;
      return failure('RESULT_MISSING', message, { exitCode });
    }

    let parsed;
    try {
      parsed = copilotResultSchema.safeParse(JSON.parse(fs.readFileSync(resultPath, 'utf8')));
    } catch (e) {
      const label = run.provider === 'copilot' ? 'copilot-result.json' : `${providerLabels[run.provider]} result`;
      return failure('RESULT_INVALID', `Invalid ${label}: ${errorMessage(e)}`, { exitCode });
    }
    if (!parsed.success) {
      const label = run.provider === 'copilot' ? 'copilot-result.json' : `${providerLabels[run.provider]} result`;
      return failure('RESULT_INVALID', `Invalid ${label}: ${z.prettifyError(parsed.error)}`, { exitCode });
    }
    return success(parsed.data.outcome, parsed.data.summary, exitCode);
  }

  private saveSnapshot(watch: Watch, run: Run, snapshot: Snapshot): Watch {
    const { db, clock } = this.deps;
    const mrSourceBranch = snapshot.sourceBranch ?? watch.mrSourceBranch;
    db.transaction(() => {
      db.prepare('UPDATE watches SET title = ?, mr_source_branch = ?, updated_at = ? WHERE id = ?').run(
        snapshot.title,
        mrSourceBranch,
        clock.now(),
        watch.id,
      );
      db.prepare('UPDATE runs SET cursor_candidate_json = ? WHERE id = ?').run(
        JSON.stringify(snapshot.cursorCandidate),
        run.id,
      );
    })();
    return { ...watch, title: snapshot.title, mrSourceBranch };
  }

  private recentRuns(watchId: number, runId: number): Pick<Run, 'id' | 'outcome' | 'summary' | 'endedAt'>[] {
    const rows = this.deps.db
      .prepare(
        `SELECT id, outcome, summary, ended_at FROM runs
         WHERE watch_id = ? AND status = 'finished' AND id <> ?
         ORDER BY ended_at DESC LIMIT ?`,
      )
      .all(watchId, runId, RECENT_RUNS) as {
      id: number;
      outcome: Outcome | null;
      summary: string | null;
      ended_at: number | null;
    }[];
    return rows.map((r) => ({ id: r.id, outcome: r.outcome, summary: r.summary, endedAt: r.ended_at }));
  }
}
