import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { prepareSubAgents, SUB_AGENT_SUPPORT } from './prepare';
import type { PrepareSubAgentsInput, SubAgentSpec } from './types';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-'));
  roots.push(root);
  return root;
}

const agent = (name: string, over: Partial<SubAgentSpec> = {}): SubAgentSpec => ({
  name,
  description: `${name} description`,
  instructions: `Instructions of ${name}`,
  allowAllTools: true,
  allowedTools: [],
  blockedTools: [],
  ...over,
});

function input(over: Partial<PrepareSubAgentsInput> = {}): PrepareSubAgentsInput {
  const root = tmp();
  return {
    provider: 'claude-code',
    mode: 'one-shot',
    dir: path.join(root, 'runs', '7', 'subagents'),
    agents: [agent('reviewer'), agent('planner')],
    runAgent: agent('developer'),
    denyTools: [],
    ...over,
  };
}

const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, unknown>>;

describe('prepareSubAgents: common behaviour (AC40)', () => {
  test('the Run agent is not offered to itself and duplicates / invalid names are withheld', () => {
    const p = prepareSubAgents(
      input({
        agents: [agent('developer'), agent('Reviewer'), agent('reviewer'), agent('bad name'), agent('ok')],
      }),
    );
    expect(p.exposed).toEqual(['ok']);
    expect(p.withheld.map((w) => w.name).sort()).toEqual(['Reviewer', 'bad name', 'developer', 'reviewer']);
    p.cleanup();
  });

  test('an empty description becomes "Automator agent <name>"', () => {
    const i = input({ agents: [agent('tl', { description: '  ' })] });
    const p = prepareSubAgents(i);
    const file = path.join(i.dir, 'agents.json');
    expect(read(file).tl?.description).toBe('Automator agent tl');
    p.cleanup();
  });

  test('no candidate agents: nothing is written and no args are produced', () => {
    const i = input({ agents: [agent('developer')] });
    const p = prepareSubAgents(i);
    expect(p.args).toEqual([]);
    expect(p.env).toEqual({});
    expect(fs.existsSync(i.dir)).toBe(false);
    p.cleanup();
  });

  test('cleanup removes the materialization dir and is idempotent', () => {
    const i = input();
    const p = prepareSubAgents(i);
    expect(fs.existsSync(i.dir)).toBe(true);
    p.cleanup();
    expect(fs.existsSync(i.dir)).toBe(false);
    expect(() => p.cleanup()).not.toThrow();
  });

  test('a write failure never throws: the Run starts without sub-agents and a warning explains why', () => {
    const root = tmp();
    const blocker = path.join(root, 'file');
    fs.writeFileSync(blocker, 'x');
    const p = prepareSubAgents(input({ dir: path.join(blocker, 'subagents') }));
    expect(p.args).toEqual([]);
    expect(p.exposed).toEqual([]);
    expect(p.warnings.join('\n')).toMatch(/claude-code.*sub-agents.*could not be prepared/i);
  });

  test('two preparations with different dirs do not interfere', () => {
    const a = input();
    const b = input();
    const pa = prepareSubAgents(a);
    const pb = prepareSubAgents(b);
    pa.cleanup();
    expect(fs.existsSync(b.dir)).toBe(true);
    pb.cleanup();
  });

  test('never writes anywhere but its dir (AC39, AC42)', () => {
    const i = input();
    const root = path.dirname(path.dirname(path.dirname(i.dir)));
    fs.mkdirSync(path.dirname(i.dir), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(i.dir), 'transcript.md'), 'keep');
    const p = prepareSubAgents(i);
    expect(fs.readdirSync(root)).toEqual(['runs']);
    expect(fs.readdirSync(path.dirname(i.dir)).sort()).toEqual(['subagents', 'transcript.md']);
    p.cleanup();
  });
});

