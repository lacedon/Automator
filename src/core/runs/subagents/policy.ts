import type { AgentToolPolicy, EffectivePolicy } from './types';

const unique = (items: string[]): string[] => [...new Set(items)];

// AC41/AC44: the sub-agent can never have more than the Run's agent has. Allow = intersection (allow-all is the
// identity), block = union with runs.denyTools. A blocked name is also dropped from the allow list, so a deny
// always wins. Names are compared verbatim, like everywhere else.
export function effectivePolicy(
  sub: AgentToolPolicy,
  runAgent: AgentToolPolicy | null | undefined,
  denyTools: string[],
): EffectivePolicy {
  const blocked = unique([...sub.blockedTools, ...(runAgent?.blockedTools ?? []), ...denyTools]);
  const runAllowAll = runAgent?.allowAllTools ?? true;
  let allowAll = sub.allowAllTools && runAllowAll;
  let allowed: string[] = [];
  if (!allowAll) {
    if (sub.allowAllTools) allowed = runAgent?.allowedTools ?? [];
    else if (runAllowAll) allowed = sub.allowedTools;
    else allowed = sub.allowedTools.filter((tool) => runAgent?.allowedTools.includes(tool));
    allowed = unique(allowed).filter((tool) => !blocked.includes(tool));
    allowAll = false;
  }
  return { allowAll, allowed, blocked };
}
