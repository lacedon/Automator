import crypto from 'node:crypto';
import path from 'node:path';
import type { AgentsConfig } from '../config/agents';
import type { Database } from '../db/open';
import { err, ok, type AppError, type Result } from '../domain/result';
import type { Agent, AgentAssignment, OperationTemplate, WorkflowType } from '../domain/types';
import { isValidAgentName } from './agentName';
import { AgentService, type AgentInput, type RenameRecord, type ResolvedAgent } from './agentService';
import {
  FileAgentError,
  createAgentFile,
  deleteAgentFile,
  readAgentFolder,
  renameAgentFile,
  resolveAgentsDir,
  writeAgentFile,
  type AgentFileChanges,
  type AgentFolder,
  type FileAgent,
  type FolderOptions,
} from './files/fileAgentStore';

export type AgentSource = 'db' | 'file';

// An Agent as every surface sees it, whichever source holds it.
export interface RegisteredAgent {
  name: string;
  description: string;
  instructions: string;
  allowAllTools: boolean;
  allowedTools: string[];
  blockedTools: string[];
  source: AgentSource;
  // sha256 of the file bytes (file Agents) or of the stored profile (DB Agents).
  hash: string;
  // A DB Agent whose name a file Agent (or a duplicated file name) holds in `both` mode; never selectable.
  shadowed: boolean;
  // DB row id; null for file Agents.
  id: number | null;
  // Path as listed in the folder; null for DB Agents.
  path: string | null;
  updatedAt: number;
}

export type AgentProblem =
  { kind: 'invalid'; path: string; reason: string } | { kind: 'duplicate'; name: string; paths: string[] };

export type AgentRegistryDeps = {
  db: Database;
  // Read on every use, so a changed `agents` config section applies without a restart.
  agentsConfig: () => AgentsConfig;
  homeDir?: string;
  configDir?: string;
};

type Snapshot = {
  config: AgentsConfig;
  useFiles: boolean;
  useDb: boolean;
  folder: AgentFolder;
  dbAgents: Agent[];
};

type Target = { source?: AgentSource };
type UpdateOptions = Target & {
  // The `hash` of the version the caller loaded; the save fails with CONFLICT when the Agent changed since.
  expectedHash?: string;
};

const EMPTY_FOLDER: AgentFolder = { agents: [], invalid: [], duplicates: [] };

function dbHash(agent: Agent): string {
  const profile = [
    agent.name,
    agent.description,
    agent.instructions,
    agent.allowAllTools,
    agent.allowedTools,
    agent.blockedTools,
  ];
  return crypto.createHash('sha256').update(JSON.stringify(profile)).digest('hex');
}

function fromDb(agent: Agent, shadowed: boolean): RegisteredAgent {
  return {
    name: agent.name,
    description: agent.description,
    instructions: agent.instructions,
    allowAllTools: agent.allowAllTools,
    allowedTools: agent.allowedTools,
    blockedTools: agent.blockedTools,
    source: 'db',
    hash: dbHash(agent),
    shadowed,
    id: agent.id,
    path: null,
    updatedAt: agent.updatedAt,
  };
}

function fromFile(agent: FileAgent): RegisteredAgent {
  return {
    name: agent.name,
    description: agent.description,
    instructions: agent.instructions,
    allowAllTools: agent.allowAllTools,
    allowedTools: agent.allowedTools,
    blockedTools: agent.blockedTools,
    source: 'file',
    hash: agent.hash,
    shadowed: false,
    id: null,
    path: agent.path,
    updatedAt: Math.round(agent.mtimeMs),
  };
}

function fileChanges(input: AgentInput): AgentFileChanges {
  const restricted = input.allowAllTools === false;
  return {
    description: input.description ?? '',
    instructions: input.instructions,
    allowAllTools: !restricted,
    ...(restricted ? { allowedTools: input.allowedTools ?? [] } : {}),
    blockedTools: input.blockedTools ?? [],
  };
}

