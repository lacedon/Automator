import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configReloader, loadConfig, loadDotenv, readRawConfig, type Secrets } from './config/load';
import { ConfigResolver } from './config/resolver';
import type { Config } from './config/schema';
import { migrate } from './db/migrate';
import { openDb, type Database } from './db/open';
import { systemClock, type Clock, type NeedsYouEvent } from './domain/types';
import { DataDir } from './files/dataDir';
import { CleanupService } from './cleanup/cleanupService';
import { AgentRegistry } from './agents/agentRegistry';
import { agentsConfig } from './config/agents';
import { AgentInstructionService } from './agents/instructionService';
import { createTeamsNotifier, type Notifier } from './notify/teamsNotifier';
import { createGitLabClient, type GitLabClient } from './prechecks/gitlabClient';
import type { GitLabPrecheckDeps } from './prechecks/gitlab';
import { createGitHubClient, type GitHubClient } from './prechecks/githubClient';
import { createPrechecks } from './prechecks/index';
import { PrecheckScriptService } from './prechecks/scriptService';
import { createJiraClient, type JiraClient } from './prechecks/jiraClient';
import { ProjectService } from './projects/projectService';
import { importLegacyRepositories } from './repositories/legacyImport';
import { RepositoryService } from './repositories/repositoryService';
import { AccessService } from './access/accessService';
import { CredentialService } from './users/credentialService';
import { UserService } from './users/userService';
import { SettingsService } from './settings/settingsService';
import { ChatSessionService } from './chats/chatSessionService';
import { createAcpDriver } from './chats/drivers/acpDriver';
import { createPiRpcDriver } from './chats/drivers/piRpcDriver';
import type { SessionDrivers } from './chats/drivers/sessionDriver';
import { ChatSessionManager } from './chats/sessionManager';
import { QueueService } from './queue/queueService';
import { createReadModels, type ReadModels } from './read-models/index';
import { createClaudeCodeLauncher } from './runs/claudeCodeLauncher';
import { createCodexLauncher } from './runs/codexLauncher';
import { createCopilotLauncher, type CopilotLauncher } from './runs/copilotLauncher';
import { createOpenCodeLauncher } from './runs/opencodeLauncher';
import { createPiLauncher } from './runs/piLauncher';
import type { ProviderLaunchers } from './runs/providerLauncher';
import { RunExecutor, type RunExecutorDeps } from './runs/runExecutor';
import { Scheduler } from './scheduler/scheduler';
import { WatchService, type WatchServiceDeps } from './watches/watchService';

