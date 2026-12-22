'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import type { AgentAssignment, AppError } from '@core/index';
import { getCore } from '../lib/core';
import { requireAdmin } from '../lib/guard';
import { parseInput } from './parse';
import type { ActionResult, FormResult } from './types';

const WORKFLOW_TYPES = ['mr-watch', 'jira-watch', 'free-watch', 'ticket-adhoc', 'free-adhoc'] as const;

const nameSchema = z.string().trim().min(1);
const workflowSchema = z.enum(WORKFLOW_TYPES);

function refresh(): void {
  revalidatePath('/', 'layout');
}

function unknownRepository(name: string): AppError | null {
  const repositories = getCore().repositories;
  const known = repositories.list().map((repository) => repository.name);
  return repositories.get(name) !== null ? null : { code: 'UNKNOWN_REPOSITORY', name, known, attemptFile: null };
}

const AGENT_FIELDS = [
  'originalName',
  // The hash of the version the form loaded; a changed Agent is reported as a CONFLICT instead of overwritten.
  'expectedHash',
  'name',
  'description',
  'instructions',
  'allowAllTools',
  'allowedTools',
  'blockedTools',
] as const;
export type AgentFormValues = Partial<Record<(typeof AGENT_FIELDS)[number], string>>;

const agentSchema = z.object({
  originalName: z.string().optional(),
  expectedHash: z.string().optional(),
  name: z.string().trim().min(1, 'Name is required'),
  description: z.string().trim().default(''),
  instructions: z.string(),
  allowAllTools: z.string().optional(),
  allowedTools: z.string().default(''),
  blockedTools: z.string().default(''),
});

const toolList = (text: string): string[] => [
  ...new Set(
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== ''),
  ),
];

export async function saveAgent(
  _prev: FormResult<AgentFormValues>,
  formData: FormData,
): Promise<FormResult<AgentFormValues>> {
  const values: AgentFormValues = {};
  for (const field of AGENT_FIELDS) {
    const value = formData.get(field);
    if (typeof value === 'string') values[field] = value;
  }
  const input = parseInput(agentSchema, {
    ...values,
    originalName: values.originalName || undefined,
    expectedHash: values.expectedHash || undefined,
  });
  if (!input.ok) return { ...input, values };
  const guard = await requireAdmin();
  if (!guard.ok) return { ...guard, values };
  const { originalName, expectedHash, ...fields } = input.value;
  const agent = {
    name: fields.name,
    description: fields.description,
    instructions: fields.instructions,
    allowAllTools: fields.allowAllTools !== undefined,
    allowedTools: toolList(fields.allowedTools),
    blockedTools: toolList(fields.blockedTools),
  };
  const agents = getCore().agents;
  const saved =
    originalName === undefined
      ? agents.create(agent)
      : agents.update(originalName, agent, expectedHash === undefined ? {} : { expectedHash });
  if (!saved.ok) return { ...saved, values };
  refresh();
  return null;
}

const generateSchema = z.object({ instructions: z.string(), additional: z.string() });

export async function generateAgentInstructions(
  instructions: string,
  additional: string,
): Promise<ActionResult<string>> {
  const input = parseInput(generateSchema, { instructions, additional });
  if (!input.ok) return input;
  const guard = await requireAdmin();
  if (!guard.ok) return guard;
  return getCore().agentInstructions.generate(input.value.instructions, input.value.additional);
}

const assignSchema = z.object({
  repository: z.string().min(1).nullable(),
  workflowType: workflowSchema,
  agent: nameSchema,
});

export async function assignAgent(
  repository: string | null,
  workflowType: string,
  agent: string,
): Promise<ActionResult> {
  const input = parseInput(assignSchema, { repository, workflowType, agent });
  if (!input.ok) return input;
  const guard = await requireAdmin();
  if (!guard.ok) return guard;
  const agents = getCore().agents;
  if (input.value.repository !== null) {
    const unknown = unknownRepository(input.value.repository);
    if (unknown) return { ok: false, error: unknown };
  }
  if (agents.get(input.value.agent) === null) return { ok: false, error: { code: 'NOT_FOUND' } };
  agents.assign(input.value.repository, input.value.workflowType, input.value.agent);
  refresh();
  return { ok: true };
}

const clearSchema = z.object({ repository: z.string().min(1), workflowType: workflowSchema });

export async function clearRepositoryAgent(repository: string, workflowType: string): Promise<ActionResult> {
  const input = parseInput(clearSchema, { repository, workflowType });
  if (!input.ok) return input;
  const guard = await requireAdmin();
  if (!guard.ok) return guard;
  const unknown = unknownRepository(input.value.repository);
  if (unknown) return { ok: false, error: unknown };
  getCore().agents.clearRepositoryOverride(input.value.repository, input.value.workflowType);
  refresh();
  return { ok: true };
}

const TEMPLATE_FIELDS = ['workflowType', 'instructions'] as const;
export type TemplateFormValues = Partial<Record<(typeof TEMPLATE_FIELDS)[number], string>>;

const templateSchema = z.object({ workflowType: workflowSchema, instructions: z.string() });

// A blank template means "none".
export async function saveTemplate(
  _prev: FormResult<TemplateFormValues>,
  formData: FormData,
): Promise<FormResult<TemplateFormValues>> {
  const values: TemplateFormValues = {};
  for (const field of TEMPLATE_FIELDS) {
    const value = formData.get(field);
    if (typeof value === 'string') values[field] = value;
  }
  const input = parseInput(templateSchema, values);
  if (!input.ok) return { ...input, values };
  const guard = await requireAdmin();
  if (!guard.ok) return { ...guard, values };
  const { workflowType, instructions } = input.value;
  getCore().agents.setTemplate(workflowType, instructions.trim() === '' ? null : instructions);
  refresh();
  return null;
}

export async function agentDeletionImpact(name: string): Promise<ActionResult<AgentAssignment[]>> {
  const input = parseInput(nameSchema, name);
  if (!input.ok) return input;
  const guard = await requireAdmin();
  if (!guard.ok) return guard;
  const agents = getCore().agents;
  if (agents.get(input.value) === null) return { ok: false, error: { code: 'NOT_FOUND' } };
  return { ok: true, value: agents.assignmentReferences(input.value) };
}

export async function deleteAgent(name: string): Promise<ActionResult<AgentAssignment[]>> {
  const input = parseInput(nameSchema, name);
  if (!input.ok) return input;
  const guard = await requireAdmin();
  if (!guard.ok) return guard;
  const deleted = getCore().agents.delete(input.value);
  if (!deleted.ok) return deleted;
  refresh();
  return deleted;
}

// Copies a DB Agent to the agents folder (`db` and `both` modes). Writing files needs admin rights like any Agent edit.
export async function exportAgentToFile(name: string): Promise<ActionResult> {
  const input = parseInput(nameSchema, name);
  if (!input.ok) return input;
  const guard = await requireAdmin();
  if (!guard.ok) return guard;
  const exported = getCore().agents.exportToFile(input.value);
  if (!exported.ok) return exported;
  refresh();
  return { ok: true };
}
