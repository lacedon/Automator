import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { EditableConfig } from './editor';
import { readEditableConfig, writeEditableConfig } from './editor';

const tempRoot = path.resolve('test-results', 'tmp');
const tempDirs: string[] = [];

function writeConfig(content: unknown): { dir: string; file: string } {
  fs.mkdirSync(tempRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tempRoot, 'editor-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'automator.config.json');
  fs.writeFileSync(file, JSON.stringify(content));
  return { dir, file };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const config = {
  repositories: {
    pages: { folder: './pages', gitlab: 'corp', jira: 'corp', validate: ['npm test'] },
  },
  gitlab: { corp: { host: 'https://gitlab.example.com', tokenEnv: 'GITLAB_TOKEN' } },
  jira: {
    enabled: true,
    connections: {
      corp: {
        baseUrl: 'https://jira.example.com',
        emailEnv: 'JIRA_EMAIL',
        tokenEnv: 'JIRA_TOKEN',
        doneStatusIds: ['100'],
      },
    },
  },
};

function unchangedAfterFailure(file: string, operation: () => void): void {
  const before = fs.readFileSync(file, 'utf8');
  expect(operation).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
}

test('saving settings keeps the mcp block', () => {
  const { file } = writeConfig({ ...config, mcp: { enabled: false } });

  writeEditableConfig(file, readEditableConfig(file));

  expect(JSON.parse(fs.readFileSync(file, 'utf8')).mcp).toEqual({ enabled: false });
});

describe('readEditableConfig', () => {
  test('legacy config exposes defaults for every provider', () => {
    const { file } = writeConfig(config);

    const editable = readEditableConfig(file);

    expect(editable).toMatchObject({
      provider: 'copilot',
      providers: {
        copilot: { bin: 'copilot', defaultModel: 'claude-sonnet-4.5', models: [] },
        'claude-code': { bin: 'claude', defaultModel: '', models: [] },
        codex: { bin: 'codex', defaultModel: '', models: [] },
        opencode: { bin: 'opencode', defaultModel: '', models: [] },
        pi: { bin: 'pi', defaultModel: '', models: [] },
      },
    });
  });

  test('Settings shows interactive Run settings with defaults when absent from the file', () => {
    const { file } = writeConfig(config);
    expect(readEditableConfig(file).runs).toMatchObject({
      maxInteractiveSessions: 3,
      interactiveIdleMinutes: 30,
      questionWaitMs: 600_000,
    });

    const configured = writeConfig({
      ...config,
      runs: { maxInteractiveSessions: 6, interactiveIdleMinutes: 5, questionWaitMs: 120_000 },
    });
    expect(readEditableConfig(configured.file).runs).toMatchObject({
      maxInteractiveSessions: 6,
      interactiveIdleMinutes: 5,
      questionWaitMs: 120_000,
    });
  });

  test('ACP adapter executables round-trip', () => {
    const { file } = writeConfig(config);
    const editable = readEditableConfig(file);
    expect(editable.providers['claude-code']).toMatchObject({ acpBin: 'claude-agent-acp' });
    expect(editable.providers.codex).toMatchObject({ acpBin: 'codex-acp' });
    expect(editable.providers.pi).not.toHaveProperty('acpBin');
    Object.assign(editable.providers['claude-code'], { acpBin: '/opt/claude-agent-acp' });
    editable.runs = { ...editable.runs, maxInteractiveSessions: 4 };

    writeEditableConfig(file, editable);

    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.providers['claude-code'].acpBin).toBe('/opt/claude-agent-acp');
    expect(saved.runs.maxInteractiveSessions).toBe(4);
    expect(readEditableConfig(file).providers['claude-code']).toMatchObject({ acpBin: '/opt/claude-agent-acp' });
  });

  test('legacy Copilot settings are exposed and saved under providers.copilot', () => {
    const { file } = writeConfig({
      ...config,
      copilotBin: '/opt/copilot',
      runs: { timeoutMinutes: 10, defaultModel: 'legacy', models: ['legacy', 'other'] },
    });

    const editable = readEditableConfig(file);
    expect(editable.providers.copilot).toEqual({
      bin: '/opt/copilot',
      defaultModel: 'legacy',
      models: ['legacy', 'other'],
    });
    expect(editable).not.toHaveProperty('copilotBin');

    editable.providers.copilot.defaultModel = 'other';
    writeEditableConfig(file, editable);

    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved).not.toHaveProperty('copilotBin');
    expect(saved.runs).toEqual({
      timeoutMinutes: 10,
      maxInteractiveSessions: 3,
      interactiveIdleMinutes: 30,
      questionWaitMs: 600_000,
    });
    expect(saved.providers.copilot).toEqual({
      bin: '/opt/copilot',
      defaultModel: 'other',
      models: ['legacy', 'other'],
    });
  });

  test('provider settings round-trip without exposing credentials', () => {
    const { file } = writeConfig({
      ...config,
      provider: 'codex',
      providers: {
        'claude-code': { bin: 'claude', defaultModel: '', models: [] },
        codex: {
          bin: '/opt/codex',
          defaultModel: 'codex-model',
          models: ['codex-model'],
          apiKeyEnv: 'OPENAI_API_KEY',
        },
        opencode: { bin: 'opencode', defaultModel: '', models: [] },
        pi: { bin: 'pi', defaultModel: '', models: [] },
      },
    });
    const editable = readEditableConfig(file);
    expect(JSON.stringify(editable)).not.toContain('OPENAI_API_KEY');
    Object.assign(editable, {
      provider: 'codex',
      providers: {
        copilot: editable.providers.copilot,
        'claude-code': { bin: 'claude', defaultModel: '', models: [] },
        codex: { bin: '/opt/codex-edited', defaultModel: 'codex-new', models: ['codex-new'] },
        opencode: { bin: 'opencode', defaultModel: '', models: [] },
        pi: { bin: 'pi', defaultModel: '', models: [] },
      },
    });

    writeEditableConfig(file, editable);

    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
      provider: 'codex',
      providers: {
        codex: { bin: '/opt/codex-edited', defaultModel: 'codex-new', models: ['codex-new'] },
      },
    });
  });

  test('returns only non-secret connection fields without reading .env values', () => {
    const { dir, file } = writeConfig(config);
    fs.writeFileSync(path.join(dir, '.env'), 'GITLAB_TOKEN=private-sentinel\nJIRA_TOKEN=private-sentinel\n');

    const editable = readEditableConfig(file);

    expect(editable.gitlab).toEqual({ corp: { host: 'https://gitlab.example.com' } });
    expect(editable.jira).toEqual({
      enabled: true,
      connections: { corp: { baseUrl: 'https://jira.example.com', doneStatusIds: ['100'] } },
    });
    expect(editable.gitlab.corp).not.toHaveProperty('tokenEnv');
    expect(editable.jira.connections.corp).not.toHaveProperty('emailEnv');
    expect(editable.jira.connections.corp).not.toHaveProperty('tokenEnv');
    expect(JSON.stringify(editable)).not.toContain('Env');
    expect(JSON.stringify(editable)).not.toContain('private-sentinel');
  });

  test('does not expose removed prompt configuration', () => {
    const { file } = writeConfig({ ...config, prompts: { dir: './legacy-prompts' } });

    const editable = readEditableConfig(file);

    expect(editable).not.toHaveProperty('prompts');
  });

  test('does not expose legacy repositories', () => {
    const { file } = writeConfig(config);
    expect(readEditableConfig(file)).not.toHaveProperty('repositories');
  });
});

