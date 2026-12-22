import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { parseDuration } from '../domain/duration';

export function resolvePath(p: string, baseDir: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(baseDir, p);
}

const nonEmpty = z.string().min(1);
const positiveInt = z.number().int().positive();
const providerName = z.enum(['copilot', 'claude-code', 'codex', 'opencode', 'pi']);

export const DEFAULT_MAX_INTERACTIVE_SESSIONS = 3;
export const DEFAULT_INTERACTIVE_IDLE_MINUTES = 30;
export const DEFAULT_QUESTION_WAIT_MS = 600_000;
export const DEFAULT_AGENTS_DIR = '~/.agents/agents';
export const DEFAULT_AGENTS_SOURCE = 'db';
// `saveTo` only matters for new agents in `both` mode; `db` keeps today's behaviour for anyone who switches on files.
export const DEFAULT_AGENTS_SAVE_TO = 'db';

const providerSettings = (defaultBin: string, defaultModel = '') =>
  z
    .object({
      bin: nonEmpty.default(defaultBin),
      defaultModel: z.string().default(defaultModel),
      models: z.array(z.string()).default([]),
    })
    .prefault({});

// Claude Code and Codex reach Interactive mode through a separate ACP adapter executable.
const acpProviderSettings = (defaultBin: string, defaultAcpBin: string) =>
  z
    .object({
      bin: nonEmpty.default(defaultBin),
      acpBin: nonEmpty.default(defaultAcpBin),
      defaultModel: z.string().default(''),
      models: z.array(z.string()).default([]),
    })
    .prefault({});

const duration = z.string().transform((s, ctx) => {
  let ms: number;
  try {
    ms = parseDuration(s);
  } catch {
    ctx.addIssue({ code: 'custom', message: `Invalid duration "${s}" (expected e.g. 90s, 15m, 2h, 1d)` });
    return z.NEVER;
  }
  if (ms <= 0) {
    ctx.addIssue({ code: 'custom', message: `Duration must be greater than zero, got "${s}"` });
    return z.NEVER;
  }
  return ms;
});

const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM (24h)');

export function createConfigSchema(configDir: string) {
  const pathField = nonEmpty.transform((p) => resolvePath(p, configDir));

  return z
    .object({
      dataDir: pathField.prefault('~/.automator'),
      locale: z.enum(['en', 'es', 'zh', 'ru']).default('en'),
      provider: providerName.default('copilot'),
      providers: z
        .object({
          copilot: providerSettings('copilot', 'claude-sonnet-4.5'),
          'claude-code': acpProviderSettings('claude', 'claude-agent-acp'),
          codex: acpProviderSettings('codex', 'codex-acp'),
          opencode: providerSettings('opencode'),
          pi: providerSettings('pi'),
        })
        .prefault({}),
      gitlab: z.record(z.string(), z.object({ host: nonEmpty, tokenEnv: nonEmpty })).default({}),
      github: z.record(z.string(), z.object({ host: nonEmpty.default('github.com'), tokenEnv: nonEmpty })).default({}),
      jira: z
        .object({
          enabled: z.boolean().default(false),
          connections: z
            .record(
              z.string(),
              z.object({
                baseUrl: nonEmpty,
                emailEnv: nonEmpty.optional(),
                tokenEnv: nonEmpty.optional(),
                doneStatusIds: z.array(z.string()).optional(),
              }),
            )
            .default({}),
        })
        .prefault({}),
      schedule: z
        .object({
          intervals: z.object({ mr: duration.prefault('15m'), default: duration.prefault('2h') }).prefault({}),
          workingHours: z
            .object({
              days: z.array(z.number().int().min(0).max(6)).default([1, 2, 3, 4, 5]),
              start: clockTime.default('08:00'),
              end: clockTime.default('19:00'),
            })
            .superRefine(({ days, start, end }, ctx) => {
              if (days.length === 0) {
                ctx.addIssue({ code: 'custom', path: ['days'], message: 'At least one working day is required' });
              } else if (new Set(days).size !== days.length) {
                ctx.addIssue({ code: 'custom', path: ['days'], message: 'Working days must not repeat' });
              }
              if (start >= end)
                ctx.addIssue({ code: 'custom', path: ['end'], message: `Must be later than start (${start})` });
            })
            .prefault({}),
        })
        .prefault({}),
      runs: z
        .object({
          timeoutMinutes: positiveInt.default(30),
          initialReview: z.enum(['baseline-only', 'unresolved']).default('baseline-only'),
          denyTools: z.array(z.string()).default([]),
          isolation: z.enum(['shared', 'copy']).default('shared'),
          maxConcurrent: positiveInt.default(2),
          maxInteractiveSessions: positiveInt.default(DEFAULT_MAX_INTERACTIVE_SESSIONS),
          interactiveIdleMinutes: positiveInt.default(DEFAULT_INTERACTIVE_IDLE_MINUTES),
          questionWaitMs: positiveInt.default(DEFAULT_QUESTION_WAIT_MS),
        })
        .prefault({})
        .transform(({ timeoutMinutes, ...rest }) => ({ timeoutMs: timeoutMinutes * 60_000, ...rest })),
      cleanup: z
        .object({
          enabled: z.boolean().default(true),
          everyDays: positiveInt.default(7),
          retainClosedDays: positiveInt.default(30),
        })
        .prefault({}),
      teams: z
        .object({
          chatId: nonEmpty,
          tool: nonEmpty.default('teams-global(send_chat_message)'),
          model: nonEmpty.optional(),
          dashboardUrl: nonEmpty.default('http://127.0.0.1:4317'),
        })
        .optional(),
      // Where agents come from. Global only: Projects cannot override it (see overrides.ts).
      agents: z
        .object({
          source: z.enum(['db', 'files', 'both']).default(DEFAULT_AGENTS_SOURCE),
          dir: pathField.prefault(DEFAULT_AGENTS_DIR),
          saveTo: z.enum(['file', 'db']).default(DEFAULT_AGENTS_SAVE_TO),
        })
        .prefault({}),
      // The MCP endpoint of the web app (/api/mcp). On unless switched off.
      mcp: z.object({ enabled: z.boolean().default(true) }).prefault({}),
      // The Telegram bot runs in the worker and is off unless enabled; its token lives in `.env` under `tokenEnv`.
      telegram: z
        .object({
          enabled: z.boolean().default(false),
          tokenEnv: nonEmpty.default('AUTOMATOR_TELEGRAM_BOT_TOKEN'),
          dashboardUrl: nonEmpty.default('http://127.0.0.1:4317'),
        })
        .optional(),
    })
    .superRefine((config, ctx) => {
      if (config.providers[config.provider].defaultModel.trim() !== '') return;
      ctx.addIssue({
        code: 'custom',
        path: ['providers', config.provider, 'defaultModel'],
        message: `A default model is required for provider "${config.provider}"`,
      });
    });
}

export type ConfigInput = z.input<ReturnType<typeof createConfigSchema>>;

export type Config = z.output<ReturnType<typeof createConfigSchema>> & {
  configDir: string;
  repositories: Record<string, { folder: string; gitlab?: string; github?: string; jira?: string; validate: string[] }>;
};
