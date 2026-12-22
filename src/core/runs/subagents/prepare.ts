import fs from 'node:fs';
import { agentDescription } from '../../agents/agentName';
import type { ProviderName } from '../../domain/types';
import { buildClaude } from './claude';
import { buildOpenCode, opencodeMajor } from './opencode';
import { buildPi } from './pi';
import { effectivePolicy } from './policy';
import type { PrepareSubAgentsInput, PreparedSubAgents, SubAgentMode, SubAgentSpec } from './types';
import type { ResolvedSubAgent } from './adapters';

const VALID_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// One flag per provider and mode: `false` is the documented "no sub-agents" limitation (AC39). The Run still starts;
// the launcher logs the reason. Flip a flag (and add an adapter case) once a per-process mechanism is proven.
//
// Evidence (docs/investigations/111-provider-subagents.md): claude-code --agents verified locally, ACP `_meta` is an
// UNVERIFIED assumption (spike 3); pi is our own extension; opencode needs `--standalone`, which `opencode acp` does
// not accept, so Chats are limited; Copilot and Codex have no documented per-process mechanism and neither CLI is
// installed here (spikes 1 and 2 are open).
// `interactiveUnverified`: Automator does it, but the provider side is an unverified assumption, so Settings says so.
export const SUB_AGENT_SUPPORT: Record<
  ProviderName,
  { oneShot: boolean; interactive: boolean; interactiveUnverified?: boolean; reason: string }
> = {
  'claude-code': { oneShot: true, interactive: true, interactiveUnverified: true, reason: '' },
  pi: { oneShot: true, interactive: true, reason: '' },
  opencode: {
    oneShot: true,
    interactive: false,
    reason:
      'Interactive Chats use "opencode acp", which cannot start a private server (no --standalone), so a per-process agent folder is not honoured',
  },
  copilot: {
    oneShot: false,
    interactive: false,
    reason:
      'Copilot has no per-process way to add agents (only ~/.copilot/agents and the Repository .github/agents, which Automator never writes)',
  },
  codex: {
    oneShot: false,
    interactive: false,
    reason:
      'Codex has no documented per-process way to add agents (only ~/.codex/agents and the Repository .codex/agents, which Automator never writes)',
  },
};

const LABELS: Record<ProviderName, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  copilot: 'Copilot',
  opencode: 'opencode',
  pi: 'pi',
};

const supported = (provider: ProviderName, mode: SubAgentMode): boolean =>
  mode === 'one-shot' ? SUB_AGENT_SUPPORT[provider].oneShot : SUB_AGENT_SUPPORT[provider].interactive;

const empty = (base: Omit<PreparedSubAgents, 'cleanup'>, cleanup: () => void): PreparedSubAgents => ({
  ...base,
  cleanup,
});

// Materializes the sub-agents of one Run or one session process for its provider, in a per-process way: CLI flags,
// env pointing at `input.dir`, or ACP `_meta`. Nothing is written outside `input.dir`; the provider's own folders,
// its auth and the Repository are never touched. Never throws: a failure becomes a warning and the process starts
// without sub-agents.
export function prepareSubAgents(input: PrepareSubAgentsInput): PreparedSubAgents {
  const { provider, mode, dir } = input;
  const label = LABELS[provider];
  const cleanup = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // A leftover is swept at the next startup.
    }
  };
  const base: Omit<PreparedSubAgents, 'cleanup'> = {
    provider,
    args: [],
    leadingArgs: [],
    env: {},
    warnings: [],
    notes: [],
    exposed: [],
    withheld: [],
  };

  // Candidates: valid unique names, not the Run's own agent (AC40).
  const candidates: SubAgentSpec[] = [];
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const agent of input.agents) {
    const key = agent.name.toLowerCase();
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  for (const agent of input.agents) {
    const key = agent.name.toLowerCase();
    if (input.runAgent !== undefined && input.runAgent !== null && input.runAgent.name.toLowerCase() === key) {
      base.withheld.push({ name: agent.name, reason: 'it is the Run agent itself' });
    } else if (!VALID_NAME.test(agent.name)) {
      base.withheld.push({ name: agent.name, reason: 'its name is not a valid agent name' });
    } else if (duplicates.has(key)) {
      base.withheld.push({ name: agent.name, reason: 'another agent has the same name' });
    } else candidates.push(agent);
  }
  if (candidates.length === 0) return empty(base, cleanup);

  const major = provider === 'opencode' ? opencodeMajor(input.providerVersion) : null;
  if (!supported(provider, mode) || (major !== null && major < 2)) {
    const reason =
      major !== null && major < 2 && supported(provider, mode)
        ? `only opencode v2 is supported (found ${input.providerVersion})`
        : SUB_AGENT_SUPPORT[provider].reason;
    for (const agent of candidates) base.withheld.push({ name: agent.name, reason: `${label}: no sub-agents` });
    base.notes.push(
      `${label}: no sub-agents are available in this ${mode === 'one-shot' ? 'Run' : 'Chat'}. ${reason}.`,
    );
    return empty(base, cleanup);
  }

  const resolved: ResolvedSubAgent[] = [];
  for (const agent of candidates) {
    const policy = effectivePolicy(agent, input.runAgent, input.denyTools);
    if (!policy.allowAll && policy.allowed.length === 0) {
      base.withheld.push({
        name: agent.name,
        reason: 'its tool policy and the Run agent policy leave no tool in common',
      });
      continue;
    }
    resolved.push({
      name: agent.name,
      description: agentDescription(agent.name, agent.description),
      instructions: agent.instructions,
      policy,
    });
  }
  if (resolved.length === 0) return empty(base, cleanup);

  try {
    const built =
      provider === 'claude-code'
        ? buildClaude(input, resolved)
        : provider === 'pi'
          ? buildPi(input, resolved)
          : buildOpenCode(input, resolved);
    return {
      ...base,
      ...built,
      exposed: resolved.map((agent) => agent.name),
      warnings: built.warnings,
      cleanup,
    };
  } catch (error) {
    cleanup();
    base.warnings.push(
      `${provider}: sub-agents could not be prepared (${error instanceof Error ? error.message : String(error)}); the ${mode === 'one-shot' ? 'Run' : 'Chat'} starts without them.`,
    );
    for (const agent of resolved) base.withheld.push({ name: agent.name, reason: 'preparation failed' });
    return empty(base, cleanup);
  }
}