export { ConfigError, loadConfig, loadDotenv, resolveSecrets, type Secrets } from './config/load';
export { readEditableConfig, writeEditableConfig, type EditableConfig } from './config/editor';
export type { Config } from './config/schema';
export { agentsConfig, type AgentsConfig } from './config/agents';
export { resolveAgentsDir } from './agents/files/fileAgentStore';
export { ConfigResolver, type ConfigFor } from './config/resolver';
export type { OverrideRow, OverrideValues } from './config/overrides';
export type { Database } from './db/open';
export * from './domain/types';
export { err, ok, type AppError, type Result } from './domain/result';
export { formatDuration, parseDuration } from './domain/duration';
export { intervalFor } from './domain/schedule';
export { allowedActions, nextState, type WatchAction } from './domain/watchState';
export { parseTarget, type ParsedTarget } from './domain/targets';
export { DataDir } from './files/dataDir';
export { INTERACTIVE_CAPABILITIES, interactiveSupport, type InteractiveCapabilities } from './chats/capabilities';
export { ChatSessionService } from './chats/chatSessionService';
export { ChatSessionManager } from './chats/sessionManager';
export { timerPrompt } from './chats/timers';
export { runChatMcpServer, runChatTool } from './chats/chatToolEntry';
export { answerQuestion } from './chats/questions';
export { QUESTION_TIMEOUT_REPLY } from './chats/chatToolDefs';
export { copyWork, type CopyWork } from './chats/copyStatus';
export type { SessionDrivers } from './chats/drivers/sessionDriver';
export { CleanupService } from './cleanup/cleanupService';
export { AgentService } from './agents/agentService';
export {
  AgentRegistry,
  dbAgentRegistry,
  type AgentProblem,
  type AgentSource,
  type RegisteredAgent,
} from './agents/agentRegistry';
export { agentSourceImpact, type AgentSourceImpact } from './agents/sourceImpact';
export { SUB_AGENT_SUPPORT } from './runs/subagents/prepare';
export { ProjectService } from './projects/projectService';
export {
  ADMIN_ROLE,
  AccessService,
  PERMISSIONS,
  type Permission,
  type Role,
  type RoleAssignment,
} from './access/accessService';
export { copilotAuthEnvNames } from './runs/childProcess';
export { CredentialService } from './users/credentialService';
export { SettingsService } from './settings/settingsService';
export {
  COLOR_SCHEMES,
  DEFAULT_COLOR_SCHEME,
  isColorSchemeId,
  resolveColorScheme,
  type ColorScheme,
  type ColorSchemeId,
} from './settings/colorSchemes';
export { SESSION_TTL_MS, UserService, type ApiToken, type User } from './users/userService';
export { RepositoryService, type Repository, type RepositoryInput } from './repositories/repositoryService';
export type { Notifier } from './notify/teamsNotifier';
export type { GitLabClient, GitLabDiscussion, GitLabMr, GitLabNote } from './prechecks/gitlabClient';
export type { GitHubClient } from './prechecks/githubClient';
export type { ReviewClient, ReviewDiscussion, ReviewNote, ReviewRequest } from './prechecks/reviewClient';
export type { JiraClient, JiraIssue } from './prechecks/jiraClient';
export {
  MAX_FOLLOW_UP_CHARS,
  QueueService,
  type EnqueueAdhocInput,
  type EnqueueWatchInput,
} from './queue/queueService';
export type { CopilotExit, CopilotLauncher, RunningProcess } from './runs/copilotLauncher';
export type { ProviderExit, ProviderLauncher, ProviderLaunchers, ProviderStartOptions } from './runs/providerLauncher';
export { createClaudeCodeLauncher } from './runs/claudeCodeLauncher';
export { createCodexLauncher } from './runs/codexLauncher';
export { createOpenCodeLauncher } from './runs/opencodeLauncher';
export { createPiLauncher } from './runs/piLauncher';
export type { RunFinal } from './runs/outcomeApplier';
export { recoverInterruptedRuns } from './runs/recovery';
export type * from './read-models/index';
export type { Skill, SkillScope } from './skills/skills';
export { RunExecutor, type ResultFileV1, type RunExecutorDeps } from './runs/runExecutor';
export { Scheduler } from './scheduler/scheduler';
export {
  WatchService,
  type CreateWatchInput,
  type PreviewTargetResult,
  type TargetPreview,
  type UpdateWatchInput,
} from './watches/watchService';
export { acquireWorkerLock, heartbeat, isProcessAlive, releaseWorkerLock, type WorkerRunning } from './worker/lock';
export {
  createTelegramBot,
  createTelegramRunner,
  TelegramBot,
  TelegramPusher,
  TelegramStore,
  splitMessage,
  type TelegramApi,
  type TelegramRunner,
  type TelegramUpdate,
} from './telegram/index';
export { resolveJiraDoneNames } from './worker/jiraDoneNames';

export interface Deps {
  clock: Clock;
  gitlab: (conn: string, repository?: string) => GitLabClient;
  github: (conn: string, repository?: string) => GitHubClient;
  jira: (conn: string, repository?: string) => JiraClient;
  copilot: CopilotLauncher;
  launchers: ProviderLaunchers;
  sessionDrivers: SessionDrivers;
  notifier: Notifier;
}

export interface Core {
  config: Config;
  db: Database;
  dataDir: DataDir;
  deps: Deps;
  executorDeps: RunExecutorDeps;
  watches: WatchService;
  precheckScripts: PrecheckScriptService;
  agentInstructions: AgentInstructionService;
  queue: QueueService;
  chats: ChatSessionService;
  chatSessions: ChatSessionManager;
  scheduler: Scheduler;
  executor: RunExecutor;
  cleanup: CleanupService;
  agents: AgentRegistry;
  projects: ProjectService;
  users: UserService;
  credentials: CredentialService;
  settings: SettingsService;
  access: AccessService;
  configs: ConfigResolver;
  repositories: RepositoryService;
  notifier: Notifier;
  read: ReadModels;
  close(): void;
}

function upsertMeta(db: Database, key: string, value: string): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(
    key,
    value,
  );
}

