import type { EffectivePolicy, PrepareSubAgentsInput, PreparedSubAgents } from './types';

export type ResolvedSubAgent = { name: string; description: string; instructions: string; policy: EffectivePolicy };

// What a per-provider adapter returns; prepareSubAgents adds exposed/withheld/cleanup.
export type AdapterOutput = Pick<PreparedSubAgents, 'args' | 'leadingArgs' | 'env' | 'warnings'> & {
  sessionMeta?: Record<string, unknown>;
};

export type Adapter = (input: PrepareSubAgentsInput, agents: ResolvedSubAgent[]) => AdapterOutput;

export const hasPattern = (tool: string): boolean => tool.includes('(');
