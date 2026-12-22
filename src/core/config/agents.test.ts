import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { agentsConfig } from './agents';
import { overrideFields } from './overrides';
import { createConfigSchema, type Config } from './schema';

const base = { providers: { copilot: { defaultModel: 'm' } } };
const configDir = path.resolve('/etc/automator-test');

function parse(agents?: unknown) {
  return createConfigSchema(configDir).safeParse(agents === undefined ? base : { ...base, agents });
}

describe('agents config schema', () => {
  test('AC31: defaults keep db installs unchanged', () => {
    const result = parse();
    expect(result.success).toBe(true);
    expect(result.data!.agents).toEqual({
      source: 'db',
      dir: path.join(os.homedir(), '.agents', 'agents'),
      saveTo: 'db',
    });
  });

  test.each(['db', 'files', 'both'])('AC31: source %s is accepted', (source) => {
    expect(parse({ source }).data!.agents.source).toBe(source);
  });

  test.each(['file', 'DB', '', 'all', 1])('AC31: source %j is rejected', (source) => {
    const result = parse({ source });
    expect(result.success).toBe(false);
    expect(result.error!.issues[0]!.path).toEqual(['agents', 'source']);
  });

  test('saveTo accepts file and db only', () => {
    expect(parse({ saveTo: 'file' }).data!.agents.saveTo).toBe('file');
    expect(parse({ saveTo: 'db' }).data!.agents.saveTo).toBe('db');
    expect(parse({ saveTo: 'both' }).success).toBe(false);
  });

  test('dir expands ~ and resolves relative paths against configDir', () => {
    expect(parse({ dir: '~/my-agents' }).data!.agents.dir).toBe(path.join(os.homedir(), 'my-agents'));
    expect(parse({ dir: './agents' }).data!.agents.dir).toBe(path.join(configDir, 'agents'));
    expect(parse({ dir: '/abs/agents' }).data!.agents.dir).toBe(path.resolve('/abs/agents'));
    expect(parse({ dir: '' }).success).toBe(false);
  });

  test('agentsConfig returns the resolved section of a Config', () => {
    const data = parse({ source: 'both', dir: 'x', saveTo: 'file' }).data!;
    const config = { ...data, configDir } as Config;
    expect(agentsConfig(config)).toEqual({ source: 'both', dir: path.join(configDir, 'x'), saveTo: 'file' });
  });
});

describe('automator.config.example.json', () => {
  test('AC33: contains an agents section and is valid', () => {
    const example = JSON.parse(fs.readFileSync(path.resolve('automator.config.example.json'), 'utf8'));
    expect(example.agents).toEqual({ source: 'db', dir: '~/.agents/agents', saveTo: 'db' });
    const result = createConfigSchema(configDir).safeParse(example);
    expect(result.success, JSON.stringify(result.error?.issues)).toBe(true);
  });
});

describe('Project overrides', () => {
  test('AC33: no agents setting is overridable per Project', () => {
    const data = parse().data!;
    const fields = overrideFields({ ...data, configDir } as Config);
    expect(fields.filter((f) => f.id.startsWith('agents') || f.group.toLowerCase().includes('agent'))).toEqual([]);
  });
});