// Keyed by a token hash too: a token of another user must not reuse the old identity.
function metaMeCache(
  db: Database,
  host: 'gitlab' | 'github',
  clientFor: Deps['gitlab'] | Deps['github'],
  secretsFor: (repository?: string) => Secrets,
): GitLabPrecheckDeps['meCache'] {
  return {
    async get(conn, repository) {
      const key = `${host}_me:${conn}`;
      const tokenHash = createHash('sha256')
        .update(secretsFor(repository)[host][conn] ?? '')
        .digest('hex')
        .slice(0, 16);
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
      const cached =
        row === undefined ? null : (JSON.parse(row.value) as { id: number; username: string; tokenHash?: string });
      if (cached !== null && cached.tokenHash === tokenHash) return { id: cached.id, username: cached.username };
      const { id, username } = await clientFor(conn, repository).me();
      upsertMeta(db, key, JSON.stringify({ id, username, tokenHash }));
      return { id, username };
    },
  };
}

function mrPreview(deps: Pick<Deps, 'gitlab' | 'github'>): NonNullable<WatchServiceDeps['preview']> {
  return async (target) => {
    if (target.kind !== 'mr') return null;
    const mr = target.gitlab
      ? await deps.gitlab(target.gitlab.conn).mr(target.gitlab.apiProjectId, target.gitlab.iid)
      : target.github
        ? await deps.github(target.github.conn).mr(target.github.apiProjectId, target.github.number)
        : null;
    if (mr === null) return null;
    return { title: mr.title, state: mr.state, sourceBranch: mr.sourceBranch };
  };
}

