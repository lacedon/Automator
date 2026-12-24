import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasPattern, type Adapter } from './adapters';

// pi has no native sub-agents. Automator's own extension (piSubagentExtension.mjs, loaded with `-e`) registers an
// `automator_subagent` tool that reads a per-run manifest (path in AUTOMATOR_SUBAGENTS, not credential-like) and runs
// each sub-agent as a child `pi` with `--no-extensions` (depth 1 by construction), `--append-system-prompt <file>`,
// `--tools` / `--exclude-tools`. Flags verified present in `pi --help` 1.10.0; the extension API calls
// (registerTool) mirror the existing chat extension. Auth is inherited from the parent environment, unchanged.
export function piSubagentExtensionPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'piSubagentExtension.mjs');
}

// Built-in pi tool names (pi --help). Others (extension or MCP tools) may exist, so only the allow list warns.
const PI_TOOLS = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']);

export const buildPi: Adapter = (input, agents) => {
  const warnings: string[] = [];
  const promptsDir = path.join(input.dir, 'prompts');
  fs.mkdirSync(promptsDir, { recursive: true });
  const manifestAgents = agents.map((agent) => {
    const { allowAll, allowed, blocked } = agent.policy;
    for (const tool of allowed) {
      if (!PI_TOOLS.has(tool) && !tool.includes('*') && !tool.startsWith('mcp__')) {
        warnings.push(
          `Sub-agent "${agent.name}": pi has no built-in tool named "${tool}" in its allow list, so the sub-agent will not get it.`,
        );
      }
    }
    for (const tool of blocked) {
      if (hasPattern(tool)) {
        warnings.push(
          `Sub-agent "${agent.name}": pi cannot enforce blocked tool rule "${tool}" per argument; it is passed as a tool name and matches nothing.`,
        );
      }
    }
    // In their own folder so an agent named `manifest.json` cannot overwrite the manifest.
    const promptFile = path.join(promptsDir, `${agent.name}.md`);
    fs.writeFileSync(promptFile, agent.instructions, { mode: 0o600 });
    return {
      name: agent.name,
      description: agent.description,
      promptFile,
      tools: allowAll ? null : allowed,
      excludeTools: blocked,
    };
  });
  const manifestPath = path.join(input.dir, 'manifest.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ bin: input.piBin ?? 'pi', model: input.model ?? null, agents: manifestAgents }, null, 2),
    { mode: 0o600 },
  );
  return {
    args: ['-e', piSubagentExtensionPath()],
    leadingArgs: [],
    env: { AUTOMATOR_SUBAGENTS: manifestPath },
    warnings,
  };
};
