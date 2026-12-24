import { ProtocolError } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { parseDuration, parseTarget, type AppError, type Result } from '@core/index';
import { audit } from '../../lib/audit';
import { automationDetail, visibleAutomation } from './automations';
import type { Context } from './context';
import { McpFailure, invalidInput, notFound, toFailure } from './errors';
import { hidePaths } from './paths';
import { uriOf } from './uri';

type Tool<S extends z.ZodType = z.ZodType> = {
  name: string;
  description: string;
  annotations?: { readOnlyHint: boolean };
  // Strict objects: an unknown field is an error, never silently ignored.
  input: S;
  run(ctx: Context, args: z.output<S>): unknown;
};

const tool = <S extends z.ZodType>(definition: Tool<S>): Tool => definition as unknown as Tool;

// The service's errors, reworded so that nothing hidden (Repository names, paths) reaches the client.
export function failureOf(ctx: Context, error: AppError): McpFailure {
  switch (error.code) {
    case 'UNKNOWN_REPOSITORY':
      return notFound('Repository not found');
    case 'NOT_FOUND':
      return notFound();
    case 'INVALID_TARGET':
      return new McpFailure('INVALID_TARGET', error.message);
    case 'INVALID_INPUT':
      // The service's name for it is not the tool's.
      return invalidInput(error.field === 'intervalMs' ? 'interval' : error.field, hidePaths(ctx.core, error.message));
    case 'MISSING_INSTRUCTIONS':
      return new McpFailure('MISSING_INSTRUCTIONS', 'Free-form Automations need instructions', 'instructions');
    case 'DUPLICATE_WATCH':
      return new McpFailure('DUPLICATE_WATCH', `Already automated: Automation #${error.existing.id}`);
    case 'INVALID_STATE':
      return new McpFailure('INVALID_STATE', `Cannot ${error.action} while ${error.state}`);
    case 'JIRA_DISABLED':
      return new McpFailure('JIRA_DISABLED', 'Jira checking is disabled for this Repository');
    case 'NAME_TAKEN':
      return new McpFailure('NAME_TAKEN', `An Agent named "${error.name}" already exists`, 'name');
    case 'CONFLICT':
      return new McpFailure('CONFLICT', error.message);
    case 'FORBIDDEN':
      return new McpFailure('FORBIDDEN', 'Permission denied');
    case 'RUN_IN_PROGRESS':
    case 'RESTART_FAILED':
    case 'UPGRADE_FAILED':
      return toFailure(error);
  }
}

const previewTarget = tool({
  name: 'preview_target',
  description:
    'Check what a target (merge request, pull request, Jira key or URL) is before creating an Automation for it.',
  annotations: { readOnlyHint: true },
  input: z.strictObject({ target: z.string(), repository: z.string() }),
  async run(ctx, args) {
    const repository = ctx.repository(args.repository).name;
    ctx.requireWrite(repository);
    const result = await ctx.core.watches.previewTarget(args.target, repository);
    if (result.error !== undefined) throw failureOf(ctx, result.error);
    return {
      kind: result.kind,
      preview: result.preview,
      ...(result.previewError === undefined ? {} : { previewError: hidePaths(ctx.core, result.previewError) }),
    };
  },
});

// "30m" -> milliseconds.
function durationMs(value: string): number {
  try {
    const ms = parseDuration(value.trim());
    if (ms > 0) return ms;
  } catch {
    // reported below
  }
  throw invalidInput('interval', `interval: use a duration like 15m or 2h, got "${value}"`);
}

const initialReview = z.enum(['baseline-only', 'unresolved']);

const createAutomation = tool({
  name: 'create_automation',
  description:
    'Create an Automation that follows up on a merge request, pull request, Jira ticket or other URL. Read ' +
    'automator://repositories/{name} first for the allowed models and default Agents.',
  input: z.strictObject({
    target: z.string().describe('Merge or pull request URL, Jira key or URL, or any other http(s) URL'),
    repository: z.string().describe('Repository name from automator://repositories'),
    instructions: z.string().optional().describe('Required for a target that is not a merge request or Jira ticket'),
    name: z.string().optional(),
    interval: z.string().optional().describe('Check interval, such as 30m or 2h'),
    model: z.string().optional(),
    agent: z.string().optional().describe('Agent name from automator://agents'),
    initialReview: initialReview.optional().describe('How comments that already exist are handled'),
  }),
  run(ctx, { interval, ...input }) {
    const { core } = ctx;
    const repository = ctx.repository(input.repository);
    ctx.requireWrite(repository.name);
    const intervalMs = interval === undefined ? undefined : durationMs(interval);
    const target = parseTarget(input.target, core.config, repository);
    if (target.ok && target.value.kind === 'jira' && !core.configs.forRepository(repository.name).jira.enabled) {
      throw failureOf(ctx, { code: 'JIRA_DISABLED' });
    }
    // One transaction: an Automation without an owner would be given to the administrator.
    const id = core.db
      .transaction(() => {
        const result = core.watches.create({ ...input, repository: repository.name, intervalMs });
        if (!result.ok) throw failureOf(ctx, result.error);
        core.access.setOwner('watches', result.value.id, ctx.userId);
        return result.value.id;
      })
      .immediate();
    return { automation: automationDetail(ctx, id) };
  },
});

const id = z.number().int().positive().describe('Automation id');

