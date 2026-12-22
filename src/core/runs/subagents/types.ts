import type { ProviderName } from '../../domain/types';

// Plain input of the sub-agent materializer. It knows nothing about the agent registry: the caller (the Run
// executor / session manager) maps registry agents (DB and file agents alike) onto this shape.
export type AgentToolPolicy = { allowAllTools: boolean; allowedTools: string[]; blockedTools: string[] };
export type SubAgentSpec = AgentToolPolicy & { name: string; description: string; instructions: string };
export type RunAgentSpec = AgentToolPolicy & { name: string };

export type EffectivePolicy = { allowAll: boolean; allowed: string[]; blocked: string[] };

export type SubAgentMode = 'one-shot' | 'interactive';

// The optional field launchers and session drivers accept (`subAgents`). Undefined = no sub-agents, no change.
export type SubAgentLaunch = {
  agents: SubAgentSpec[];
  // The Run's own agent: never offered to itself, and its policy bounds every sub-agent (intersection).
  runAgent?: RunAgentSpec | null;
  // Materialization directory, unique per Run / session process (see runSubAgentsDir / chatSubAgentsDir).
  dir: string;
  // Installed provider CLI version when the caller knows it (opencode v1 and v2 differ); probed otherwise.
  providerVersion?: string;
  // Called once after preparation, so the caller can surface warnings (Settings, events). The launcher also
  // appends every warning and note to the Run / session log itself.
  onPrepared?: (report: SubAgentReport) => void;
};

export type SubAgentReport = {
  provider: ProviderName;
  warnings: string[];
  notes: string[];
  exposed: string[];
  withheld: { name: string; reason: string }[];
};

export type PrepareSubAgentsInput = {
  provider: ProviderName;
  mode: SubAgentMode;
  dir: string;
  agents: SubAgentSpec[];
  runAgent?: RunAgentSpec | null;
  // runs.denyTools of the effective config.
  denyTools: string[];
  // Parent model and CLI binary: pi sub-agents are child pi processes that inherit both.
  model?: string;
  piBin?: string;
  providerVersion?: string;
};

export type PreparedSubAgents = SubAgentReport & {
  // Appended to the provider argv (before a trailing prompt where the caller has one).
  args: string[];
  // Placed before the provider subcommand (opencode `--standalone`).
  leadingArgs: string[];
  // Merged into the provider process env.
  env: Record<string, string>;
  // Interactive claude-code: merged into ACP session/new (and session/load) `_meta`.
  sessionMeta?: Record<string, unknown>;
  // Removes the materialization dir. Idempotent, never throws.
  cleanup(): void;
};
