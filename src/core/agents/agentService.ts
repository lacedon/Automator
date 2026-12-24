import type { Database } from '../db/open';
import { err, ok, type AppError, type Result } from '../domain/result';
import type { Agent, AgentAssignment, OperationTemplate, WorkflowType } from '../domain/types';
import { isValidAgentName, normalizeAgentName, uniqueAgentName } from './agentName';

type Row = Record<string, unknown>;

export type AgentInput = {
  name: string;
  instructions: string;
  description?: string;
  allowAllTools?: boolean;
  allowedTools?: string[];
  blockedTools?: string[];
};

function toAgent(row: unknown): Agent {
  const r = row as Row;
  return {
    id: r.id as number,
    name: r.name as string,
    instructions: r.instructions as string,
    description: r.description as string,
    allowAllTools: r.allow_all_tools === 1,
    allowedTools: JSON.parse(r.allowed_tools as string) as string[],
    blockedTools: JSON.parse(r.blocked_tools as string) as string[],
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function toAssignment(row: unknown): AgentAssignment {
  const r = row as Row;
  return {
    repository: r.repository as string | null,
    workflowType: r.workflow_type as WorkflowType,
    agent: r.agent as string | null,
  };
}

function toTemplate(row: unknown): OperationTemplate {
  const r = row as Row;
  return { workflowType: r.workflow_type as WorkflowType, instructions: r.instructions as string };
}

function profileColumns(input: AgentInput): [string, number, string, string] {
  return [
    input.description ?? '',
    input.allowAllTools === false ? 0 : 1,
    JSON.stringify(input.allowedTools ?? []),
    JSON.stringify(input.blockedTools ?? []),
  ];
}

const legacyNames: Record<'mr-watch' | 'jira-watch' | 'ticket-adhoc', string> = {
  'mr-watch': 'MR Watch',
  'jira-watch': 'Jira Watch',
  'ticket-adhoc': 'Ticket Ad-hoc',
};

// What `renameReferences` changed: the alias row and the rowids it moved per table.
export type RenameRecord = { aliasId: number | null; moved: Record<string, number[]> };

export type AgentServiceOptions = {
  // True when an Agent of this name is still held by another source, so references to it survive a delete.
  heldElsewhere?: (name: string) => boolean;
};

export type ResolvedAgent<T = Agent> = {
  agent: T | null;
  template: OperationTemplate | null;
  assignmentScope: 'override' | 'repository' | 'default' | 'blocked';
  // The explicitly chosen name when no Agent holds it (nor any alias of it); the caller fails the Run.
  missingAgent: string | null;
};

// The DB layer of the Agents: references are by name (case-insensitive). The AgentRegistry unifies it with file Agents.
export class AgentService {
  constructor(
    private readonly db: Database,
    private readonly options: AgentServiceOptions = {},
  ) {}

  listAgents(): Agent[] {
    return (this.db.prepare('SELECT * FROM agents ORDER BY id').all() as Row[]).map(toAgent);
  }

  listAssignments(): AgentAssignment[] {
    return (this.db.prepare('SELECT * FROM agent_assignments ORDER BY rowid').all() as Row[]).map(toAssignment);
  }

  // The Agent holding exactly this name (case-insensitive); does not follow renames.
  getAgent(name: string): Agent | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE name = ? COLLATE NOCASE').get(name);
    return row === undefined ? null : toAgent(row);
  }

  // The Agent a reference resolves to: a live Agent holding the name wins, else the rename chain is followed.
  findAgent(name: string): Agent | null {
    return this.followRenames(name, (candidate) => this.getAgent(candidate));
  }

  // Resolves `name` with `holder` (the live holder of a name, from any source). A live holder always wins. Otherwise
  // the rename chain is followed forward (old name -> current name); an old name that was renamed to different names
  // (several alias rows, e.g. the seeded duplicate Defaults) is ambiguous and ends the lookup rather than picking an
  // arbitrary Agent. When nothing is found forward, the chain is followed backwards: a rename records its alias before
  // the file is renamed, so after an interrupted rename the new name resolves to the Agent still holding the old one.
  // Several different live holders among the old names stay unresolved.
  followRenames<T>(name: string, holder: (name: string) => T | null): T | null {
    const live = holder(name);
    if (live !== null) return live;
    const forward = this.followForward(name, holder);
    return forward.ambiguous ? null : (forward.found ?? this.followBackward(name, holder));
  }

  private followForward<T>(name: string, holder: (name: string) => T | null): { found: T | null; ambiguous: boolean } {
    const seen = new Set([name.toLowerCase()]);
    let current = name;
    for (;;) {
      // Names already visited are loops back (renamed back and on again), not alternatives.
      const targets = (
        this.db
          .prepare('SELECT DISTINCT new_name FROM agent_renames WHERE old_name = ?')
          .pluck()
          .all(current) as string[]
      ).filter((target) => !seen.has(target.toLowerCase()));
      if (targets.length === 0) return { found: null, ambiguous: false };
      if (targets.length > 1) return { found: null, ambiguous: true };
      const next = targets[0]!;
      seen.add(next.toLowerCase());
      const found = holder(next);
      if (found !== null) return { found, ambiguous: false };
      current = next;
    }
  }

  private followBackward<T>(name: string, holder: (name: string) => T | null): T | null {
    const seen = new Set([name.toLowerCase()]);
    let level = [name];
    while (level.length > 0) {
      const olds = new Map<string, string>();
      for (const current of level) {
        const rows = this.db
          .prepare('SELECT DISTINCT old_name FROM agent_renames WHERE new_name = ?')
          .pluck()
          .all(current) as string[];
        for (const old of rows) if (!seen.has(old.toLowerCase())) olds.set(old.toLowerCase(), old);
      }
      const holders = new Map<string, T>();
      for (const [lower, old] of olds) {
        seen.add(lower);
        const found = holder(old);
        if (found !== null) holders.set(lower, found);
      }
      if (holders.size > 0) return holders.size === 1 ? [...holders.values()][0]! : null;
      level = [...olds.values()];
    }
    return null;
  }

  private nameError(name: string, exceptId: number | null): AppError | null {
    if (!isValidAgentName(name)) {
      return {
        code: 'INVALID_INPUT',
        field: 'name',
        message:
          'An Agent name may only contain letters, digits, ".", "_" and "-", and must start with a letter or digit',
      };
    }
    const holder = this.getAgent(name);
    return holder !== null && holder.id !== exceptId ? { code: 'NAME_TAKEN', name } : null;
  }

  createAgent(input: AgentInput): Result<Agent> {
    return this.db
      .transaction((): Result<Agent> => {
        const error = this.nameError(input.name, null);
        if (error !== null) return err(error);
        const now = Date.now();
        return ok(
          toAgent(
            this.db
              .prepare(
                `INSERT INTO agents (name, instructions, description, allow_all_tools, allowed_tools, blocked_tools, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
              )
              .get(input.name, input.instructions, ...profileColumns(input), now, now),
          ),
        );
      })
      .immediate();
  }

  // Updates the Agent called `name`; a different `input.name` renames it: references (Automations, assignments,
  // Chats, queued/running Runs) move to the new name in the same transaction and the old name becomes an alias.
  updateAgent(name: string, input: AgentInput): Result<Agent> {
    return this.db
      .transaction((): Result<Agent> => {
        const current = this.getAgent(name);
        if (current === null) return err({ code: 'NOT_FOUND' });
        const error = this.nameError(input.name, current.id);
        if (error !== null) return err(error);
        const row = this.db
          .prepare(
            `UPDATE agents SET name = ?, instructions = ?, description = ?, allow_all_tools = ?, allowed_tools = ?,
             blocked_tools = ?, updated_at = ? WHERE id = ? RETURNING *`,
          )
          .get(input.name, input.instructions, ...profileColumns(input), Date.now(), current.id);
        // References to a name another source still holds keep pointing at that holder.
        if (input.name !== current.name && this.options.heldElsewhere?.(current.name) !== true) {
          this.renameReferences(current.name, input.name);
        }
        return ok(toAgent(row));
      })
      .immediate();
  }

  // Moves the references (Automations, assignments, Chats, queued/running Runs) of `from` to `to` and records the alias.
  // Run inside the caller's transaction. Returns what it changed, for `undoRenameReferences`.
  renameReferences(from: string, to: string): RenameRecord {
    const moved = this.moveReferences(from, to);
    if (from.toLowerCase() === to.toLowerCase()) return { aliasId: null, moved };
    const aliasId = Number(
      this.db
        .prepare('INSERT INTO agent_renames (old_name, new_name, renamed_at) VALUES (?, ?, ?)')
        .run(from, to, Date.now()).lastInsertRowid,
    );
    return { aliasId, moved };
  }

  // Compensates a `renameReferences(from, to)` whose follow-up failed: exactly the rows it moved go back to `from`
  // (rows that already named `to` stay) and the alias row is removed. Run inside the caller's transaction.
  undoRenameReferences(from: string, to: string, record: RenameRecord): void {
    for (const [table, ids] of Object.entries(record.moved)) {
      if (ids.length === 0) continue;
      this.db
        .prepare(
          `UPDATE ${table} SET agent = ? WHERE agent = ? COLLATE NOCASE AND rowid IN (SELECT value FROM json_each(?))`,
        )
        .run(from, to, JSON.stringify(ids));
    }
    if (record.aliasId !== null) this.db.prepare('DELETE FROM agent_renames WHERE id = ?').run(record.aliasId);
  }

  private moveReferences(from: string, to: string): Record<string, number[]> {
    const moved: Record<string, number[]> = {};
    const move = (table: string, extra = ''): void => {
      moved[table] = this.db
        .prepare(`UPDATE ${table} SET agent = ? WHERE agent = ? COLLATE NOCASE${extra} RETURNING rowid`)
        .pluck()
        .all(to, from) as number[];
    };
    move('watches');
    move('agent_assignments');
    move('chat_sessions');
    move('runs', " AND status IN ('queued', 'running')");
    return moved;
  }

  assignmentReferences(name: string): AgentAssignment[] {
    return (
      this.db
        .prepare(
          'SELECT * FROM agent_assignments WHERE agent = ? COLLATE NOCASE ORDER BY repository IS NOT NULL, repository, workflow_type',
        )
        .all(name) as Row[]
    ).map(toAssignment);
  }

  // Returns the assignments that were cleared, or null when there is no such Agent. References whose name is
  // still held by another source are kept.
  deleteAgent(name: string): AgentAssignment[] | null {
    return this.db
      .transaction(() => {
        const agent = this.getAgent(name);
        if (agent === null) return null;
        this.db.prepare('DELETE FROM agents WHERE id = ?').run(agent.id);
        if (this.options.heldElsewhere?.(agent.name) === true) return [];
        this.dropAliasesTo(agent.name);
        return this.clearAssignments(agent.name);
      })
      .immediate();
  }

  // The Agent called `name` is gone for good: removes the aliases that lead to it (and, through renamed-again chains,
  // to the names whose Agent is gone too), so the backward self-healing of `followRenames` can never resolve the
  // name of a deleted Agent to an unrelated Agent created later. Aliases of an old name that a live Agent holds are
  // kept going no further. Run inside the caller's transaction.
  dropAliasesTo(name: string): void {
    const seen = new Set([name.toLowerCase()]);
    const queue = [name];
    const drop = this.db.prepare('DELETE FROM agent_renames WHERE new_name = ? RETURNING old_name').pluck();
    for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
      for (const old of drop.all(current) as string[]) {
        if (seen.has(old.toLowerCase())) continue;
        seen.add(old.toLowerCase());
        if (this.getAgent(old) === null && this.options.heldElsewhere?.(old) !== true) queue.push(old);
      }
    }
  }

  // Clears the assignments naming `name` (the Agent is gone) and returns them. Run inside the caller's transaction.
  clearAssignments(name: string): AgentAssignment[] {
    const references = this.assignmentReferences(name);
    this.db.prepare('UPDATE agent_assignments SET agent = NULL WHERE agent = ? COLLATE NOCASE').run(name);
    return references;
  }

  assign(repository: string | null, workflowType: WorkflowType, agent: string): void {
    const name = this.getAgent(agent)?.name ?? agent;
    this.db
      .transaction(() => {
        if (repository === null) {
          this.db
            .prepare(
              `INSERT INTO agent_assignments (repository, workflow_type, agent) VALUES (NULL, ?, ?)
               ON CONFLICT (workflow_type) WHERE repository IS NULL DO UPDATE SET agent = excluded.agent`,
            )
            .run(workflowType, name);
        } else {
          this.db
            .prepare(
              `INSERT INTO agent_assignments (repository, workflow_type, agent) VALUES (?, ?, ?)
               ON CONFLICT (repository, workflow_type) WHERE repository IS NOT NULL DO UPDATE SET agent = excluded.agent`,
            )
            .run(repository, workflowType, name);
        }
      })
      .immediate();
  }

  clearRepositoryOverride(repository: string, workflowType: WorkflowType): void {
    this.db
      .transaction(() => {
        this.db
          .prepare('DELETE FROM agent_assignments WHERE repository = ? AND workflow_type = ?')
          .run(repository, workflowType);
      })
      .immediate();
  }

  getTemplate(workflowType: WorkflowType): OperationTemplate | null {
    const row = this.db.prepare('SELECT * FROM operation_templates WHERE workflow_type = ?').get(workflowType);
    return row === undefined ? null : toTemplate(row);
  }

  setTemplate(workflowType: WorkflowType, instructions: string | null): void {
    if (instructions === null) {
      this.db.prepare('DELETE FROM operation_templates WHERE workflow_type = ?').run(workflowType);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO operation_templates (workflow_type, instructions) VALUES (?, ?)
         ON CONFLICT (workflow_type) DO UPDATE SET instructions = excluded.instructions`,
      )
      .run(workflowType, instructions);
  }

  // An explicitly chosen Agent never falls back to assignments; an assignment naming a missing Agent counts as cleared.
  resolve(repository: string, workflowType: WorkflowType, chosenName: string | null = null): ResolvedAgent {
    return this.resolveWith((name) => this.findAgent(name), repository, workflowType, chosenName);
  }

  // `find` looks a name up in the active sources (following renames).
  resolveWith<T>(
    find: (name: string) => T | null,
    repository: string,
    workflowType: WorkflowType,
    chosenName: string | null = null,
  ): ResolvedAgent<T> {
    const template = this.getTemplate(workflowType);
    if (chosenName !== null) {
      const chosen = find(chosenName);
      return {
        agent: chosen,
        template,
        assignmentScope: 'override',
        missingAgent: chosen === null ? chosenName : null,
      };
    }
    const assigned = (row: { agent: string | null } | undefined, scope: 'repository' | 'default'): ResolvedAgent<T> => {
      const agent = row === undefined || row.agent === null ? null : find(row.agent);
      const blocked = row !== undefined && agent === null;
      return { agent, template, assignmentScope: blocked ? 'blocked' : scope, missingAgent: null };
    };
    const repositoryAssignment = this.db
      .prepare('SELECT agent FROM agent_assignments WHERE repository = ? AND workflow_type = ?')
      .get(repository, workflowType) as { agent: string | null } | undefined;
    if (repositoryAssignment !== undefined) return assigned(repositoryAssignment, 'repository');
    const defaultAssignment = this.db
      .prepare('SELECT agent FROM agent_assignments WHERE repository IS NULL AND workflow_type = ?')
      .get(workflowType) as { agent: string | null } | undefined;
    return assigned(defaultAssignment, 'default');
  }

  importLegacyPrompts(
    repository: string,
    prompts: Pick<Record<WorkflowType, string>, 'mr-watch' | 'jira-watch' | 'ticket-adhoc'>,
  ): 'imported' | 'already-imported' {
    return this.db
      .transaction(() => {
        const marker = `legacy_agent_prompts_imported:${repository}`;
        if (this.db.prepare('SELECT 1 FROM meta WHERE key = ?').get(marker)) return 'already-imported';

        const workflows = Object.keys(legacyNames) as (keyof typeof legacyNames)[];
        const conflicts = workflows.filter((workflow) =>
          this.db
            .prepare('SELECT 1 FROM agent_assignments WHERE repository = ? AND workflow_type = ?')
            .get(repository, workflow),
        );
        if (conflicts.length > 0) {
          throw new Error(
            `Cannot import legacy prompts for Repository "${repository}": existing assignments for ${conflicts.join(', ')}`,
          );
        }

        const now = Date.now();
        const taken = new Set(this.listAgents().map((agent) => agent.name.toLowerCase()));
        for (const workflowType of workflows) {
          const name = uniqueAgentName(normalizeAgentName(`${repository} / ${legacyNames[workflowType]}`), taken);
          taken.add(name.toLowerCase());
          this.db
            .prepare('INSERT INTO agents (name, instructions, created_at, updated_at) VALUES (?, ?, ?, ?)')
            .run(name, prompts[workflowType], now, now);
          this.db
            .prepare('INSERT INTO agent_assignments (repository, workflow_type, agent) VALUES (?, ?, ?)')
            .run(repository, workflowType, name);
        }
        this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(marker, 'imported');
        return 'imported';
      })
      .immediate();
  }
}