// The Automation a write tool acts on: visible to this request, and writable by the user.
function writable(ctx: Context, automationId: number) {
  const watch = visibleAutomation(ctx, automationId);
  ctx.requireWrite(watch.repository);
  return watch;
}

function done<T>(ctx: Context, result: Result<T>): T {
  if (!result.ok) throw failureOf(ctx, result.error);
  return result.value;
}

const updateAutomation = tool({
  name: 'update_automation',
  description:
    'Change an Automation. An omitted field stays as it is; null clears it or restores the default. The Agent and ' +
    'pre-check scripts cannot be changed here.',
  input: z.strictObject({
    id,
    name: z.string().nullable().optional(),
    instructions: z.string().nullable().optional(),
    interval: z.string().nullable().optional().describe('Check interval, such as 30m or 2h'),
    model: z.string().nullable().optional(),
    initialReview: initialReview.nullable().optional(),
  }),
  run(ctx, { id: automationId, interval, ...changes }) {
    writable(ctx, automationId);
    const intervalMs = interval === undefined || interval === null ? interval : durationMs(interval);
    done(ctx, ctx.core.watches.update(automationId, { ...changes, intervalMs }));
    return { automation: automationDetail(ctx, automationId) };
  },
});

function stateTool(name: 'pause' | 'close' | 'reopen', description: string): Tool {
  return tool({
    name: `${name}_automation`,
    description,
    input: z.strictObject({ id }),
    run(ctx, args) {
      writable(ctx, args.id);
      done(ctx, ctx.core.watches[name](args.id));
      return { automation: automationDetail(ctx, args.id) };
    },
  });
}

const resumeAutomation = tool({
  name: 'resume_automation',
  description: 'Resume a paused or Needs you Automation. runNow is only allowed from Needs you.',
  input: z.strictObject({
    id,
    note: z.string().optional().describe('The decision or answer the next Run should know about'),
    runNow: z.boolean().optional(),
  }),
  run(ctx, { id: automationId, note, runNow }) {
    writable(ctx, automationId);
    done(ctx, ctx.core.watches.resume(automationId, { note, runNow }));
    return { automation: automationDetail(ctx, automationId) };
  },
});

const runAutomationNow = tool({
  name: 'run_automation_now',
  description:
    'Queue a Run of an active or paused Automation. If one is already queued, it is returned and the instructions ' +
    'are added to it.',
  input: z.strictObject({
    id,
    extraInstructions: z.string().optional(),
    reviewUnresolved: z.boolean().optional().describe('Also review existing unresolved discussions'),
  }),
  run(ctx, { id: automationId, ...options }) {
    writable(ctx, automationId);
    const run = done(ctx, ctx.core.watches.runNow(automationId, options));
    return { runId: run.id, runUri: uriOf('runs', run.id) };
  },
});

const TOOLS: Tool[] = [
  previewTarget,
  createAutomation,
  updateAutomation,
  stateTool('pause', 'Stop checking an Automation until it is resumed.'),
  resumeAutomation,
  stateTool('close', 'End the follow-up of an Automation. It can be reopened.'),
  stateTool('reopen', 'Reopen a closed Automation.'),
  runAutomationNow,
];

export const listTools = () =>
  TOOLS.map(({ name, description, annotations, input }) => ({
    name,
    description,
    ...(annotations === undefined ? {} : { annotations }),
    inputSchema: z.toJSONSchema(input, { io: 'input' }) as { type: 'object' },
  }));

function parse(schema: z.ZodType, args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw invalidInput('arguments', 'arguments must be an object');
  }
  const parsed = schema.safeParse(args);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const field = issue.code === 'unrecognized_keys' ? issue.keys[0]! : issue.path.join('.');
  if (field === 'agentId') {
    throw invalidInput(
      field,
      'agentId is no longer supported: pass the Agent name as "agent" (see automator://agents)',
    );
  }
  throw invalidInput(field, `${field}: ${issue.message}`);
}

const content = (body: unknown) => [{ type: 'text' as const, text: JSON.stringify(body) }];

// Who changed what, and how it ended. Never instructions or notes.
function auditWrite(ctx: Context, name: string, args: unknown, result: string, created: number | undefined) {
  const input = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const automation = created ?? (typeof input.id === 'number' ? input.id : undefined);
  const text = (key: string) => (typeof input[key] === 'string' ? { [key]: input[key] } : {});
  audit(`mcp ${name}`, {
    user: ctx.userId,
    result,
    ...(automation === undefined ? {} : { automation }),
    ...(name === 'create_automation' ? { ...text('repository'), ...text('target') } : {}),
  });
}

// Validation and every failure are handled here: the SDK's defaults answer in plain text with the raw message.
export async function callTool(ctx: Context, name: string, args: unknown) {
  const found = TOOLS.find((candidate) => candidate.name === name);
  if (found === undefined) throw new ProtocolError(-32602, `Unknown tool: ${name}`);
  const writes = !found.annotations?.readOnlyHint;
  try {
    const body = await found.run(ctx, parse(found.input, args));
    if (writes) {
      const { automation } = body as { automation?: { id: number } };
      auditWrite(ctx, name, args, 'ok', automation?.id);
    }
    return { content: content(body) };
  } catch (error) {
    const { code, message, isRetryable, field } = toFailure(error);
    if (writes) auditWrite(ctx, name, args, code, undefined);
    return { content: content({ error: { code, message, isRetryable, field } }), isError: true };
  }
}
