import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FileAgentError,
  createAgentFile,
  deleteAgentFile,
  isValidAgentName,
  parseToolList,
  readAgentFolder,
  renameAgentFile,
  resolveAgentsDir,
  writeAgentFile,
} from './fileAgentStore';

const FIXTURES = path.resolve(__dirname, '../../../../test/fixtures/agents');

let root: string;
let dir: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-files-')));
  dir = path.join(root, 'agents');
  fs.mkdirSync(dir);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const put = (name: string, content: string | Buffer) => fs.writeFileSync(path.join(dir, name), content);
const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8');
const names = (r: { agents: { name: string }[] }) => r.agents.map((a) => a.name).sort();

describe('AC1 listing', () => {
  it('lists *.md files directly in the folder with name, description, body and policy', () => {
    put('a.md', '---\nname: alpha\ndescription: Does A\n---\nBody A\n');
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'nested.md'), 'x');
    put('.hidden.md', 'x');
    put('README.md', 'x');
    put('notes.txt', 'x');
    fs.mkdirSync(path.join(dir, 'dir.md'));
    const r = readAgentFolder(dir);
    expect(r.agents).toHaveLength(1);
    expect(r.agents[0]).toMatchObject({
      name: 'alpha',
      description: 'Does A',
      instructions: 'Body A',
      allowAllTools: true,
      allowedTools: [],
      blockedTools: [],
      source: 'file',
      path: path.join(dir, 'a.md'),
    });
    expect(r.agents[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.invalid).toEqual([]);
    expect(r.duplicates).toEqual([]);
  });
});

describe('AC2 name source', () => {
  it('falls back to the file stem and treats a file without frontmatter as all instructions', () => {
    put('plain.md', '# Just text\n\nmore\n');
    put('nameless.md', '---\ndescription: d\n---\nB');
    const r = readAgentFolder(dir);
    expect(names(r)).toEqual(['nameless', 'plain']);
    expect(r.agents.find((a) => a.name === 'plain')!.instructions).toBe('# Just text\n\nmore');
  });
});

describe('AC3 folder resolution', () => {
  it('returns empty for a missing folder', () => {
    expect(readAgentFolder(path.join(root, 'nope'))).toEqual({ agents: [], invalid: [], duplicates: [] });
  });
  it('expands ~ and resolves relative paths against configDir', () => {
    expect(resolveAgentsDir('~/.agents/agents', { homeDir: '/h', configDir: '/c' })).toBe('/h/.agents/agents');
    expect(resolveAgentsDir('~', { homeDir: '/h', configDir: '/c' })).toBe('/h');
    expect(resolveAgentsDir('agents', { homeDir: '/h', configDir: '/c' })).toBe('/c/agents');
    expect(resolveAgentsDir('/abs/x', { homeDir: '/h', configDir: '/c' })).toBe('/abs/x');
  });
  it('readAgentFolder resolves the folder itself', () => {
    put('a.md', 'hi');
    expect(names(readAgentFolder('agents', { configDir: root }))).toEqual(['a']);
  });
});

describe('AC4 invalid files', () => {
  it('reports unparsable frontmatter, invalid names and oversized files without affecting others', () => {
    put('good.md', 'ok');
    put('broken.md', '---\nname: [unclosed\n---\nb');
    put('badname.md', '---\nname: has space\n---\nb');
    put('slash.md', '---\nname: a/b\n---\nb');
    put('dotdot.md', '---\nname: ..\n---\nb');
    put('not map.md', 'x');
    put('scalar.md', '---\njust text\n---\nb');
    put('big.md', Buffer.alloc(300 * 1024, 'a'));
    const r = readAgentFolder(dir);
    expect(names(r)).toEqual(['good']);
    const byFile = Object.fromEntries(r.invalid.map((i) => [path.basename(i.path), i.reason]));
    expect(Object.keys(byFile).sort()).toEqual([
      'badname.md',
      'big.md',
      'broken.md',
      'dotdot.md',
      'not map.md',
      'scalar.md',
      'slash.md',
    ]);
    expect(byFile['broken.md']).toMatch(/frontmatter/i);
    expect(byFile['badname.md']).toMatch(/name/i);
    expect(byFile['big.md']).toMatch(/size|large/i);
  });
  it('parses BOM and CRLF files', () => {
    put('crlf.md', '﻿---\r\nname: win\r\ndescription: d\r\nallowedTools: [Read]\r\n---\r\nLine1\r\nLine2\r\n');
    const [a] = readAgentFolder(dir).agents;
    expect(a).toMatchObject({ name: 'win', description: 'd', allowedTools: ['Read'], instructions: 'Line1\nLine2' });
  });
});

