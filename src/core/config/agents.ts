import type { Config } from './schema';

export type AgentsConfig = Config['agents'];

// The resolved `agents` section: `dir` is absolute (`~` expanded, relative paths resolved against configDir).
export function agentsConfig(config: Config): AgentsConfig {
  return config.agents;
}
