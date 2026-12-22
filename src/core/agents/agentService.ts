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

export type AgentServiceOptions = {
  // True when an Agent of this name is still held by another source, so references to it survive a delete.
  heldElsewhere?: (name: string) => boolean;
};

export type ResolvedAgent = {
  agent: Agent | null;
  template: OperationTemplate | null;
  assignmentScope: 'override' | 'repository' | 'default' | 'blocked';
  // The explicitly chosen name when no Agent holds it (nor any alias of it); the caller fails the Run.
  missingAgent: string | null;
};

// References are by name (case-insensitive). Only DB Agents exist today.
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
    const live = this.getAgent(name);
    if (live !== null) return live;
    const seen = new Set([name.toLowerCase()]);
    let current = name;
    for (;;) {
      const next = this.db
        .prepare('SELECT new_name FROM agent_renames WHERE old_name = ? ORDER BY id DESC LIMIT 1')
        .pluck()
        .get(current) as string | undefined;
      if (next === undefined || seen.has(next.toLowerCase())) return null;
      seen.add(next.toLowerCase());
      const agent = this.getAgent(next);
      if (agent !== null) return agent;
      current = next;
    }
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
        if (input.name !== current.name) this.moveReferences(current.name, input.name);
        return ok(toAgent(row));
      })
      .immediate();
  }

  private moveReferences(from: string, to: string): void {
    const move = (table: string, extra = ''): void => {
      this.db.prepare(`UPDATE ${table} SET agent = ? WHERE agent = ? COLLATE NOCASE${extra}`).run(to, from);
    };
    move('watches');
    move('agent_assignments');
    move('chat_sessions');
    move('runs', " AND status IN ('queued', 'running')");
    if (from.toLowerCase() !== to.toLowerCase()) {
      this.db
        .prepare('INSERT INTO agent_renames (old_name, new_name, renamed_at) VALUES (?, ?, ?)')
        .run(from, to, Date.now());
    }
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
        const references = this.assignmentReferences(agent.name);
        this.db.prepare('UPDATE agent_assignments SET agent = NULL WHERE agent = ? COLLATE NOCASE').run(agent.name);
        return references;
      })
      .immediate();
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
    const template = this.getTemplate(workflowType);
    if (chosenName !== null) {
      const chosen = this.findAgent(chosenName);
      return {
        agent: chosen,
        template,
        assignmentScope: 'override',
        missingAgent: chosen === null ? chosenName : null,
      };
    }
    const assigned = (row: { agent: string | null } | undefined, scope: 'repository' | 'default'): ResolvedAgent => {
      const agent = row === undefined || row.agent === null ? null : this.findAgent(row.agent);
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