describe('AC5 duplicates', () => {
  it('reports both files and selects neither (case-insensitive)', () => {
    put('one.md', '---\nname: Same\n---\na');
    put('two.md', '---\nname: same\n---\nb');
    put('three.md', 'c');
    const r = readAgentFolder(dir);
    expect(names(r)).toEqual(['three']);
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0]!.name.toLowerCase()).toBe('same');
    expect(r.duplicates[0]!.paths.map((p) => path.basename(p)).sort()).toEqual(['one.md', 'two.md']);
  });
  it('treats a frontmatter-less stem clash as a duplicate too', () => {
    put('x.md', '---\nname: y\n---\n');
    put('y.md', 'z');
    expect(readAgentFolder(dir).duplicates).toHaveLength(1);
  });
});

describe('AC6 tool policy', () => {
  it('parseToolList accepts lists and comma strings, verbatim names', () => {
    expect(parseToolList(['Read', ' Grep '])).toEqual(['Read', 'Grep']);
    expect(parseToolList('Read, Grep ,mcp__x__y')).toEqual(['Read', 'Grep', 'mcp__x__y']);
    expect(parseToolList(undefined)).toBeUndefined();
  });
  it('no keys allow all; list and string forms; tools aliases allowedTools', () => {
    put('none.md', 'x');
    put('list.md', '---\nallowedTools: [Read, Grep]\nblockedTools:\n  - Bash\n---\n');
    put('str.md', '---\nallowedTools: "Read, Grep"\nblockedTools: Bash, Edit\n---\n');
    put('alias.md', '---\ntools: Read, Write\n---\n');
    put('onlyblock.md', '---\nblockedTools: [Bash]\n---\n');
    const by = Object.fromEntries(readAgentFolder(dir).agents.map((a) => [a.name, a]));
    expect(by.none).toMatchObject({ allowAllTools: true, allowedTools: [], blockedTools: [] });
    expect(by.list).toMatchObject({ allowAllTools: false, allowedTools: ['Read', 'Grep'], blockedTools: ['Bash'] });
    expect(by.str).toMatchObject({
      allowAllTools: false,
      allowedTools: ['Read', 'Grep'],
      blockedTools: ['Bash', 'Edit'],
    });
    expect(by.alias).toMatchObject({ allowAllTools: false, allowedTools: ['Read', 'Write'] });
    expect(by.onlyblock).toMatchObject({ allowAllTools: true, blockedTools: ['Bash'] });
  });
  it('reports a malformed policy value as invalid', () => {
    put('bad.md', '---\nallowedTools: 5\n---\n');
    expect(readAgentFolder(dir).invalid).toHaveLength(1);
  });
});

describe('AC7 no stale cache', () => {
  it('picks up edits between two calls', () => {
    put('a.md', '---\nname: a\n---\none');
    expect(readAgentFolder(dir).agents[0]!.instructions).toBe('one');
    put('a.md', '---\nname: a\n---\ntwo');
    expect(readAgentFolder(dir).agents[0]!.instructions).toBe('two');
    put('b.md', 'new');
    expect(names(readAgentFolder(dir))).toEqual(['a', 'b']);
  });
});

