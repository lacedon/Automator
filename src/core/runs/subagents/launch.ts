import fs from 'node:fs';
import type { Env, Secrets } from '../../config/load';
import type { ProviderName } from '../../domain/types';
import { probeOpenCodeVersion } from './opencode';
import { prepareSubAgents } from './prepare';
import type { PreparedSubAgents, SubAgentLaunch, SubAgentMode } from './types';

// Shared by one-shot launchers and session drivers: prepares the sub-agents of a launch, appends every warning and
// note to the Run / session log (AC41), tells the caller, and returns the prepared pieces. `subAgents` undefined
// returns null and leaves the launcher exactly as it was.
export function startSubAgents(
  launch: SubAgentLaunch | undefined,
  context: {
    provider: ProviderName;
    mode: SubAgentMode;
    logPath: string;
    denyTools: string[];
    model: string;
    bin: string;
    env: Env;
    secrets: Secrets;
  },
): PreparedSubAgents | null {
  if (launch === undefined || launch.agents.length === 0) return null;
  const providerVersion =
    launch.providerVersion ??
    (context.provider === 'opencode'
      ? (probeOpenCodeVersion(context.bin, context.env, context.secrets) ?? undefined)
      : undefined);
  const prepared = prepareSubAgents({
    provider: context.provider,
    mode: context.mode,
    dir: launch.dir,
    agents: launch.agents,
    runAgent: launch.runAgent ?? null,
    denyTools: context.denyTools,
    model: context.model,
    piBin: context.bin,
    ...(providerVersion === undefined ? {} : { providerVersion }),
  });
  const lines = [
    ...prepared.warnings.map((warning) => `[automator] WARNING: ${warning}`),
    ...prepared.notes.map((note) => `[automator] NOTE: ${note}`),
    ...(prepared.exposed.length > 0 ? [`[automator] Sub-agents exposed: ${prepared.exposed.join(', ')}`] : []),
  ];
  if (lines.length > 0) {
    try {
      fs.appendFileSync(context.logPath, `${lines.join('\n')}\n`);
    } catch {
      // A log problem must never change the outcome.
    }
  }
  try {
    launch.onPrepared?.({
      provider: prepared.provider,
      warnings: prepared.warnings,
      notes: prepared.notes,
      exposed: prepared.exposed,
      withheld: prepared.withheld,
    });
  } catch {
    // Same: a caller's callback must not break the launch.
  }
  return prepared;
}