function fileError(e: unknown, name: string): AppError {
  if (e instanceof FileAgentError) {
    switch (e.code) {
      case 'NAME_TAKEN':
        return { code: 'NAME_TAKEN', name };
      case 'INVALID_NAME':
        return { code: 'INVALID_INPUT', field: 'name', message: e.message };
      case 'NOT_FOUND':
        return { code: 'NOT_FOUND' };
      case 'CONFLICT':
        return { code: 'CONFLICT', message: e.message };
      default:
        return { code: 'INVALID_INPUT', field: 'file', message: e.message };
    }
  }
  return { code: 'INVALID_INPUT', field: 'file', message: e instanceof Error ? e.message : String(e) };
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// The single place that knows which sources are active. Agents are identified by name (case-insensitive) across the
// DB (AgentService) and the agents folder; in `both` mode files win a name clash. The folder is read on demand and
// only when the config says files are in use.
export class AgentRegistry {
  private readonly service: AgentService;

  constructor(private readonly deps: AgentRegistryDeps) {
    this.service = new AgentService(deps.db, { heldElsewhere: (name) => this.filesHold(name) });
  }

  private get folderOptions(): FolderOptions {
    return {
      ...(this.deps.homeDir === undefined ? {} : { homeDir: this.deps.homeDir }),
      ...(this.deps.configDir === undefined ? {} : { configDir: this.deps.configDir }),
    };
  }

  private snapshot(): Snapshot {
    const config = this.deps.agentsConfig();
    const useFiles = config.source !== 'db';
    const useDb = config.source !== 'files';
    return {
      config,
      useFiles,
      useDb,
      folder: useFiles ? readAgentFolder(config.dir, this.folderOptions) : EMPTY_FOLDER,
      dbAgents: useDb ? this.service.listAgents() : [],
    };
  }

  // Whether a file Agent (or a duplicated file name) holds `name` right now.
  private filesHold(name: string): boolean {
    const config = this.deps.agentsConfig();
    if (config.source === 'db') return false;
    const folder = readAgentFolder(config.dir, this.folderOptions);
    return folder.agents.some((a) => sameName(a.name, name)) || folder.duplicates.some((d) => sameName(d.name, name));
  }

  // Whether an active DB Agent holds `name` right now (only `both` mode keeps DB Agents next to file Agents).
  private dbHolds(name: string): boolean {
    return this.deps.agentsConfig().source === 'both' && this.service.getAgent(name) !== null;
  }

  private fileHolders(snap: Snapshot, name: string): FileAgent | null {
    return snap.folder.agents.find((a) => sameName(a.name, name)) ?? null;
  }

  private isBlocked(snap: Snapshot, name: string): boolean {
    return snap.folder.duplicates.some((d) => sameName(d.name, name));
  }

  private activeIn(snap: Snapshot, name: string): RegisteredAgent | null {
    const file = this.fileHolders(snap, name);
    if (file !== null) return fromFile(file);
    if (this.isBlocked(snap, name)) return null;
    const row = snap.dbAgents.find((a) => sameName(a.name, name));
    return row === undefined ? null : fromDb(row, false);
  }

  // ------------------------------------------------------------------ reading

  // Every Agent of the active sources: file Agents first, then DB Agents (shadowed ones marked).
  list(): RegisteredAgent[] {
    const snap = this.snapshot();
    const taken = (name: string) => this.fileHolders(snap, name) !== null || this.isBlocked(snap, name);
    return [...snap.folder.agents.map(fromFile), ...snap.dbAgents.map((agent) => fromDb(agent, taken(agent.name)))];
  }

  // The Agents a Run, Automation or Chat can name: the list without shadowed DB Agents.
  selectable(): RegisteredAgent[] {
    return this.list().filter((agent) => !agent.shadowed);
  }

  // Invalid and duplicate files of the agents folder (empty unless files are in use).
  problems(): AgentProblem[] {
    const { folder } = this.snapshot();
    return [
      ...folder.invalid.map((p): AgentProblem => ({ kind: 'invalid', path: p.path, reason: p.reason })),
      ...folder.duplicates.map((d): AgentProblem => ({ kind: 'duplicate', name: d.name, paths: d.paths })),
    ];
  }

  // The Agent holding exactly this name (case-insensitive) in the active sources; does not follow renames.
  get(name: string): RegisteredAgent | null {
    return this.activeIn(this.snapshot(), name);
  }

  // The Agent a reference resolves to: a live holder wins, else the rename chain is followed.
  find(name: string): RegisteredAgent | null {
    const snap = this.snapshot();
    return this.service.followRenames(name, (candidate) => this.activeIn(snap, candidate));
  }

  // Validates an Agent chosen for a new Automation, Ad-hoc run or Chat: it must exist now. Returns the stored
  // spelling of the name, or the error to report.
  checkRef(name: string): { name: string } | { error: AppError } {
    const agent = this.get(name);
    return agent === null
      ? { error: { code: 'INVALID_INPUT', field: 'agent', message: `Agent "${name}" does not exist` } }
      : { name: agent.name };
  }

  // An explicitly chosen Agent never falls back to assignments; an assignment naming a missing Agent is blocked.
  resolve(
    repository: string,
    workflowType: WorkflowType,
    chosenName: string | null = null,
  ): ResolvedAgent<RegisteredAgent> {
    const snap = this.snapshot();
    return this.service.resolveWith(
      (name) => this.service.followRenames(name, (candidate) => this.activeIn(snap, candidate)),
      repository,
      workflowType,
      chosenName,
    );
  }

  // ------------------------------------------------------------------ writing

  private nameInvalid(name: string): AppError | null {
    return isValidAgentName(name)
      ? null
      : {
          code: 'INVALID_INPUT',
          field: 'name',
          message:
            'An Agent name may only contain letters, digits, ".", "_" and "-", and must start with a letter or digit',
        };
  }

  // Whether any entry of the active sources (shadowed DB Agents, duplicate names and invalid files included, by file
  // stem) already uses `name`, other than the entry `except`.
  private nameTaken(snap: Snapshot, name: string, except: { id?: number; path?: string } = {}): boolean {
    const lower = name.toLowerCase();
    if (snap.dbAgents.some((a) => a.name.toLowerCase() === lower && a.id !== except.id)) return true;
    if (snap.folder.agents.some((a) => a.name.toLowerCase() === lower && a.path !== except.path)) return true;
    if (snap.folder.duplicates.some((d) => d.name.toLowerCase() === lower)) return true;
    return snap.folder.invalid.some(
      (p) => path.basename(p.path).replace(/\.md$/i, '').toLowerCase() === lower && p.path !== except.path,
    );
  }

  // Where a new Agent goes: the only source in use, or `agents.saveTo` in `both` mode.
  private newTarget(config: AgentsConfig): AgentSource {
    if (config.source === 'db') return 'db';
    if (config.source === 'files') return 'file';
    return config.saveTo === 'db' ? 'db' : 'file';
  }

  create(input: AgentInput): Result<RegisteredAgent> {
    const invalid = this.nameInvalid(input.name);
    if (invalid !== null) return err(invalid);
    const snap = this.snapshot();
    if (this.nameTaken(snap, input.name)) return err({ code: 'NAME_TAKEN', name: input.name });
    if (this.newTarget(snap.config) === 'db') {
      const created = this.service.createAgent(input);
      return created.ok ? ok(fromDb(created.value, false)) : created;
    }
    try {
      const file = createAgentFile(snap.config.dir, { name: input.name, ...fileChanges(input) }, this.folderOptions);
      return ok(fromFile(file));
    } catch (e) {
      return err(fileError(e, input.name));
    }
  }

  // The entry an update/delete/export addresses: the active holder of `name`, or the DB Agent when `source` says so.
  private target(snap: Snapshot, name: string, source?: AgentSource): { file: FileAgent } | { db: Agent } | null {
    if (source !== 'db') {
      const file = this.fileHolders(snap, name);
      if (file !== null) return { file };
      if (source === 'file') return null;
      if (this.isBlocked(snap, name)) return null;
    }
    const row = snap.dbAgents.find((a) => sameName(a.name, name));
    return row === undefined ? null : { db: row };
  }

  // Saves in place. When `expectedHash` is given and the Agent no longer has that hash (a file edited outside
  // Automator, a DB Agent saved elsewhere) nothing is written and the result is CONFLICT.
  //
  // A different `input.name` renames the Agent. The active holder of the old name is the one that moves: its references
  // (Automations, assignments, Chats, queued/running Runs) follow it and the old name becomes an alias, even when
  // it shadowed a DB Agent of the same name; that DB twin then holds the old name, and a live holder beats the alias.
  // For a file Agent the order is: (a) one DB transaction moves the references and records the alias; (b) the file
  // is renamed (when its stem equalled the old name) and rewritten; (c) if (b) fails, a compensating transaction
  // restores the references and removes the alias and the file is renamed back from a freshly loaded copy. Only the rows
  // step (a) moved are restored. If the process dies between (a) and (b), or the compensation itself fails, the
  // references name the new name while the file still has the old one; that is safe because resolution is
  // self-healing: the new name has no live holder but is the target of an alias whose old name has one, so it resolves
  // to that Agent (see AgentService.followRenames), and a retry of the rename completes normally.
  update(name: string, input: AgentInput, options: UpdateOptions = {}): Result<RegisteredAgent> {
    const snap = this.snapshot();
    const target = this.target(snap, name, options.source);
    if (target === null) return err({ code: 'NOT_FOUND' });
    const current = 'db' in target ? target.db : target.file;
    if (options.expectedHash !== undefined) {
      const hash = 'db' in target ? dbHash(target.db) : target.file.hash;
      if (hash !== options.expectedHash) {
        return err({ code: 'CONFLICT', message: `"${current.name}" changed since it was loaded` });
      }
    }
    if (!sameName(input.name, current.name)) {
      const invalid = this.nameInvalid(input.name);
      if (invalid !== null) return err(invalid);
      const except = 'db' in target ? { id: target.db.id } : { path: target.file.path };
      if (this.nameTaken(snap, input.name, except)) return err({ code: 'NAME_TAKEN', name: input.name });
    }
    if ('db' in target) {
      const saved = this.service.updateAgent(target.db.name, input);
      return saved.ok ? ok(fromDb(saved.value, this.filesHold(saved.value.name))) : saved;
    }
    return this.updateFile(snap, target.file, input);
  }

  private updateFile(snap: Snapshot, agent: FileAgent, input: AgentInput): Result<RegisteredAgent> {
    const options = { ...this.folderOptions, dir: snap.config.dir };
    const changes = fileChanges(input);
    if (input.name === agent.name) {
      try {
        return ok(fromFile(writeAgentFile(agent, changes, options)));
      } catch (e) {
        return err(fileError(e, input.name));
      }
    }
    let record: RenameRecord;
    try {
      record = this.deps.db.transaction(() => this.service.renameReferences(agent.name, input.name)).immediate();
    } catch (e) {
      return err(fileError(e, input.name));
    }
    let movedPath: string | null = null;
    try {
      const moved = renameAgentFile(agent, input.name, options);
      movedPath = moved.path;
      return ok(fromFile(writeAgentFile(moved, changes, options)));
    } catch (e) {
      try {
        this.deps.db.transaction(() => this.service.undoRenameReferences(agent.name, input.name, record)).immediate();
      } catch {
        // the references stay on the new name, which still resolves through the alias
      }
      if (movedPath !== null) this.renameBack(snap.config.dir, movedPath, agent.name);
      return err(fileError(e, input.name));
    }
  }

  // Best effort: puts a renamed file back, using a freshly loaded copy (the loaded hash of the old one is stale).
  private renameBack(dir: string, filePath: string, name: string): void {
    try {
      const fresh = readAgentFolder(dir, this.folderOptions).agents.find((a) => a.path === filePath);
      if (fresh !== undefined) renameAgentFile(fresh, name, { ...this.folderOptions, dir });
    } catch {
      // the original error is the one to report
    }
  }

  // Returns the assignments that were cleared. References whose name another source still holds are kept.
  delete(name: string, options: Target = {}): Result<AgentAssignment[]> {
    const snap = this.snapshot();
    const target = this.target(snap, name, options.source);
    if (target === null) return err({ code: 'NOT_FOUND' });
    if ('db' in target) {
      const cleared = this.service.deleteAgent(target.db.name);
      return cleared === null ? err({ code: 'NOT_FOUND' }) : ok(cleared);
    }
    try {
      const cleared = this.deps.db
        .transaction(() => {
          const kept = this.dbHolds(target.file.name);
          if (!kept) this.service.dropAliasesTo(target.file.name);
          const assignments = kept ? [] : this.service.clearAssignments(target.file.name);
          // The file goes last: if it cannot be removed the transaction rolls the assignments back.
          deleteAgentFile(target.file, { ...this.folderOptions, dir: snap.config.dir });
          return assignments;
        })
        .immediate();
      return ok(cleared);
    } catch (e) {
      return err(fileError(e, name));
    }
  }

  // Copies a DB Agent to the agents folder (`db` and `both` modes). Fails if the file or the name exists; the DB row
  // remains.
  exportToFile(name: string): Result<RegisteredAgent> {
    const config = this.deps.agentsConfig();
    const row = config.source === 'files' ? null : this.service.getAgent(name);
    if (row === null) return err({ code: 'NOT_FOUND' });
    const folder = readAgentFolder(config.dir, this.folderOptions);
    const snap: Snapshot = { config, useFiles: true, useDb: true, folder, dbAgents: [] };
    if (this.nameTaken(snap, row.name)) return err({ code: 'NAME_TAKEN', name: row.name });
    try {
      const restricted = !row.allowAllTools;
      const file = createAgentFile(
        config.dir,
        {
          name: row.name,
          description: row.description,
          instructions: row.instructions,
          allowAllTools: !restricted,
          ...(restricted ? { allowedTools: row.allowedTools } : {}),
          blockedTools: row.blockedTools,
        },
        this.folderOptions,
      );
      return ok(fromFile(file));
    } catch (e) {
      return err(fileError(e, row.name));
    }
  }

  // The folder Automator reads and writes (absolute), for display.
  agentsDir(): string {
    return resolveAgentsDir(this.deps.agentsConfig().dir, this.folderOptions);
  }

  // ------------------------------------------------------- assignments, templates (DB-only data)

  listAssignments(): AgentAssignment[] {
    return this.service.listAssignments();
  }

  // Open Automations and open Chats that name the Agent; they would fail with AGENT_NOT_FOUND once it is gone.
  openReferences(name: string): { automations: number; chats: number } {
    const count = (sql: string) => this.deps.db.prepare(sql).pluck().get(name) as number;
    return {
      automations: count("SELECT COUNT(*) FROM watches WHERE agent = ? COLLATE NOCASE AND state <> 'closed'"),
      chats: count('SELECT COUNT(*) FROM chat_sessions WHERE agent = ? COLLATE NOCASE AND closed_at IS NULL'),
    };
  }

  assignmentReferences(name: string): AgentAssignment[] {
    return this.service.assignmentReferences(name);
  }

  assign(repository: string | null, workflowType: WorkflowType, agent: string): void {
    this.service.assign(repository, workflowType, this.get(agent)?.name ?? agent);
  }

  clearRepositoryOverride(repository: string, workflowType: WorkflowType): void {
    this.service.clearRepositoryOverride(repository, workflowType);
  }

  getTemplate(workflowType: WorkflowType): OperationTemplate | null {
    return this.service.getTemplate(workflowType);
  }

  setTemplate(workflowType: WorkflowType, instructions: string | null): void {
    this.service.setTemplate(workflowType, instructions);
  }

  importLegacyPrompts(
    repository: string,
    prompts: Parameters<AgentService['importLegacyPrompts']>[1],
  ): 'imported' | 'already-imported' {
    return this.service.importLegacyPrompts(repository, prompts);
  }
}

const DB_ONLY: AgentsConfig = { source: 'db', dir: '', saveTo: 'db' };

// A registry over the DB Agents only; the default for services that are built without the configured one.
export function dbAgentRegistry(db: Database): AgentRegistry {
  return new AgentRegistry({ db, agentsConfig: () => DB_ONLY });
}