describe('AC8 real fixtures', () => {
  it('loads the 7 existing files unmodified', () => {
    const r = readAgentFolder(FIXTURES);
    expect(r.invalid).toEqual([]);
    expect(names(r)).toEqual([
      'tl-developer',
      'tl-plan-checker',
      'tl-planner',
      'tl-reviewer',
      'tl-test-author',
      'tl-tester',
      'tl-tracker-ops',
    ]);
    const dev = r.agents.find((a) => a.name === 'tl-developer')!;
    expect(dev.description).toBe('Implements to make tests pass, adds extra tests');
    expect(dev.instructions.startsWith('# Role: developer (TDD, green phase)')).toBe(true);
    expect(dev.extra).toEqual({ model: 'github-copilot/claude-sonnet-5.5', capability: 'all' });
    expect(dev.allowAllTools).toBe(true);
    const tester = r.agents.find((a) => a.name === 'tl-tester')!;
    expect(tester.extra).toMatchObject({ capability: 'execute', runtime: 'process' });
    expect(tester.allowAllTools).toBe(true);
    for (const a of r.agents) {
      const raw = fs.readFileSync(a.path, 'utf8');
      expect(raw.includes(a.instructions)).toBe(true);
    }
  });
});

describe('AC9 empty body', () => {
  it('lists the agent with empty instructions', () => {
    put('e.md', '---\nname: e\n---\n\n  \n');
    expect(readAgentFolder(dir).agents[0]).toMatchObject({ name: 'e', instructions: '' });
  });
});

describe('AC19 round trip', () => {
  const original =
    '---\n# leading comment\nname: tl-planner   # identity\ndescription: Old\nmodel: x/y\nzeta: [1, 2]\ncapability: all\n---\n\n# Body\n\ntext  \n';
  it('keeps unknown keys, order, comments and body when editing', () => {
    put('p.md', original);
    const a = readAgentFolder(dir).agents[0]!;
    const saved = writeAgentFile(a, { description: 'New' }, { dir });
    expect(read('p.md')).toBe(original.replace('description: Old', 'description: New'));
    expect(saved.description).toBe('New');
    expect(saved.hash).not.toBe(a.hash);
  });
  it('is byte-identical when nothing changes', () => {
    put('p.md', original);
    const a = readAgentFolder(dir).agents[0]!;
    writeAgentFile(a, {}, { dir });
    expect(read('p.md')).toBe(original);
  });
  it('replaces the body and keeps frontmatter intact', () => {
    put('p.md', original);
    const a = readAgentFolder(dir).agents[0]!;
    writeAgentFile(a, { instructions: 'Fresh body' }, { dir });
    const out = read('p.md');
    expect(out.startsWith(original.slice(0, original.indexOf('\n---\n', 4) + 5))).toBe(true);
    expect(readAgentFolder(dir).agents[0]!.instructions).toBe('Fresh body');
  });
  it('sets and removes tool policy keys, preserving the rest', () => {
    put('p.md', original);
    let a = readAgentFolder(dir).agents[0]!;
    a = writeAgentFile(a, { allowAllTools: false, allowedTools: ['Read'], blockedTools: ['Bash'] }, { dir });
    expect(a).toMatchObject({ allowAllTools: false, allowedTools: ['Read'], blockedTools: ['Bash'] });
    expect(a.extra).toMatchObject({ model: 'x/y', zeta: [1, 2], capability: 'all' });
    expect(read('p.md')).toContain('# leading comment');
    a = writeAgentFile(a, { allowAllTools: true, blockedTools: [] }, { dir });
    expect(a).toMatchObject({ allowAllTools: true, allowedTools: [], blockedTools: [] });
    expect(read('p.md')).not.toMatch(/allowedTools|blockedTools/);
  });
  it('writes to the tools alias key when that is what the file uses, preserving CRLF', () => {
    put('c.md', '---\r\nname: c\r\ntools: Read\r\n---\r\nBody\r\n');
    const a = readAgentFolder(dir).agents[0]!;
    writeAgentFile(a, { allowedTools: ['Read', 'Grep'] }, { dir });
    const out = read('c.md');
    expect(out).toMatch(/tools: .*Grep/);
    expect(out).not.toMatch(/allowedTools/);
    expect(out.replace(/\r\n/g, '')).not.toMatch(/\n/);
  });
  it('adds frontmatter to a file without any', () => {
    put('plain.md', 'Just body\n');
    const a = readAgentFolder(dir).agents[0]!;
    writeAgentFile(a, { description: 'D' }, { dir });
    expect(read('plain.md')).toMatch(/^---\n[\s\S]*description: D[\s\S]*\n---\n[\s\S]*Just body/);
    expect(readAgentFolder(dir).agents[0]).toMatchObject({
      name: 'plain',
      description: 'D',
      instructions: 'Just body',
    });
  });
});

