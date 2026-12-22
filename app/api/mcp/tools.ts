import { ProtocolError } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { AppError } from '@core/index';
import type { Context } from './context';
import { McpFailure, invalidInput, notFound, toFailure } from './errors';
import { hidePaths } from './paths';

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
      return invalidInput(error.field, hidePaths(ctx.core, error.message));
    case 'MISSING_INSTRUCTIONS':
      return new McpFailure('MISSING_INSTRUCTIONS', 'Free-form Automations need instructions', 'instructions');
    case 'DUPLICATE_WATCH':
      return new McpFailure('DUPLICATE_WATCH', `Already automated: Automation #${error.existing.id}`);
    case 'INVALID_STATE':
      return new McpFailure('INVALID_STATE', `Cannot ${error.action} while ${error.state}`);
    case 'JIRA_DISABLED':
      return new McpFailure('JIRA_DISABLED', 'Jira checking is disabled for this Repository');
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

const TOOLS: Tool[] = [previewTarget];

export const listTools = () =>
  TOOLS.map(({ name, description, annotations, input }) => ({
    name,
    description,
    ...(annotations === undefined ? {} : { annotations }),
    inputSchema: z.toJSONSchema(input, { io: 'input' }) as { type: 'object' },
  }));

function parse(schema: z.ZodType, args: unknown): unknown {
  const parsed = schema.safeParse(args);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const field = issue.code === 'unrecognized_keys' ? issue.keys[0]! : issue.path.join('.');
  throw invalidInput(field, `${field}: ${issue.message}`);
}

const content = (body: unknown) => [{ type: 'text' as const, text: JSON.stringify(body) }];

// Validation and every failure are handled here: the SDK's defaults answer in plain text with the raw message.
export async function callTool(ctx: Context, name: string, args: unknown) {
  const found = TOOLS.find((candidate) => candidate.name === name);
  if (found === undefined) throw new ProtocolError(-32602, `Unknown tool: ${name}`);
  try {
    return { content: content(await found.run(ctx, parse(found.input, args))) };
  } catch (error) {
    const { code, message, isRetryable, field } = toFailure(error);
    return { content: content({ error: { code, message, isRetryable, field } }), isError: true };
  }
}
