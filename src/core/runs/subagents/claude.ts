import fs from 'node:fs';
import path from 'node:path';
import { hasPattern, type Adapter, type ResolvedSubAgent } from './adapters';

// Claude Code: `--agents <file.json>` (one-shot, verified present in `claude --help` 2.1.345) or ACP session/new
// `_meta.claudeCode.options.agents` (Chats). UNVERIFIED: that claude-agent-acp forwards that `_meta` option to the
// SDK (spike 3), that `--disallowedTools` of the main process binds sub-agent calls (spike 5; we put denyTools into
// each sub-agent's own disallowedTools instead), and the semantics of specifier patterns inside `tools`.
// Precedence (docs): --agents beats project and user agents of the same name. Depth: sub-agents cannot spawn
// sub-agents because `Agent` is in every disallowedTools and CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1.
const AGENT_TOOL = 'Agent';
const DEPTH_ENV = { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1' };

function entry(agent: ResolvedSubAgent, warnings: string[]): Record<string, unknown> {
  const { allowAll, allowed, blocked } = agent.policy;
  for (const tool of blocked) {
    if (hasPattern(tool)) {
      warnings.push(
        `Sub-agent "${agent.name}": claude-code cannot enforce blocked tool rule "${tool}" per argument; the whole tool is denied.`,
      );
    }
  }
  for (const tool of allowed) {
    if (hasPattern(tool)) {
      warnings.push(
        `Sub-agent "${agent.name}": claude-code is given allowed tool rule "${tool}" verbatim; whether it is enforced per argument is unverified.`,
      );
    }
  }
  return {
    description: agent.description,
    prompt: agent.instructions,
    ...(allowAll ? {} : { tools: allowed.filter((tool) => tool !== AGENT_TOOL) }),
    disallowedTools: [...blocked.filter((tool) => tool !== AGENT_TOOL), AGENT_TOOL],
  };
}

export const buildClaude: Adapter = (input, agents) => {
  const warnings: string[] = [];
  const map = Object.fromEntries(agents.map((agent) => [agent.name, entry(agent, warnings)]));
  if (input.mode === 'interactive') {
    return {
      args: [],
      leadingArgs: [],
      env: { ...DEPTH_ENV },
      warnings,
      sessionMeta: { claudeCode: { options: { agents: map } } },
    };
  }
  fs.mkdirSync(input.dir, { recursive: true });
  const file = path.join(input.dir, 'agents.json');
  fs.writeFileSync(file, JSON.stringify(map, null, 2), { mode: 0o600 });
  return { args: ['--agents', file], leadingArgs: [], env: { ...DEPTH_ENV }, warnings };
};