describe('AC20 atomic save and conflicts', () => {
  it('fails with CONFLICT when the file changed since load, without overwriting', () => {
    put('a.md', '---\nname: a\n---\none');
    const a = readAgentFolder(dir).agents[0]!;
    put('a.md', '---\nname: a\n---\nchanged elsewhere');
    expect(() => writeAgentFile(a, { description: 'x' }, { dir })).toThrowError(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(read('a.md')).toContain('changed elsewhere');
  });
  it('fails with CONFLICT when only the mtime moved', () => {
    put('a.md', 'one');
    const a = readAgentFolder(dir).agents[0]!;
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(dir, 'a.md'), later, later);
    expect(() => writeAgentFile(a, { description: 'x' }, { dir })).toThrowError(FileAgentError);
  });
  it('fails with CONFLICT when the file was deleted', () => {
    put('a.md', 'one');
    const a = readAgentFolder(dir).agents[0]!;
    fs.rmSync(path.join(dir, 'a.md'));
    expect(() => writeAgentFile(a, { description: 'x' }, { dir })).toThrowError(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
  });
  it('leaves no temp files behind and chains saves using the returned agent', () => {
    put('a.md', 'one');
    let a = readAgentFolder(dir).agents[0]!;
    a = writeAgentFile(a, { description: 'x' }, { dir });
    writeAgentFile(a, { description: 'y' }, { dir });
    expect(fs.readdirSync(dir)).toEqual(['a.md']);
  });
  it('a failed rename leaves the original intact and removes the temp file', () => {
    put('a.md', 'one');
    const a = readAgentFolder(dir).agents[0]!;
    const orig = fs.renameSync;
    (fs as { renameSync: unknown }).renameSync = () => {
      throw new Error('boom');
    };
    try {
      expect(() => writeAgentFile(a, { description: 'x' }, { dir })).toThrow('boom');
    } finally {
      (fs as { renameSync: unknown }).renameSync = orig;
    }
    expect(read('a.md')).toBe('one');
    expect(fs.readdirSync(dir)).toEqual(['a.md']);
  });
});

describe('AC21 symlinks', () => {
  it('keeps a symlinked agent file and writes to its target (inside the folder)', () => {
    put('.target.md', '---\nname: t\n---\none');
    fs.symlinkSync('.target.md', path.join(dir, 'link.md'));
    const r = readAgentFolder(dir);
    const link = r.agents.find((a) => a.path === path.join(dir, 'link.md'));
    expect(link).toBeDefined();
    writeAgentFile(link!, { description: 'via link' }, { dir });
    expect(fs.lstatSync(path.join(dir, 'link.md')).isSymbolicLink()).toBe(true);
    expect(read('.target.md')).toContain('description: via link');
  });
  it('ignores and reports a file link that escapes the folder', () => {
    const outside = path.join(root, 'outside.md');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(dir, 'esc.md'));
    const r = readAgentFolder(dir);
    expect(r.agents).toEqual([]);
    expect(r.invalid[0]!.reason).toMatch(/outside/i);
  });
  it('allows the folder itself to be a link, including writes', () => {
    const real = path.join(root, 'real');
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, 'a.md'), 'one');
    const link = path.join(root, 'linkdir');
    fs.symlinkSync(real, link);
    const r = readAgentFolder(link);
    expect(names(r)).toEqual(['a']);
    writeAgentFile(r.agents[0]!, { description: 'd' }, { dir: link });
    expect(fs.readFileSync(path.join(real, 'a.md'), 'utf8')).toContain('description: d');
    createAgentFile(link, { name: 'b', instructions: 'x' });
    expect(fs.existsSync(path.join(real, 'b.md'))).toBe(true);
  });
  it('refuses to write through a link that points outside the folder', () => {
    put('a.md', 'one');
    const a = readAgentFolder(dir).agents[0]!;
    const outside = path.join(root, 'outside.md');
    fs.writeFileSync(outside, 'secret');
    fs.rmSync(path.join(dir, 'a.md'));
    fs.symlinkSync(outside, path.join(dir, 'a.md'));
    expect(() => writeAgentFile({ ...a, hash: a.hash }, { description: 'x' }, { dir })).toThrowError(FileAgentError);
    expect(fs.readFileSync(outside, 'utf8')).toBe('secret');
  });
});

