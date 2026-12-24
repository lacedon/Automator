import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Env, Secrets } from '../../config/load';
import { childEnv } from '../childProcess';
import { hasPattern, type Adapter } from './adapters';

// opencode v2 only (verified on 2.3.2): OPENCODE_CONFIG_DIR=<dir> with <dir>/agents/<name>.md is listed by
// `opencode --standalone debug agents`; it is honoured ONLY with --standalone (private server), which is a root flag
// placed before the subcommand. Auth lives in the data dir and is untouched. The user's same-named agent is
// overridden for scalars (description, prompt); its permission rules may still merge in (documented gap, not
// detectable). UNVERIFIED: `action: "*"` as a wildcard in a permissions rule (we rely on it for allow lists), the
// action vocabulary below, and `--session` resume under --standalone.
const OPENCODE_ACTIONS = new Set([
  'bash',
  'read',
  'edit',
  'write',
  'glob',
  'grep',
  'list',
  'webfetch',
  'websearch',
  'browser',
  'task',
  'subagent',
  'todowrite',
  'todoread',
  'skill',
  'lsp',
  'question',
]);

type Rule = { action: string; resource: string; effect: 'allow' | 'deny' };

export function opencodeMajor(version: string | undefined): number | null {
  const match = /(\d+)\./.exec(version ?? '');
  return match === null ? null : Number(match[1]);
}

// `opencode --version`, run with the same credential stripping as every provider process. The result (including
// "unknown" = null) is cached per binary for the life of the process, so a slow or hung binary blocks the (sync)
// launch at most once, for at most PROBE_TIMEOUT_MS. Unknown version: v2 is assumed.
const PROBE_TIMEOUT_MS = 2_000;
const versionCache = new Map<string, string | null>();

export function probeOpenCodeVersion(bin: string, env: Env, secrets: Secrets): string | null {
  const cached = versionCache.get(bin);
  if (cached !== undefined) return cached;
  let version: string | null;
  try {
    version =
      execFileSync(bin, ['--version'], {
        env: childEnv(env, secrets) as NodeJS.ProcessEnv,
        encoding: 'utf8',
        timeout: PROBE_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null;
  } catch {
    version = null;
  }
  versionCache.set(bin, version);
  return version;
}

export const buildOpenCode: Adapter = (input, agents) => {
  const warnings: string[] = [];
  const agentsDir = path.join(input.dir, 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  for (const agent of agents) {
    const { allowAll, allowed, blocked } = agent.policy;
    for (const tool of [...allowed, ...blocked]) {
      if (hasPattern(tool)) {
        warnings.push(
          `Sub-agent "${agent.name}": opencode cannot match rule "${tool}"; it names an action with arguments, which opencode permissions do not accept.`,
        );
      } else if (!OPENCODE_ACTIONS.has(tool)) {
        warnings.push(
          `Sub-agent "${agent.name}": "${tool}" is not a known opencode action, so rule "${tool}" may not be enforced.`,
        );
      }
    }
    // Last matching rule wins: allow rules first, then every deny, then the depth limit.
    const rules: Rule[] = [
      ...(allowAll ? [] : [{ action: '*', resource: '*', effect: 'deny' as const }]),
      ...allowed.map((action) => ({ action, resource: '*', effect: 'allow' as const })),
      ...blocked.map((action) => ({ action, resource: '*', effect: 'deny' as const })),
      { action: 'subagent', resource: '*', effect: 'deny' },
    ];
    const text = [
      '---',
      `description: ${JSON.stringify(agent.description)}`,
      'mode: subagent',
      `permissions: ${JSON.stringify(rules)}`,
      '---',
      `${agent.instructions}\n`,
    ].join('\n');
    fs.writeFileSync(path.join(agentsDir, `${agent.name}.md`), text, { mode: 0o600 });
  }
  return { args: [], leadingArgs: ['--standalone'], env: { OPENCODE_CONFIG_DIR: input.dir }, warnings };
};
