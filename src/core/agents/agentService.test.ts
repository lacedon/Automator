import { afterEach, describe, expect, test } from 'vitest';
import type { Agent, WorkflowType } from '../domain/types';
import { insertWatch, tempDb } from '../../../test/helpers/db';
import { AgentService, type AgentInput } from './agentService';

const cleanups: (() => void)[] = [];

function setup(options?: ConstructorParameters<typeof AgentService>[1]) {
  const { db, cleanup } = tempDb();
  cleanups.push(cleanup);
  const agents = new AgentService(db, options);
  const create = (name: string, extra: Partial<AgentInput> = {}): Agent => {
    const result = agents.createAgent({ name, instructions: `Instructions of ${name}.`, ...extra });
    if (!result.ok) throw new Error(`create ${name} failed: ${JSON.stringify(result.error)}`);
    return result.value;
  };
  const rename = (from: string, to: string) => agents.updateAgent(from, { name: to, instructions: 'x' });
  return { db, agents, create, rename };
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('AgentService', () => {
  test('stores per-Agent tool permissions, defaulting to allow all', () => {
    const { agents, create } = setup();
    const agent = create('Reviewer');
    expect(agent).toMatchObject({ allowAllTools: true, allowedTools: [], blockedTools: [], description: '' });
    expect(
      agents.updateAgent(agent.name, {
        name: 'Reviewer',
        instructions: 'Review carefully.',
        description: 'Reviews',
        allowAllTools: false,
        allowedTools: ['shell(git status)'],
        blockedTools: ['shell(git push)'],
      }),
    ).toMatchObject({
      ok: true,
      value: {
        description: 'Reviews',
        allowAllTools: false,
        allowedTools: ['shell(git status)'],
        blockedTools: ['shell(git push)'],
      },
    });
  });

  test('creates, lists, reads (case-insensitively) and updates Agent profiles', () => {
    const { agents, create } = setup();
    const agent = create('Reviewer');
    expect(agents.getAgent('reviewer')).toEqual(agent);
    expect(agents.listAgents()).toContainEqual(agent);
    expect(agents.updateAgent('Reviewer', { name: 'Reviewer', instructions: 'Review thoroughly.' })).toMatchObject({
      ok: true,
      value: { id: agent.id, name: 'Reviewer', instructions: 'Review thoroughly.' },
    });
    expect(agents.updateAgent('Missing', { name: 'Missing', instructions: '' })).toEqual({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
    expect(agents.getAgent('nobody')).toBeNull();
  });

  test('rejects invalid names and case-insensitive duplicates with NAME_TAKEN (AC23)', () => {
    const { agents, create, rename } = setup();
    create('Reviewer');
    create('planner');
    expect(agents.createAgent({ name: 'reviewer', instructions: '' })).toEqual({
      ok: false,
      error: { code: 'NAME_TAKEN', name: 'reviewer' },
    });
    expect(rename('planner', 'REVIEWER')).toEqual({ ok: false, error: { code: 'NAME_TAKEN', name: 'REVIEWER' } });
    expect(agents.createAgent({ name: 'has space', instructions: '' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', field: 'name' },
    });
    // Changing only the case of its own name is a plain update.
    expect(rename('planner', 'Planner')).toMatchObject({ ok: true, value: { name: 'Planner' } });
  });

  test('lists every assignment that references an Agent', () => {
    const { agents, create } = setup();
    const agent = create('Reviewer');
    const workflowType = 'mr-watch' satisfies WorkflowType;
    agents.assign(null, workflowType, agent.name);
    agents.assign('pages', workflowType, agent.name);

    expect(agents.assignmentReferences('reviewer')).toEqual([
      { repository: null, workflowType, agent: 'Reviewer' },
      { repository: 'pages', workflowType, agent: 'Reviewer' },
    ]);
  });

  test('resolves a repository assignment before the installation default', () => {
    const { agents, create } = setup();
    const workflowType = 'mr-watch' satisfies WorkflowType;
    const defaultAgent = agents.resolve('pages', workflowType).agent!;
    const repositoryAgent = create('pagesReviewer');
    agents.assign('pages', workflowType, repositoryAgent.name);

    expect(agents.resolve('pages', workflowType)).toMatchObject({
      agent: repositoryAgent,
      assignmentScope: 'repository',
    });
    expect(agents.resolve('other', workflowType)).toMatchObject({ agent: defaultAgent, assignmentScope: 'default' });
  });

  test('an explicitly chosen Agent wins; an unknown chosen Agent never falls back to assignments (AC12)', () => {
    const { agents, create } = setup();
    const chosen = create('chosen');
    expect(agents.resolve('pages', 'mr-watch', 'CHOSEN')).toMatchObject({
      agent: chosen,
      assignmentScope: 'override',
      missingAgent: null,
    });
    expect(agents.resolve('pages', 'mr-watch', 'ghost')).toMatchObject({
      agent: null,
      assignmentScope: 'override',
      missingAgent: 'ghost',
    });
  });

  test('treats an assignment naming a missing Agent like a cleared assignment (AC12)', () => {
    const { agents, db } = setup();
    db.prepare(
      "INSERT INTO agent_assignments (repository, workflow_type, agent) VALUES ('pages', 'jira-watch', 'ghost')",
    ).run();
    expect(agents.resolve('pages', 'jira-watch')).toMatchObject({ agent: null, assignmentScope: 'blocked' });
  });

  test('treats a repository assignment with a null Agent as blocked instead of falling back', () => {
    const { agents, db } = setup();
    const workflowType = 'mr-watch' satisfies WorkflowType;
    db.prepare('INSERT INTO agent_assignments (repository, workflow_type, agent) VALUES (?, ?, NULL)').run(
      'pages',
      workflowType,
    );

    expect(agents.resolve('pages', workflowType)).toMatchObject({ agent: null, assignmentScope: 'blocked' });
  });

  test('clears a repository override to restore installation-default fallback', () => {
    const { agents, create } = setup();
    const workflowType = 'mr-watch' satisfies WorkflowType;
    const defaultAgent = agents.resolve('pages', workflowType).agent!;
    agents.assign('pages', workflowType, create('pagesReviewer').name);
    agents.clearRepositoryOverride('pages', workflowType);

    expect(agents.resolve('pages', workflowType)).toMatchObject({ agent: defaultAgent, assignmentScope: 'default' });
  });

  test('deletes an Agent while preserving all referencing assignment slots as blocked', () => {
    const { agents } = setup();
    const workflowType = 'mr-watch' satisfies WorkflowType;
    const agent = agents.resolve('x', workflowType).agent!;
    agents.assign('pages', workflowType, agent.name);

    expect(agents.deleteAgent(agent.name)).toEqual([
      { repository: null, workflowType, agent: agent.name },
      { repository: 'pages', workflowType, agent: agent.name },
    ]);
    expect(agents.resolve('pages', workflowType)).toMatchObject({ agent: null, assignmentScope: 'blocked' });
    expect(agents.resolve('other', workflowType)).toMatchObject({ agent: null, assignmentScope: 'blocked' });
    expect(agents.deleteAgent(agent.name)).toBeNull();
  });

  test('delete keeps references whose name is still held by another source (AC26)', () => {
    const held = new Set<string>();
    const { agents, create } = setup({ heldElsewhere: (name) => held.has(name.toLowerCase()) });
    const agent = create('shared');
    agents.assign('pages', 'mr-watch', 'shared');
    held.add('shared');

    expect(agents.deleteAgent('shared')).toEqual([]);
    expect(agents.listAssignments()).toContainEqual({
      repository: 'pages',
      workflowType: 'mr-watch',
      agent: agent.name,
    });
    expect(agents.getAgent('shared')).toBeNull();
  });

  test('does not fall back to a non-empty default after deleting a repository Agent', () => {
    const { agents, create } = setup();
    const workflowType = 'mr-watch' satisfies WorkflowType;
    const defaultAgent = agents.resolve('pages', workflowType).agent!;
    agents.updateAgent(defaultAgent.name, { name: defaultAgent.name, instructions: 'Default instructions.' });
    const repositoryAgent = create('pagesReviewer');
    agents.assign('pages', workflowType, repositoryAgent.name);

    expect(agents.deleteAgent(repositoryAgent.name)).toEqual([
      { repository: 'pages', workflowType, agent: repositoryAgent.name },
    ]);
    expect(agents.resolve('pages', workflowType)).toMatchObject({ agent: null, assignmentScope: 'blocked' });
    expect(agents.resolve('other', workflowType)).toMatchObject({
      agent: { id: defaultAgent.id, instructions: 'Default instructions.' },
      assignmentScope: 'default',
    });
  });

  test('keeps operation templates optional and supports clearing them', () => {
    const { agents } = setup();
    const workflowType = 'ticket-adhoc' satisfies WorkflowType;

    expect(agents.getTemplate(workflowType)).toBeNull();
    agents.setTemplate(workflowType, 'Shared template.');
    expect(agents.getTemplate(workflowType)).toEqual({ workflowType, instructions: 'Shared template.' });
    agents.setTemplate(workflowType, null);
    expect(agents.getTemplate(workflowType)).toBeNull();
    expect(agents.resolve('pages', workflowType).template).toBeNull();
  });

  describe('renaming (AC24)', () => {
    function references(db: ReturnType<typeof setup>['db']) {
      const watch = insertWatch(db);
      db.prepare('UPDATE watches SET agent = ? WHERE id = ?').run('old', watch);
      const run = (status: string) =>
        Number(
          db
            .prepare(
              `INSERT INTO runs (watch_id, repository, status, trigger, priority, reason, model, queued_at, agent)
               VALUES (?, 'pages', ?, 'manual', 1, 'r', 'm', 1, 'old')`,
            )
            .run(status === 'queued' ? null : watch, status).lastInsertRowid,
        );
      const chat = Number(
        db
          .prepare(
            `INSERT INTO chat_sessions (mode, repository, provider, model, agent, created_at, last_activity_at)
             VALUES ('interactive', 'pages', 'copilot', 'm', 'old', 1, 1)`,
          )
          .run().lastInsertRowid,
      );
      return { watch, queued: run('queued'), running: run('running'), finished: run('finished'), chat };
    }

    test('updates watches, assignments, chat sessions and queued/running runs in one go, and records the alias', () => {
      const { db, agents, create, rename } = setup();
      create('old');
      agents.assign('pages', 'mr-watch', 'old');
      const ids = references(db);

      expect(rename('old', 'new')).toMatchObject({ ok: true, value: { name: 'new' } });

      const agentOf = (table: string, id: number) =>
        db.prepare(`SELECT agent FROM ${table} WHERE id = ?`).pluck().get(id);
      expect(agentOf('watches', ids.watch)).toBe('new');
      expect(agentOf('runs', ids.queued)).toBe('new');
      expect(agentOf('runs', ids.running)).toBe('new');
      expect(agentOf('runs', ids.finished)).toBe('old');
      expect(agentOf('chat_sessions', ids.chat)).toBe('new');
      expect(agents.listAssignments()).toContainEqual({ repository: 'pages', workflowType: 'mr-watch', agent: 'new' });
      expect(db.prepare("SELECT old_name, new_name FROM agent_renames WHERE old_name = 'old'").all()).toEqual([
        { old_name: 'old', new_name: 'new' },
      ]);
    });

    test('rolls back everything when a step fails', () => {
      const { db, agents, create, rename } = setup();
      create('old');
      const ids = references(db);
      db.exec('DROP TABLE agent_renames');

      expect(() => rename('old', 'new')).toThrow();
      expect(agents.getAgent('old')).not.toBeNull();
      expect(db.prepare('SELECT agent FROM watches WHERE id = ?').pluck().get(ids.watch)).toBe('old');
    });

    test('a case-only rename records no alias', () => {
      const { db, create, rename } = setup();
      create('old');
      rename('old', 'Old');
      expect(db.prepare("SELECT COUNT(*) FROM agent_renames WHERE old_name = 'old'").pluck().get()).toBe(0);
    });

    test('a name that no longer resolves follows the alias chain to the current Agent', () => {
      const { agents, create, rename } = setup();
      create('a');
      rename('a', 'b');
      rename('b', 'c');
      expect(agents.findAgent('a')?.name).toBe('c');
      expect(agents.findAgent('B')?.name).toBe('c');
      expect(agents.findAgent('c')?.name).toBe('c');
      expect(agents.findAgent('zzz')).toBeNull();
      expect(agents.resolve('pages', 'mr-watch', 'a').agent?.name).toBe('c');
    });

    test('a live Agent holding the old name wins over the alias', () => {
      const { agents, create, rename } = setup();
      create('a');
      rename('a', 'b');
      const reborn = create('a');
      expect(agents.findAgent('a')?.id).toBe(reborn.id);
    });

    test('an alias cycle terminates', () => {
      const { agents, create, rename, db } = setup();
      create('a');
      rename('a', 'b');
      agents.deleteAgent('b');
      db.prepare("INSERT INTO agent_renames (old_name, new_name, renamed_at) VALUES ('b', 'a', 1)").run();
      expect(agents.findAgent('a')).toBeNull();
      expect(agents.findAgent('b')).toBeNull();
    });

    test('an old name with several alias targets is ambiguous and resolves to nothing', () => {
      const { agents, create, rename } = setup();
      create('a');
      rename('a', 'x1');
      create('a');
      rename('a', 'x2');
      expect(agents.findAgent('a')).toBeNull();
      expect(agents.resolve('pages', 'mr-watch', 'a')).toMatchObject({ agent: null, missingAgent: 'a' });
      // Unambiguous names keep following their chain.
      expect(agents.findAgent('x1')?.name).toBe('x1');
    });

    test('renaming back and on again leaves every earlier name resolvable (loop ending in a live agent)', () => {
      const { agents, create, rename } = setup();
      create('a');
      rename('a', 'b');
      rename('b', 'a');
      rename('a', 'c');
      expect(agents.findAgent('b')?.name).toBe('c');
      // Starting at the doubly-used name stays fail-closed.
      expect(agents.findAgent('a')).toBeNull();
    });

    test('the seeded duplicate Default agents leave no alias, so only a real rename is followed', () => {
      const { agents, rename, db } = setup();
      // A fresh database seeds several Agents called Default; the migration renamed the later ones.
      expect(agents.listAgents().map((a) => a.name)).toEqual([
        'Default',
        'Default-2',
        'Default-3',
        'Default-4',
        'Default-5',
      ]);
      expect(db.prepare('SELECT COUNT(*) FROM agent_renames').pluck().get()).toBe(0);
      expect(rename('Default', 'main').ok).toBe(true);
      expect(agents.findAgent('Default')?.name).toBe('main');
      expect(agents.findAgent('main')?.name).toBe('main');
    });

    test('keeps references when the old name is still held by another source (rename)', () => {
      const { agents, db, create } = setup({ heldElsewhere: (name) => name === 'old' });
      create('old');
      agents.assign('pages', 'mr-watch', 'old');
      expect(agents.updateAgent('old', { name: 'new', instructions: 'x' }).ok).toBe(true);
      expect(agents.listAssignments().find((a) => a.repository === 'pages')?.agent).toBe('old');
      expect(db.prepare('SELECT COUNT(*) FROM agent_renames WHERE old_name = ?').pluck().get('old')).toBe(0);
    });
  });

  test('imports legacy prompts once with repository-specific profiles with valid names (AC38)', () => {
    const { agents } = setup();
    const prompts = {
      'mr-watch': 'Review merge requests.',
      'jira-watch': 'Review Jira tickets.',
      'ticket-adhoc': 'Handle a Ticket.',
    };

    expect(agents.importLegacyPrompts('pages', prompts)).toBe('imported');
    expect(agents.importLegacyPrompts('pages', prompts)).toBe('already-imported');
    expect(agents.listAssignments().filter((assignment) => assignment.repository === 'pages')).toEqual([
      { repository: 'pages', workflowType: 'mr-watch', agent: 'pages-mrWatch' },
      { repository: 'pages', workflowType: 'jira-watch', agent: 'pages-jiraWatch' },
      { repository: 'pages', workflowType: 'ticket-adhoc', agent: 'pages-ticketAd-hoc' },
    ]);
    expect(
      agents
        .listAgents()
        .slice(-3)
        .map((agent) => agent.name),
    ).toEqual(['pages-mrWatch', 'pages-jiraWatch', 'pages-ticketAd-hoc']);
    expect(agents.resolve('pages', 'mr-watch').agent?.instructions).toBe('Review merge requests.');
  });

  test('legacy import avoids names already taken by other Agents', () => {
    const { agents, create } = setup();
    create('pages-mrWatch');
    agents.importLegacyPrompts('pages', { 'mr-watch': 'a', 'jira-watch': 'b', 'ticket-adhoc': 'c' });
    expect(agents.resolve('pages', 'mr-watch').agent?.name).toBe('pages-mrWatch-2');
  });

  test('rejects legacy prompt conflicts without partially creating profiles', () => {
    const { agents } = setup();
    const originalAgents = agents.listAgents();
    const workflowType = 'jira-watch' satisfies WorkflowType;
    agents.assign('pages', workflowType, originalAgents[0]!.name);

    expect(() =>
      agents.importLegacyPrompts('pages', {
        'mr-watch': 'Review merge requests.',
        'jira-watch': 'Review Jira tickets.',
        'ticket-adhoc': 'Handle a Ticket.',
      }),
    ).toThrow(/pages.*jira-watch/i);
    expect(agents.listAgents()).toEqual(originalAgents);
    expect(agents.listAssignments().filter((assignment) => assignment.repository === 'pages')).toEqual([
      { repository: 'pages', workflowType, agent: originalAgents[0]!.name },
    ]);
  });
});