describe('Claude Code (one-shot)', () => {
  test('translates to --agents <file> with depth limit env', () => {
    const i = input({
      agents: [agent('reviewer', { allowAllTools: false, allowedTools: ['Read', 'Grep'], blockedTools: ['Edit'] })],
      denyTools: [],
    });
    const p = prepareSubAgents(i);
    const file = path.join(i.dir, 'agents.json');
    expect(p.args).toEqual(['--agents', file]);
    expect(p.env).toEqual({ CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1' });
    expect(read(file)).toEqual({
      reviewer: {
        description: 'reviewer description',
        prompt: 'Instructions of reviewer',
        tools: ['Read', 'Grep'],
        disallowedTools: ['Edit', 'Agent'],
      },
    });
    expect(p.warnings).toEqual([]);
    p.cleanup();
  });

  test('allow-all sub-agent omits tools; denyTools and Run agent blocks are merged (AC41/AC44)', () => {
    const i = input({
      agents: [agent('reviewer', { blockedTools: ['Edit'] })],
      runAgent: agent('developer', { blockedTools: ['Write'] }),
      denyTools: ['WebFetch'],
    });
    const p = prepareSubAgents(i);
    const entry = read(path.join(i.dir, 'agents.json')).reviewer!;
    expect(entry.tools).toBeUndefined();
    expect(entry.disallowedTools).toEqual(['Edit', 'Write', 'WebFetch', 'Agent']);
    p.cleanup();
  });

  test('model is never translated', () => {
    const i = input({ agents: [agent('reviewer')] });
    const p = prepareSubAgents(i);
    expect(read(path.join(i.dir, 'agents.json')).reviewer).not.toHaveProperty('model');
    p.cleanup();
  });

  test('argument patterns in a block list warn (whole tool is denied) but the agent is exposed', () => {
    const p = prepareSubAgents(input({ agents: [agent('reviewer', { blockedTools: ['Bash(git push *)'] })] }));
    expect(p.exposed).toEqual(['reviewer']);
    expect(p.warnings).toHaveLength(1);
    expect(p.warnings[0]).toMatch(/claude-code/);
    expect(p.warnings[0]).toMatch(/Bash\(git push \*\)/);
    p.cleanup();
  });

  test('an empty allow-list intersection withholds the sub-agent', () => {
    const p = prepareSubAgents(
      input({
        agents: [agent('reviewer', { allowAllTools: false, allowedTools: ['Bash'] })],
        runAgent: agent('developer', { allowAllTools: false, allowedTools: ['Read'] }),
      }),
    );
    expect(p.exposed).toEqual([]);
    expect(p.withheld[0]?.name).toBe('reviewer');
    expect(p.withheld[0]?.reason).toMatch(/no tool/i);
    p.cleanup();
  });
});

describe('Claude Code (interactive)', () => {
  test('hands the agents to ACP session/new _meta; no files, no args', () => {
    const i = input({ mode: 'interactive', agents: [agent('reviewer', { blockedTools: ['Edit'] })] });
    const p = prepareSubAgents(i);
    expect(p.args).toEqual([]);
    expect(p.env).toEqual({ CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1' });
    expect(p.sessionMeta).toEqual({
      claudeCode: {
        options: {
          agents: {
            reviewer: {
              description: 'reviewer description',
              prompt: 'Instructions of reviewer',
              disallowedTools: ['Edit', 'Agent'],
            },
          },
        },
      },
    });
    expect(fs.existsSync(i.dir)).toBe(false);
    p.cleanup();
  });
});

describe('pi', () => {
  test('loads the Automator extension and writes a per-run manifest and prompt files', () => {
    const i = input({
      provider: 'pi',
      model: 'prov/model',
      piBin: '/usr/bin/pi',
      agents: [agent('reviewer', { allowAllTools: false, allowedTools: ['read', 'grep'], blockedTools: ['bash'] })],
      denyTools: ['write'],
    });
    const p = prepareSubAgents(i);
    const manifestPath = path.join(i.dir, 'manifest.json');
    expect(p.args[0]).toBe('-e');
    expect(p.args[1]).toMatch(/piSubagentExtension\.mjs$/);
    expect(fs.existsSync(p.args[1]!)).toBe(true);
    expect(p.env).toEqual({ AUTOMATOR_SUBAGENTS: manifestPath });
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      bin: string;
      model: string;
      agents: {
        name: string;
        description: string;
        promptFile: string;
        tools: string[] | null;
        excludeTools: string[];
      }[];
    };
    expect(manifest.bin).toBe('/usr/bin/pi');
    expect(manifest.model).toBe('prov/model');
    expect(manifest.agents).toEqual([
      {
        name: 'reviewer',
        description: 'reviewer description',
        promptFile: path.join(i.dir, 'prompts', 'reviewer.md'),
        tools: ['read', 'grep'],
        excludeTools: ['bash', 'write'],
      },
    ]);
    expect(fs.readFileSync(path.join(i.dir, 'prompts', 'reviewer.md'), 'utf8')).toBe('Instructions of reviewer');
    expect(p.warnings).toEqual([]);
    p.cleanup();
    expect(fs.existsSync(i.dir)).toBe(false);
  });

  test('an agent named manifest.json cannot overwrite the manifest', () => {
    const i = input({ provider: 'pi', agents: [agent('manifest.json')] });
    const p = prepareSubAgents(i);
    expect(() => JSON.parse(fs.readFileSync(path.join(i.dir, 'manifest.json'), 'utf8'))).not.toThrow();
    expect(fs.readFileSync(path.join(i.dir, 'prompts', 'manifest.json.md'), 'utf8')).toBe(
      'Instructions of manifest.json',
    );
    p.cleanup();
  });

  test('allow-all sub-agent has tools: null; unknown allowed tool names warn', () => {
    const p = prepareSubAgents(
      input({
        provider: 'pi',
        agents: [agent('a'), agent('b', { allowAllTools: false, allowedTools: ['read', 'Read(x)'] })],
      }),
    );
    expect(p.exposed).toEqual(['a', 'b']);
    expect(p.warnings).toHaveLength(1);
    expect(p.warnings[0]).toMatch(/pi.*Read\(x\)/);
    p.cleanup();
  });

  test('interactive mode is the same (extension + env), no session meta', () => {
    const p = prepareSubAgents(input({ provider: 'pi', mode: 'interactive' }));
    expect(p.args[0]).toBe('-e');
    expect(p.env.AUTOMATOR_SUBAGENTS).toBeDefined();
    expect(p.sessionMeta).toBeUndefined();
    p.cleanup();
  });
});

describe('opencode', () => {
  test('writes agents/<name>.md under OPENCODE_CONFIG_DIR and starts a private server', () => {
    const i = input({
      provider: 'opencode',
      agents: [agent('reviewer', { allowAllTools: false, allowedTools: ['read'], blockedTools: ['bash'] })],
    });
    const p = prepareSubAgents(i);
    expect(p.leadingArgs).toEqual(['--standalone']);
    expect(p.env).toEqual({ OPENCODE_CONFIG_DIR: i.dir });
    const text = fs.readFileSync(path.join(i.dir, 'agents', 'reviewer.md'), 'utf8');
    expect(text).toMatch(/^---\n/);
    expect(text).toContain('description: "reviewer description"');
    expect(text).toContain('mode: subagent');
    expect(text.endsWith('---\nInstructions of reviewer\n')).toBe(true);
    const permissions = JSON.parse(/permissions: (.*)\n/.exec(text)![1]!) as { action: string; effect: string }[];
    // Last matching rule wins: denies (block list, depth) come after the allow rules.
    expect(permissions).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'read', resource: '*', effect: 'allow' },
      { action: 'bash', resource: '*', effect: 'deny' },
      { action: 'subagent', resource: '*', effect: 'deny' },
    ]);
    p.cleanup();
  });

  test('unknown action names and patterns warn; the sub-agent is still exposed', () => {
    const p = prepareSubAgents(
      input({ provider: 'opencode', agents: [agent('reviewer', { blockedTools: ['Bash(git *)', 'weirdtool'] })] }),
    );
    expect(p.exposed).toEqual(['reviewer']);
    expect(p.warnings.join('\n')).toMatch(/opencode.*Bash\(git \*\)/);
    expect(p.warnings.join('\n')).toMatch(/opencode.*weirdtool/);
    p.cleanup();
  });

  test('a description with quotes and a body with --- survive', () => {
    const i = input({
      provider: 'opencode',
      agents: [agent('q', { description: 'say "hi"\nnow', instructions: 'a\n---\nb' })],
    });
    const p = prepareSubAgents(i);
    const text = fs.readFileSync(path.join(i.dir, 'agents', 'q.md'), 'utf8');
    expect(text).toContain('description: "say \\"hi\\"\\nnow"');
    expect(text).toContain('a\n---\nb');
    p.cleanup();
  });

  test('opencode v1 is unsupported (schema differs)', () => {
    const p = prepareSubAgents(input({ provider: 'opencode', providerVersion: '1.4.0' }));
    expect(p.exposed).toEqual([]);
    expect(p.args).toEqual([]);
    expect(p.notes.join('\n')).toMatch(/opencode.*v2/i);
    p.cleanup();
  });

  test('interactive opencode (ACP has no --standalone) is a documented limitation', () => {
    const i = input({ provider: 'opencode', mode: 'interactive' });
    const p = prepareSubAgents(i);
    expect(p.exposed).toEqual([]);
    expect(p.env).toEqual({});
    expect(p.notes.join('\n')).toMatch(/opencode/);
    expect(fs.existsSync(i.dir)).toBe(false);
  });
});

