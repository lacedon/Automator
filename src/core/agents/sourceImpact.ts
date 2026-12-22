import type { AgentsConfig } from '../config/agents';
import type { Database } from '../db/open';
import { AgentRegistry } from './agentRegistry';

export type AgentSourceImpact = { automations: number; assignments: number; chats: number };

// What changing the `agents` config section would break: the open Automations, assignments and open Chats that name an
// Agent which resolves today but would not under `proposed`. References that already fail are not counted.
export function agentSourceImpact(
  core: { db: Database; agents: AgentRegistry },
  proposed: AgentsConfig,
): AgentSourceImpact {
  const { db, agents } = core;
  const next = new AgentRegistry({ db, agentsConfig: () => proposed });
  const names = (sql: string) => (db.prepare(sql).all() as { agent: string }[]).map((row) => row.agent);
  const lost = (list: string[]): number => {
    const verdicts = new Map<string, boolean>();
    for (const name of list) {
      if (!verdicts.has(name)) verdicts.set(name, agents.find(name) !== null && next.find(name) === null);
    }
    return list.filter((name) => verdicts.get(name)).length;
  };
  return {
    automations: lost(names("SELECT agent FROM watches WHERE agent IS NOT NULL AND state <> 'closed'")),
    assignments: lost(names('SELECT agent FROM agent_assignments WHERE agent IS NOT NULL')),
    chats: lost(names('SELECT agent FROM chat_sessions WHERE agent IS NOT NULL AND closed_at IS NULL')),
  };
}
