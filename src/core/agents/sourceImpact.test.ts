import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { insertWatch, tempDb } from '../../../test/helpers/db';
import type { AgentsConfig } from '../config/agents';
import { AgentRegistry } from './agentRegistry';
import { agentSourceImpact } from './sourceImpact';

const cleanups: (() => void)[] = [];
let root: string;
let dir: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-impact-')));
  dir = path.join(root, 'agents');
  fs.mkdirSync(dir);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(initial: AgentsConfig['source']) {
  const t = tempDb();
  cleanups.push(t.cleanup);
  const config: AgentsConfig = { source: initial, dir, saveTo: 'db' };
  const agents = new AgentRegistry({ db: t.db, agentsConfig: () => config });
  t.db.prepare('DELETE FROM agent_assignments').run();
  t.db.prepare('DELETE FROM agents').run();
  const dbAgent = (name: string) => {
    const previous = config.source;
    config.source = 'db';
    agents.create({ name, instructions: 'x' });
    config.source = previous;
  };
  const watch = (agent: string | null, state = 'active') => {
    const id = insertWatch(t.db, { state: state as 'active' });
    t.db.prepare('UPDATE watches SET agent = ? WHERE id = ?').run(agent, id);
  };
  const chat = (agent: string | null, closed = false) =>
    t.db
      .prepare(
        `INSERT INTO chat_sessions (mode, repository, provider, model, agent, created_at, last_activity_at, closed_at)
         VALUES ('interactive', 'pages', 'claude-code', 'm', ?, 1, 1, ?)`,
      )
      .run(agent, closed ? 2 : null);
  const file = (name: string) => fs.writeFileSync(path.join(dir, `${name}.md`), `---\nname: ${name}\n---\nBody\n`);
  return { db: t.db, agents, dbAgent, watch, chat, file };
}

test('counts Automations, assignments and open Chats whose Agent the new source no longer holds (AC34)', () => {
  const s = setup('db');
  s.dbAgent('alpha');
  s.dbAgent('beta');
  s.watch('alpha');
  s.watch('ALPHA', 'paused');
  s.watch('beta');
  s.watch('alpha', 'closed');
  s.watch(null);
  s.agents.assign(null, 'mr-watch', 'alpha');
  s.agents.assign('pages', 'jira-watch', 'beta');
  s.chat('alpha');
  s.chat('alpha', true);
  s.chat(null);

  expect(agentSourceImpact(s, { source: 'files', dir, saveTo: 'db' })).toEqual({
    automations: 3,
    assignments: 2,
    chats: 1,
  });
});

test('a reference another source still holds does not count, and an unchanged source affects nothing', () => {
  const s = setup('db');
  s.dbAgent('alpha');
  s.dbAgent('beta');
  s.file('alpha');
  s.watch('alpha');
  s.watch('beta');
  s.agents.assign(null, 'mr-watch', 'alpha');

  expect(agentSourceImpact(s, { source: 'files', dir, saveTo: 'db' })).toEqual({
    automations: 1,
    assignments: 0,
    chats: 0,
  });
  expect(agentSourceImpact(s, { source: 'both', dir, saveTo: 'db' })).toEqual({
    automations: 0,
    assignments: 0,
    chats: 0,
  });
  expect(agentSourceImpact(s, { source: 'db', dir: path.join(root, 'elsewhere'), saveTo: 'file' })).toEqual({
    automations: 0,
    assignments: 0,
    chats: 0,
  });
});

test('switching from files to db drops the references only files held, and ignores references that already failed', () => {
  const s = setup('files');
  s.file('filey');
  s.watch('filey');
  s.watch('ghost');
  s.chat('filey');

  expect(agentSourceImpact(s, { source: 'db', dir, saveTo: 'db' })).toEqual({
    automations: 1,
    assignments: 0,
    chats: 1,
  });
});