describe('AC22 names', () => {
  it('validates names', () => {
    for (const ok of ['a', 'A1', 'tl-planner', 'a.b_c-d', '9x']) expect(isValidAgentName(ok)).toBe(true);
    for (const bad of ['', '.hidden', '-x', '_x', 'a b', 'a/b', '..', '../x', 'a\\b', 'é', 'a\n'])
      expect(isValidAgentName(bad)).toBe(false);
  });
  it('create rejects invalid names and never writes outside the folder', () => {
    for (const bad of ['../evil', 'a/b', '..', '.x', '']) {
      expect(() => createAgentFile(dir, { name: bad, instructions: 'x' })).toThrowError(
        expect.objectContaining({ code: 'INVALID_NAME' }),
      );
    }
    expect(fs.readdirSync(root)).toEqual(['agents']);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('rename rejects invalid names', () => {
    put('a.md', 'x');
    const a = readAgentFolder(dir).agents[0]!;
    expect(() => renameAgentFile(a, '../x', { dir })).toThrowError(expect.objectContaining({ code: 'INVALID_NAME' }));
  });
  it('refuses to touch an agent whose path is outside the folder', () => {
    put('a.md', 'x');
    const a = readAgentFolder(dir).agents[0]!;
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    expect(() => writeAgentFile(a, { description: 'x' }, { dir: other })).toThrowError(FileAgentError);
    expect(() => deleteAgentFile(a, { dir: other })).toThrowError(FileAgentError);
    expect(fs.existsSync(path.join(dir, 'a.md'))).toBe(true);
  });
});

describe('AC18 create', () => {
  it('creates the folder and writes <name>.md in the documented format', () => {
    const fresh = path.join(root, 'new', 'agents');
    const a = createAgentFile(fresh, {
      name: 'tl-x',
      description: 'Desc',
      instructions: 'Do things',
      allowAllTools: false,
      allowedTools: ['Read'],
      blockedTools: ['Bash'],
    });
    const text = fs.readFileSync(path.join(fresh, 'tl-x.md'), 'utf8');
    expect(text).toBe(
      '---\nname: tl-x\ndescription: Desc\nallowedTools:\n  - Read\nblockedTools:\n  - Bash\n---\nDo things\n',
    );
    expect(a).toMatchObject({ name: 'tl-x', description: 'Desc', allowedTools: ['Read'], instructions: 'Do things' });
    expect(readAgentFolder(fresh).agents[0]!.hash).toBe(a.hash);
  });
  it('always writes a description so Claude Code and Copilot can see the agent', () => {
    const a = createAgentFile(dir, { name: 'nodesc', instructions: 'x' });
    expect(a.description).toBe('Automator agent nodesc');
    const raw = fs.readFileSync(path.join(dir, 'nodesc.md'), 'utf8');
    const front = /^---\n([\s\S]*?)\n---/.exec(raw)![1]!;
    expect(front).toContain('name: nodesc');
    expect(front).toContain('description: Automator agent nodesc');
  });
  it('never overwrites an existing file (case-insensitive)', () => {
    put('Dup.md', 'x');
    expect(() => createAgentFile(dir, { name: 'dup', instructions: 'y' })).toThrowError(
      expect.objectContaining({ code: 'NAME_TAKEN' }),
    );
    expect(read('Dup.md')).toBe('x');
  });
});

describe('AC25 rename', () => {
  it('changes the frontmatter name and renames the file when the stem equalled the old name', () => {
    put('old.md', '---\nname: old   # c\nmodel: m\n---\nB');
    const a = readAgentFolder(dir).agents[0]!;
    const r = renameAgentFile(a, 'new', { dir });
    expect(r).toMatchObject({ name: 'new', path: path.join(dir, 'new.md') });
    expect(fs.existsSync(path.join(dir, 'old.md'))).toBe(false);
    expect(read('new.md')).toBe('---\nname: new   # c\nmodel: m\n---\nB');
  });
  it('keeps the file name when the stem differed', () => {
    put('file.md', '---\nname: old\n---\nB');
    const a = readAgentFolder(dir).agents[0]!;
    const r = renameAgentFile(a, 'new', { dir });
    expect(r.path).toBe(path.join(dir, 'file.md'));
    expect(readAgentFolder(dir).agents[0]!.name).toBe('new');
  });
  it('adds a name key to a frontmatter-less file and renames it', () => {
    put('old.md', 'Body');
    const r = renameAgentFile(readAgentFolder(dir).agents[0]!, 'new', { dir });
    expect(r.path).toBe(path.join(dir, 'new.md'));
    expect(readAgentFolder(dir).agents[0]).toMatchObject({ name: 'new', instructions: 'Body' });
  });
  it('never renames onto an existing file and changes nothing', () => {
    put('old.md', '---\nname: old\n---\nB');
    put('New.md', 'other');
    const a = readAgentFolder(dir).agents.find((x) => x.name === 'old')!;
    expect(() => renameAgentFile(a, 'new', { dir })).toThrowError(expect.objectContaining({ code: 'NAME_TAKEN' }));
    expect(read('old.md')).toBe('---\nname: old\n---\nB');
    expect(read('New.md')).toBe('other');
  });
  it('detects conflicts', () => {
    put('old.md', 'B');
    const a = readAgentFolder(dir).agents[0]!;
    put('old.md', 'C');
    expect(() => renameAgentFile(a, 'new', { dir })).toThrowError(expect.objectContaining({ code: 'CONFLICT' }));
  });
});

describe('AC26 delete', () => {
  it('removes the file (the link itself for symlinks, not the target)', () => {
    put('a.md', 'x');
    put('.t.md', 'y');
    fs.symlinkSync('.t.md', path.join(dir, 'l.md'));
    const r = readAgentFolder(dir);
    deleteAgentFile(
      r.agents.find((a) => a.path.endsWith('a.md'))!,
      { dir },
    );
    deleteAgentFile(
      r.agents.find((a) => a.path.endsWith('l.md'))!,
      { dir },
    );
    expect(fs.readdirSync(dir)).toEqual(['.t.md']);
  });
});

describe('lenient frontmatter (real files with unquoted colons)', () => {
  const raw = '---\nname: tl-ops\ndescription: Jira/GitHub: fetch source, push\nmodel: m\n---\nBody\n';
  it('reads values containing ": " as raw strings', () => {
    put('ops.md', raw);
    expect(readAgentFolder(dir).agents[0]).toMatchObject({
      name: 'tl-ops',
      description: 'Jira/GitHub: fetch source, push',
    });
  });
  it('edits them without damaging other lines', () => {
    put('ops.md', raw);
    let a = readAgentFolder(dir).agents[0]!;
    a = writeAgentFile(a, { blockedTools: ['Bash'], description: 'New: d' }, { dir });
    expect(a).toMatchObject({ description: 'New: d', blockedTools: ['Bash'], extra: { model: 'm' } });
    expect(read('ops.md')).toContain('model: m\n');
    renameAgentFile(a, 'tl-ops2', { dir });
    expect(readAgentFolder(dir).agents[0]).toMatchObject({ name: 'tl-ops2', instructions: 'Body' });
  });
  it('still rejects structurally broken frontmatter', () => {
    put('b.md', '---\nname: [unclosed\n---\n');
    expect(readAgentFolder(dir).invalid).toHaveLength(1);
  });
});

describe('review fixes', () => {
  it('case-only rename keeps the file and updates the name', () => {
    put('a.md', '---\nname: a\n---\nBody');
    const r = renameAgentFile(readAgentFolder(dir).agents[0]!, 'A', { dir });
    expect(r.name).toBe('A');
    expect(fs.readdirSync(dir)).toEqual(['A.md']);
    expect(readAgentFolder(dir).agents[0]).toMatchObject({ name: 'A', instructions: 'Body' });
  });

  const lenientRaw = '---\nname: tl-ops\ndescription: Jira/GitHub: fetch source, push\nmodel: m\n---\nBody\n';
  it('saves tool policy and multi-line descriptions on lenient files and the agent stays readable', () => {
    put('ops.md', lenientRaw);
    let a = readAgentFolder(dir).agents[0]!;
    a = writeAgentFile(
      a,
      { allowAllTools: false, allowedTools: ['Read', 'Bash(git:*)'], blockedTools: ['Edit'] },
      { dir },
    );
    expect(a).toMatchObject({
      allowedTools: ['Read', 'Bash(git:*)'],
      blockedTools: ['Edit'],
      description: 'Jira/GitHub: fetch source, push',
    });
    writeAgentFile(a, { description: 'line1\nline2: x' }, { dir });
    expect(readAgentFolder(dir).agents[0]).toMatchObject({
      description: 'line1\nline2: x',
      allowedTools: ['Read', 'Bash(git:*)'],
    });
    expect(readAgentFolder(dir).invalid).toEqual([]);
  });
  it('create and rename detect frontmatter name clashes in the folder', () => {
    put('other.md', '---\nname: b\n---\nx');
    put('a.md', 'y');
    expect(() => createAgentFile(dir, { name: 'B', instructions: 'z' })).toThrowError(
      expect.objectContaining({ code: 'NAME_TAKEN' }),
    );
    const a = readAgentFolder(dir).agents.find((x) => x.name === 'a')!;
    expect(() => renameAgentFile(a, 'b', { dir })).toThrowError(expect.objectContaining({ code: 'NAME_TAKEN' }));
    expect(read('a.md')).toBe('y');
    expect(fs.readdirSync(dir).sort()).toEqual(['a.md', 'other.md']);
  });

  it('caps name length', () => {
    expect(isValidAgentName('a'.repeat(100))).toBe(true);
    expect(isValidAgentName('a'.repeat(101))).toBe(false);
    expect(() => createAgentFile(dir, { name: 'a'.repeat(300) })).toThrowError(
      expect.objectContaining({ code: 'INVALID_NAME' }),
    );
  });

  it('delete checks for conflicts', () => {
    put('a.md', 'one');
    const a = readAgentFolder(dir).agents[0]!;
    put('a.md', 'two');
    expect(() => deleteAgentFile(a, { dir })).toThrowError(expect.objectContaining({ code: 'CONFLICT' }));
    expect(fs.existsSync(path.join(dir, 'a.md'))).toBe(true);
  });

  it('reports a non-string description as invalid', () => {
    put('a.md', '---\ndescription: [1, 2]\n---\nx');
    const r = readAgentFolder(dir);
    expect(r.agents).toEqual([]);
    expect(r.invalid[0]!.reason).toMatch(/description/i);
  });
});
