'use server';

import os from 'node:os';
import path from 'node:path';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  agentSourceImpact,
  readEditableConfig,
  writeEditableConfig,
  type AgentSourceImpact,
  type EditableConfig,
} from '@core/index';
import { getCore } from '../lib/core';
import { requireAdmin } from '../lib/guard';
import { parseInput } from './parse';
import type { ActionResult, FormResult } from './types';

export type ConfigFormState = FormResult<EditableConfig>;

function failure(field: string, message: string, values: EditableConfig): ConfigFormState {
  return { ok: false, error: { code: 'INVALID_INPUT', field, message }, values };
}

function configPath(): string {
  return path.resolve(process.env.AUTOMATOR_CONFIG ?? 'automator.config.json');
}

function editableValues(formData: FormData, current: EditableConfig): EditableConfig {
  const serialized = formData.get('config');
  if (typeof serialized !== 'string') throw new Error('Missing configuration values');
  const input: unknown = JSON.parse(serialized);
  return validateEditableShape(input, current, 'config') as EditableConfig;
}

function validateEditableShape(input: unknown, current: unknown, field: string): unknown {
  if (Array.isArray(current)) {
    if (!Array.isArray(input)) throw new Error(`${field} must be an array`);
    const itemType = current.length === 0 ? (field.endsWith('.days') ? 'number' : 'string') : typeof current[0];
    if (input.some((value) => typeof value !== itemType)) throw new Error(`${field} entries must be ${itemType}s`);
    return input;
  }
  if (typeof current === 'object' && current !== null) {
    if (typeof input !== 'object' || input === null || Array.isArray(input))
      throw new Error(`${field} must be an object`);
    const allowed = Object.keys(current);
    const submitted = Object.keys(input);
    if (allowed.length !== submitted.length || allowed.some((key) => !Object.hasOwn(input, key)))
      throw new Error(`${field} contains unsupported or missing fields`);
    return Object.fromEntries(
      allowed.map((key) => [
        key,
        validateEditableShape(
          (input as Record<string, unknown>)[key],
          (current as Record<string, unknown>)[key],
          `${field}.${key}`,
        ),
      ]),
    );
  }
  if (typeof input !== typeof current) throw new Error(`${field} has an unsupported value`);
  return input;
}

const agentsSchema = z.object({
  source: z.enum(['db', 'files', 'both']),
  dir: z.string(),
  saveTo: z.enum(['file', 'db']),
});

// What the Agent source switch of an edit would break; null while the source stays as saved.
function sourceChangeImpact(current: unknown, edited: unknown): AgentSourceImpact | null {
  const before = agentsSchema.safeParse(current);
  const after = agentsSchema.safeParse(edited);
  // Anything unreadable is left to the config validation that follows.
  if (!before.success || !after.success || before.data.source === after.data.source) return null;
  const proposed = after.data;
  const core = getCore();
  const dir = proposed.dir.startsWith('~')
    ? path.join(os.homedir(), proposed.dir.slice(1))
    : path.resolve(core.config.configDir, proposed.dir);
  return agentSourceImpact(core, { ...proposed, dir });
}

// Shown in the Settings form before it asks for confirmation (AC34).
export async function agentSourceChangeImpact(agents: unknown): Promise<ActionResult<AgentSourceImpact | null>> {
  const input = parseInput(agentsSchema, agents);
  if (!input.ok) return input;
  const guard = await requireAdmin();
  if (!guard.ok) return guard;
  try {
    return { ok: true, value: sourceChangeImpact(readEditableConfig(configPath()).agents, input.value) };
  } catch (error) {
    return { ok: false, error: { code: 'INVALID_INPUT', field: 'config', message: String(error) } };
  }
}

export async function saveConfig(_prev: ConfigFormState, formData: FormData): Promise<ConfigFormState> {
  const guard = await requireAdmin();
  if (!guard.ok) return { ...guard, values: {} as EditableConfig };
  const file = configPath();
  let current: EditableConfig;
  try {
    current = readEditableConfig(file);
  } catch (error) {
    return failure('config', error instanceof Error ? error.message : String(error), {} as EditableConfig);
  }

  let values: EditableConfig;
  try {
    values = editableValues(formData, current);
  } catch (error) {
    return failure('config', error instanceof Error ? error.message : String(error), current);
  }

  // Switching where Agents come from can orphan references, so it is saved only after the person has seen the impact.
  if (formData.get('confirmAgentSource') !== 'yes') {
    const impact = sourceChangeImpact(current.agents, values.agents);
    if (impact !== null) {
      // Coded, so the error box can translate it.
      return failure(
        'agents.source',
        `agentSourceImpact:${impact.automations},${impact.assignments},${impact.chats}`,
        values,
      );
    }
  }

  try {
    writeEditableConfig(file, values);
  } catch (error) {
    return failure('config', error instanceof Error ? error.message : String(error), values);
  }

  revalidatePath('/', 'layout');
  return null;
}
