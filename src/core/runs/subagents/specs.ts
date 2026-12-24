import { agentDescription } from '../../agents/agentName';
import type { AgentRegistry, RegisteredAgent } from '../../agents/agentRegistry';
import type { Database } from '../../db/open';
import type { RunAgentSpec, SubAgentReport, SubAgentSpec } from './types';

// What a Run or a Chat turn hands over so its provider can delegate to the other Agents.
export type SubAgentSource = { agents: SubAgentSpec[]; runAgent: RunAgentSpec | null };

const policyOf = (agent: Pick<RegisteredAgent, 'allowAllTools' | 'allowedTools' | 'blockedTools'>) => ({
  allowAllTools: agent.allowAllTools,
  allowedTools: agent.allowedTools,
  blockedTools: agent.blockedTools,
});

// Every selectable Agent (valid, not shadowed, not a duplicate; DB and file sources alike) except the Run's own,
// which is never offered to itself (AC40). Returns undefined when nothing is left, so nothing is materialized.
export function subAgentSourceFor(
  registry: Pick<AgentRegistry, 'selectable'>,
  runAgent: RegisteredAgent | null,
): SubAgentSource | undefined {
  const own = runAgent?.name.toLowerCase() ?? null;
  const agents = registry
    .selectable()
    .filter((agent) => agent.name.toLowerCase() !== own)
    .map((agent): SubAgentSpec => ({
      name: agent.name,
      // AC30
      description: agentDescription(agent.name, agent.description),
      instructions: agent.instructions,
      ...policyOf(agent),
    }));
  if (agents.length === 0) return undefined;
  return { agents, runAgent: runAgent === null ? null : { name: runAgent.name, ...policyOf(runAgent) } };
}

// Keeps the latest report of a Run so Run detail and Settings can show its warnings after the process is gone.
export function recordSubAgentReport(db: Database, runId: number, report: SubAgentReport): void {
  try {
    db.prepare('UPDATE runs SET sub_agents_json = ? WHERE id = ?').run(JSON.stringify(report), runId);
  } catch {
    // Recording is best effort: it must never change how the Run goes.
  }
}