describe('Copilot and Codex: documented no-sub-agents limitation (AC39)', () => {
  for (const provider of ['copilot', 'codex'] as const) {
    test(`${provider}: Run still starts, nothing materialized, a note is produced`, () => {
      const i = input({ provider });
      const p = prepareSubAgents(i);
      expect(p.args).toEqual([]);
      expect(p.leadingArgs).toEqual([]);
      expect(p.env).toEqual({});
      expect(p.exposed).toEqual([]);
      expect(p.withheld.map((w) => w.name).sort()).toEqual(['planner', 'reviewer']);
      expect(p.notes).toHaveLength(1);
      expect(p.notes[0]).toMatch(new RegExp(provider, 'i'));
      expect(p.notes[0]).toMatch(/no sub-agents|not supported/i);
      expect(fs.existsSync(i.dir)).toBe(false);
      p.cleanup();
    });

    test(`${provider}: is marked unsupported in the support table (flip to enable later)`, () => {
      expect(SUB_AGENT_SUPPORT[provider].oneShot).toBe(false);
      expect(SUB_AGENT_SUPPORT[provider].interactive).toBe(false);
      expect(SUB_AGENT_SUPPORT[provider].reason).toMatch(/\S/);
    });
  }

  test('no note when there is nothing to expose', () => {
    expect(prepareSubAgents(input({ provider: 'codex', agents: [] })).notes).toEqual([]);
  });
});