export function createCore(
  config: Config,
  overrides: Partial<Deps> = {},
  legacyConfig?: unknown,
  reload?: () => Config | null,
  options: { configPath?: string } = {},
): Core {
  const dataDir = new DataDir(config.dataDir);
  const db = openDb(dataDir.db);
  migrate(db);
  if (legacyConfig !== undefined) importLegacyRepositories(db, legacyConfig, config.configDir);
  const users = new UserService(db, () => (overrides.clock ?? systemClock).now());
  users.ensureBootstrapAdmin();
  const access = new AccessService(db);
  access.ensureBootstrap();
  access.ensureOwnership();
  const credentials = new CredentialService(db, path.join(dataDir.root, 'credentials.key'), () =>
    (overrides.clock ?? systemClock).now(),
  );
  const repositories = new RepositoryService(db, config);
  const configs = new ConfigResolver(db, config, process.env, reload);
  const configFor = (repository: string | null) => configs.forRepository(repository);
  const secrets = configs.secretsFor(config);
  const secretsOf = (repository?: string) => configs.secretsFor(configs.forRepository(repository ?? null));

  const copilot = overrides.copilot ?? createCopilotLauncher(config, secrets);
  const launchers =
    overrides.launchers ??
    ({
      copilot,
      'claude-code': createClaudeCodeLauncher(config, secrets),
      codex: createCodexLauncher(config, secrets),
      opencode: createOpenCodeLauncher(config, secrets),
      pi: createPiLauncher(config, secrets),
    } satisfies ProviderLaunchers);
  const deps: Deps = {
    clock: overrides.clock ?? systemClock,
    gitlab:
      overrides.gitlab ??
      ((conn, repository) => createGitLabClient(config.gitlab[conn]!.host, secretsOf(repository).gitlab[conn])),
    github:
      overrides.github ??
      ((conn, repository) => createGitHubClient(config.github[conn]!.host, secretsOf(repository).github[conn])),
    jira:
      overrides.jira ??
      ((conn, repository) => createJiraClient(config.jira.connections[conn]!, secretsOf(repository).jira[conn] ?? {})),
    copilot,
    launchers,
    sessionDrivers:
      overrides.sessionDrivers ??
      ({
        copilot: createAcpDriver('copilot', config, secrets),
        'claude-code': createAcpDriver('claude-code', config, secrets),
        codex: createAcpDriver('codex', config, secrets),
        opencode: createAcpDriver('opencode', config, secrets),
        pi: createPiRpcDriver(config, secrets),
      } satisfies SessionDrivers),
    notifier:
      overrides.notifier ??
      createTeamsNotifier({
        db,
        config,
        configFor,
        secretsFor: (effective) => configs.secretsFor(effective),
        launcher: copilot,
        dataDir,
        secrets,
      }),
  };
  const { clock, notifier } = deps;
  const onNeedsYou = (e: NeedsYouEvent) => notifier.notifyNeedsYou(e);

  const prechecks = createPrechecks({
    config,
    secrets,
    configFor,
    secretsFor: (effective) => configs.secretsFor(effective),
    repositories,
    dataDir,
    gitlabClientFor: deps.gitlab,
    githubClientFor: deps.github,
    jiraClientFor: deps.jira,
    gitlabMeCache: metaMeCache(db, 'gitlab', deps.gitlab, secretsOf),
    githubMeCache: metaMeCache(db, 'github', deps.github, secretsOf),
  });
  const chats = new ChatSessionService(db, clock);
  // Agents come from the sources the `agents` config section names; it is read on every use.
  const agents = new AgentRegistry({ db, agentsConfig: () => agentsConfig(configFor(null)) });
  const queue = new QueueService(db, clock, dataDir, config, repositories, chats, {
    configFor,
    agentRef: (name) => agents.checkRef(name),
    ticketTitle: async (conn, key) => (await deps.jira(conn).issue(key)).summary,
  });
  const chatSessions = new ChatSessionManager({
    db,
    clock,
    dataDir,
    drivers: deps.sessionDrivers,
    configFor,
    repositories,
    queue,
    // Native timers fire unprompted turns; the executor supervises and finalizes their `agent` Runs.
    adoptTurn: (run, handle) => executor.adoptTurn(run, handle),
    // How a provider launches the Automator tools (MCP server / chat-tool): this Node and this checkout's CLI entry.
    ...(options.configPath === undefined
      ? {}
      : {
          mcp: () => ({
            command: process.execPath,
            scriptPath: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'automator.mjs'),
            configPath: options.configPath!,
          }),
        }),
  });
  const executorDeps: RunExecutorDeps = {
    db,
    clock,
    config,
    configFor,
    secretsFor: (effective) => configs.secretsFor(effective),
    // Background Runs act with their owner's current permissions and credentials.
    authorize: (run) => {
      const owner = access.ownerOf('runs', run.id);
      if (owner === null) return 'The Run owner no longer exists';
      return access.canOnRepository(owner, 'write', run.repository)
        ? null
        : 'The Run owner no longer has write access to this Repository';
    },
    credentialEnv: (run) => credentials.env(access.ownerOf('runs', run.id)),
    repositories,
    dataDir,
    launchers,
    chatSessions,
    queue,
    prechecks,
    agents,
    onNeedsYou,
  };

  const executor = new RunExecutor(executorDeps);

  return {
    config,
    db,
    dataDir,
    deps,
    executorDeps,
    watches: new WatchService({
      db,
      clock,
      config,
      configFor,
      repositories,
      queue,
      dataDir,
      agentRef: (name) => agents.checkRef(name),
      preview: mrPreview(deps),
    }),
    precheckScripts: new PrecheckScriptService({
      dataDir,
      launcherFor: (effective) => launchers[effective.provider],
      scopeFor: (repository) => {
        const effective = configFor(repository);
        return { config: effective, secrets: configs.secretsFor(effective) };
      },
    }),
    agentInstructions: new AgentInstructionService({
      dataDir,
      launcherFor: (effective) => launchers[effective.provider],
      scope: () => {
        const effective = configFor(null);
        return { config: effective, secrets: configs.secretsFor(effective) };
      },
    }),
    queue,
    chats,
    chatSessions,
    scheduler: new Scheduler({ db, clock, config, configFor, dataDir, queue, repositories, prechecks, onNeedsYou }),
    executor,
    cleanup: new CleanupService({ db, clock, config, configFor, allConfigs: () => configs.all(), dataDir }),
    agents,
    projects: new ProjectService(db, repositories, () => clock.now()),
    users,
    credentials,
    settings: new SettingsService(db),
    access,
    configs,
    repositories,
    notifier,
    read: createReadModels({ db, config, configFor, clock, dataDir, repositories, agents }),
    close() {
      if (db.open) db.close();
    },
  };
}

export function bootstrap(opts: { configPath?: string } = {}): Core {
  const file = path.resolve(opts.configPath ?? process.env.AUTOMATOR_CONFIG ?? 'automator.config.json');
  loadDotenv(path.dirname(file));
  return createCore(loadConfig({ path: file }), {}, readRawConfig(file), configReloader(file), { configPath: file });
}