describe('agents section', () => {
  test('AC33: is exposed with defaults when absent from the file', () => {
    const { file } = writeConfig(config);
    expect(readEditableConfig(file).agents).toEqual({ source: 'db', dir: '~/.agents/agents', saveTo: 'db' });
  });

  test('AC33: shows the raw (unexpanded) dir and drops unknown keys', () => {
    const { file } = writeConfig({ ...config, agents: { source: 'both', dir: './a', extra: 1 } });
    expect(readEditableConfig(file).agents).toEqual({ source: 'both', dir: './a', saveTo: 'db' });
  });

  test('AC33: edits are saved and round-trip', () => {
    const { file } = writeConfig(config);
    const editable = readEditableConfig(file);
    editable.agents = { source: 'files', dir: '~/x', saveTo: 'file' };
    writeEditableConfig(file, editable);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).agents).toEqual({ source: 'files', dir: '~/x', saveTo: 'file' });
    expect(readEditableConfig(file).agents).toEqual({ source: 'files', dir: '~/x', saveTo: 'file' });
  });

  test('AC31: an invalid source is rejected without overwriting the file', () => {
    const { file } = writeConfig(config);
    const editable = readEditableConfig(file);
    const invalid = { ...editable, agents: { ...editable.agents, source: 'nope' } } as unknown as EditableConfig;
    unchangedAfterFailure(file, () => writeEditableConfig(file, invalid));
  });
});

describe('writeEditableConfig', () => {
  test('saves allowed edits and preserves hidden connection bindings', () => {
    const { file } = writeConfig(config);
    const editable = readEditableConfig(file);
    editable.gitlab.corp.host = 'https://gitlab-edited.example.com';
    editable.jira.connections.corp.baseUrl = 'https://jira-edited.example.com';
    editable.jira.connections.corp.doneStatusIds = [];
    Object.assign(editable.gitlab.corp, { tokenEnv: 'ATTACKER_TOKEN' });
    Object.assign(editable.jira.connections.corp, { emailEnv: 'ATTACKER_EMAIL', tokenEnv: 'ATTACKER_TOKEN' });

    writeEditableConfig(file, editable);

    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
      gitlab: {
        corp: { host: 'https://gitlab-edited.example.com', tokenEnv: 'GITLAB_TOKEN' },
      },
      jira: {
        enabled: true,
        connections: {
          corp: {
            baseUrl: 'https://jira-edited.example.com',
            emailEnv: 'JIRA_EMAIL',
            tokenEnv: 'JIRA_TOKEN',
            doneStatusIds: [],
          },
        },
      },
      repositories: config.repositories,
    });
  });

  test('rejects invalid schema edits without overwriting the file', () => {
    const { file } = writeConfig(config);
    const editable = readEditableConfig(file);
    const invalid = { ...editable, runs: { timeoutMinutes: 0 } } as EditableConfig;

    unchangedAfterFailure(file, () => writeEditableConfig(file, invalid));
  });

  test('does not overwrite legacy repositories when saving config edits', () => {
    const { file } = writeConfig(config);
    const editable = readEditableConfig(file);
    editable.providers.copilot.bin = '/opt/copilot';
    writeEditableConfig(file, editable);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).repositories).toEqual(config.repositories);
  });

  test('rejects added or removed connection records without overwriting the file', () => {
    const { file } = writeConfig(config);
    const editable = readEditableConfig(file);
    const added = {
      ...editable,
      gitlab: { ...editable.gitlab, other: { host: 'https://other.example.com' } },
    } as EditableConfig;

    unchangedAfterFailure(file, () => writeEditableConfig(file, added));

    const removed = { ...editable, gitlab: {} } as EditableConfig;
    unchangedAfterFailure(file, () => writeEditableConfig(file, removed));
  });
});
