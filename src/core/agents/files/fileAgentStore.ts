import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Document, isMap, isScalar, parseDocument, stringify, type Scalar } from 'yaml';

export const AGENT_FILE_MAX_BYTES = 256 * 1024;
const BOM = String.fromCharCode(0xfeff);
const MAX_NAME_LENGTH = 100;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HANDLED_KEYS = new Set(['name', 'description', 'allowedTools', 'blockedTools', 'tools']);

export type FileAgentErrorCode =
  'INVALID_NAME' | 'INVALID_FILE' | 'NAME_TAKEN' | 'CONFLICT' | 'NOT_FOUND' | 'OUTSIDE_DIR';

export class FileAgentError extends Error {
  constructor(
    readonly code: FileAgentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'FileAgentError';
  }
}

export type FolderOptions = { homeDir?: string; configDir?: string };

export type FileAgent = {
  name: string;
  description: string;
  instructions: string;
  allowAllTools: boolean;
  allowedTools: string[];
  blockedTools: string[];
  /** Frontmatter keys Automator does not interpret (model, capability, runtime, ...), kept verbatim. */
  extra: Record<string, unknown>;
  source: 'file';
  /** Path as listed (inside the agents folder; may be a link). */
  path: string;
  /** sha256 of the file bytes at load time. */
  hash: string;
  mtimeMs: number;
};

export type InvalidAgentFile = { path: string; reason: string };
export type DuplicateAgentName = { name: string; paths: string[] };
export type AgentFolder = { agents: FileAgent[]; invalid: InvalidAgentFile[]; duplicates: DuplicateAgentName[] };

export type AgentFileChanges = {
  description?: string;
  instructions?: string;
  allowAllTools?: boolean;
  allowedTools?: string[];
  blockedTools?: string[];
};

export type NewAgentFile = AgentFileChanges & { name: string };

export function isValidAgentName(name: string): boolean {
  return name.length <= MAX_NAME_LENGTH && NAME_PATTERN.test(name);
}

export function resolveAgentsDir(dir: string, options: FolderOptions = {}): string {
  const home = options.homeDir ?? os.homedir();
  if (dir === '~') return home;
  if (dir.startsWith('~/')) return path.join(home, dir.slice(2));
  if (path.isAbsolute(dir)) return path.normalize(dir);
  return path.resolve(options.configDir ?? process.cwd(), dir);
}

/** A YAML list or a comma-separated string; names are kept verbatim. Undefined when the key is absent. */
export function parseToolList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const parts = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : null;
  if (parts === null) throw new Error('must be a list or a comma-separated string');
  return parts
    .map((p) => {
      if (typeof p !== 'string') throw new Error('tool names must be strings');
      return p.trim();
    })
    .filter((p) => p !== '');
}

type Split = {
  /** Everything up to and including the closing frontmatter line, or '' when there is none. */
  head: string;
  /** Offsets of the YAML text inside the full text; null without frontmatter. */
  inner: { start: number; end: number } | null;
  body: string;
  eol: string;
};

const FENCE = /^---[ \t]*$/;

function splitFrontmatter(text: string): Split {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines: { start: number; end: number; next: number }[] = [];
  let pos = 0;
  while (pos <= text.length && lines.length < 100_000) {
    let nl = text.indexOf('\n', pos);
    const next = nl === -1 ? text.length : nl + 1;
    if (nl === -1) nl = text.length;
    const end = nl > pos && text[nl - 1] === '\r' ? nl - 1 : nl;
    lines.push({ start: pos, end, next });
    if (next >= text.length) break;
    pos = next;
    if (lines.length > 1 && FENCE.test(text.slice(lines[lines.length - 1]!.start, lines[lines.length - 1]!.end))) break;
  }
  const none: Split = { head: '', inner: null, body: text, eol };
  const first = lines[0];
  if (!first || !FENCE.test(text.slice(first.start, first.end))) return none;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (FENCE.test(text.slice(l.start, l.end))) {
      return {
        head: text.slice(0, l.next),
        inner: { start: first.next, end: l.start },
        body: text.slice(l.next),
        eol,
      };
    }
  }
  return none;
}

const LENIENT_LINE = /^([A-Za-z_][\w.-]*)[ \t]*:(?:[ \t]+(.*))?$/;

/**
 * Real-world files often hold unquoted values such as `description: Jira/Git: fetch source`, which strict YAML
 * rejects. For flat `key: value` frontmatter we fall back to reading each value as a raw string.
 */
function lenientParse(source: string): Record<string, unknown> | null {
  const data: Record<string, unknown> = {};
  for (const line of source.split(/\r?\n/)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const m = LENIENT_LINE.exec(line);
    if (!m) return null;
    const raw = (m[2] ?? '').trim();
    if (/^[[{"']/.test(raw)) {
      const sub = parseDocument(raw);
      if (sub.errors.length > 0) return null;
      data[m[1]!] = sub.toJS();
    } else {
      data[m[1]!] = raw.replace(/\s+#.*$/, '');
    }
  }
  return data;
}

function lenientEdit(source: string, changes: KeyChange[], eol: string): string {
  const lines = source === '' ? [] : source.split(/\r?\n/);
  const trailing = source.endsWith('\n');
  if (trailing) lines.pop();
  // Values must stay readable by lenientParse: one line, raw when safe, JSON-quoted otherwise.
  const scalar = (v: string) => (/^[[{"'&*!|>%@`#-]|\s#|[\n\r\0]|^\s|\s$/.test(v) || v === '' ? JSON.stringify(v) : v);
  const render = (c: KeyChange) =>
    typeof c.value === 'string'
      ? [`${c.key}: ${scalar(c.value)}`]
      : [`${c.key}: [${(c.value ?? []).map((v) => JSON.stringify(v)).join(', ')}]`];
  for (const c of changes) {
    const at = lines.findIndex((l) => LENIENT_LINE.exec(l)?.[1] === c.key);
    let end = at + 1;
    while (at !== -1 && end < lines.length && /^[ \t]+\S/.test(lines[end]!)) end++;
    if (c.value === null) {
      if (at !== -1) lines.splice(at, end - at);
    } else if (at !== -1) {
      lines.splice(at, end - at, ...render(c));
    } else if (c.key === 'name') {
      lines.unshift(...render(c));
    } else {
      lines.push(...render(c));
    }
  }
  return lines.length === 0 ? '' : lines.join(eol) + eol;
}

const normalizeBody = (body: string) => body.replace(/\r\n/g, '\n').trim();
const hashOf = (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex');

type Parsed = Omit<FileAgent, 'source' | 'path' | 'hash' | 'mtimeMs'>;

function parseAgentText(text: string, stem: string): Parsed | string {
  const split = splitFrontmatter(text.startsWith(BOM) ? text.slice(1) : text);
  let data: Record<string, unknown> = {};
  if (split.inner) {
    const source = (text.startsWith(BOM) ? text.slice(1) : text).slice(split.inner.start, split.inner.end);
    const doc = parseDocument(source);
    if (doc.errors.length > 0) {
      const lenient = lenientParse(source);
      if (lenient === null) return `Unparsable frontmatter: ${doc.errors[0]!.message.split('\n')[0]}`;
      data = lenient;
    } else {
      if (doc.contents !== null && !isMap(doc.contents)) return 'Frontmatter is not a mapping';
      data = (doc.toJS() as Record<string, unknown> | null) ?? {};
    }
  }
  const rawName = data.name;
  let name = stem;
  if (rawName !== undefined && rawName !== null && rawName !== '') {
    if (typeof rawName !== 'string') return 'Invalid name: must be a string';
    name = rawName.trim();
  }
  if (!isValidAgentName(name)) return `Invalid name "${name}"`;
  let allowed: string[] | undefined;
  let blocked: string[] | undefined;
  try {
    allowed = parseToolList(data.allowedTools ?? data.tools);
    blocked = parseToolList(data.blockedTools);
  } catch (e) {
    return `Invalid tool policy: ${(e as Error).message}`;
  }
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) if (!HANDLED_KEYS.has(k)) extra[k] = v;
  const description = data.description;
  if (description !== undefined && description !== null && typeof description !== 'string') {
    return 'Invalid description: must be a string';
  }
  return {
    name,
    description: description ?? '',
    instructions: normalizeBody(split.body),
    allowAllTools: allowed === undefined,
    allowedTools: allowed ?? [],
    blockedTools: blocked ?? [],
    extra,
  };
}

const within = (root: string, target: string) => target === root || target.startsWith(root + path.sep);

function loadAgent(listedPath: string, realFile: string): FileAgent | string {
  const stat = fs.statSync(realFile);
  if (stat.size > AGENT_FILE_MAX_BYTES) return `File too large (${stat.size} bytes, cap ${AGENT_FILE_MAX_BYTES})`;
  const buf = fs.readFileSync(realFile);
  const parsed = parseAgentText(buf.toString('utf8'), path.basename(listedPath).replace(/\.md$/i, ''));
  if (typeof parsed === 'string') return parsed;
  return { ...parsed, source: 'file', path: listedPath, hash: hashOf(buf), mtimeMs: stat.mtimeMs };
}

export function readAgentFolder(dir: string, options: FolderOptions = {}): AgentFolder {
  const resolved = resolveAgentsDir(dir, options);
  const result: AgentFolder = { agents: [], invalid: [], duplicates: [] };
  let realRoot: string;
  let entries: string[];
  try {
    realRoot = fs.realpathSync(resolved);
    entries = fs.readdirSync(realRoot).sort();
  } catch {
    return result;
  }
  const loaded: FileAgent[] = [];
  for (const entry of entries) {
    if (entry.startsWith('.') || !/\.md$/i.test(entry) || entry.toLowerCase() === 'readme.md') continue;
    const listed = path.join(resolved, entry);
    const actual = path.join(realRoot, entry);
    let real = actual;
    try {
      const l = fs.lstatSync(actual);
      if (l.isSymbolicLink()) {
        real = fs.realpathSync(actual);
        if (!within(realRoot, real)) {
          result.invalid.push({ path: listed, reason: 'Link points outside the agents folder' });
          continue;
        }
      }
      if (!fs.statSync(real).isFile()) continue;
    } catch {
      result.invalid.push({ path: listed, reason: 'Unreadable or broken link' });
      continue;
    }
    try {
      const agent = loadAgent(listed, real);
      if (typeof agent === 'string') result.invalid.push({ path: listed, reason: agent });
      else loaded.push(agent);
    } catch (e) {
      result.invalid.push({ path: listed, reason: `Unreadable: ${(e as Error).message}` });
    }
  }
  const groups = new Map<string, FileAgent[]>();
  for (const a of loaded) groups.set(a.name.toLowerCase(), [...(groups.get(a.name.toLowerCase()) ?? []), a]);
  for (const group of groups.values()) {
    if (group.length === 1) result.agents.push(group[0]!);
    else result.duplicates.push({ name: group[0]!.name, paths: group.map((a) => a.path) });
  }
  return result;
}

// ---------------------------------------------------------------- writing

type Located = { resolved: string; realRoot: string; target: string; isLink: boolean };

function locate(agent: FileAgent, dir: FolderOptions & { dir: string }): Located {
  const resolved = resolveAgentsDir(dir.dir, dir);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(resolved);
  } catch {
    throw new FileAgentError('NOT_FOUND', `Agents folder not found: ${resolved}`);
  }
  const base = path.basename(agent.path);
  const parent = (() => {
    try {
      return fs.realpathSync(path.dirname(agent.path));
    } catch {
      return null;
    }
  })();
  if (parent !== realRoot || !/\.md$/i.test(base) || base.startsWith('.')) {
    throw new FileAgentError('OUTSIDE_DIR', `Agent file is not directly inside ${resolved}`);
  }
  const listed = path.join(realRoot, base);
  let target = listed;
  let isLink: boolean;
  try {
    isLink = fs.lstatSync(listed).isSymbolicLink();
    if (isLink) target = fs.realpathSync(listed);
  } catch {
    throw new FileAgentError('CONFLICT', `${base} no longer exists`);
  }
  if (!within(realRoot, target)) throw new FileAgentError('OUTSIDE_DIR', `${base} links outside the agents folder`);
  return { resolved, realRoot, target, isLink };
}

function readCurrent(agent: FileAgent, loc: Located): { buf: Buffer; text: string } {
  let buf: Buffer;
  let mtimeMs: number;
  try {
    buf = fs.readFileSync(loc.target);
    mtimeMs = fs.statSync(loc.target).mtimeMs;
  } catch {
    throw new FileAgentError('CONFLICT', `${path.basename(agent.path)} no longer exists`);
  }
  if (hashOf(buf) !== agent.hash || mtimeMs !== agent.mtimeMs) {
    throw new FileAgentError('CONFLICT', `${path.basename(agent.path)} changed on disk since it was loaded`);
  }
  return { buf, text: buf.toString('utf8') };
}

function tempPath(dirname: string, base: string): string {
  return path.join(dirname, `.${base}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
}

function writeTemp(target: string, content: string, mode: number): string {
  const tmp = tempPath(path.dirname(target), path.basename(target));
  try {
    fs.writeFileSync(tmp, content, { mode, flag: 'wx' });
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return tmp;
}

function atomicReplace(target: string, content: string): void {
  let mode = 0o644;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    /* new file */
  }
  const tmp = writeTemp(target, content, mode);
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** Atomically creates `target`, failing with NAME_TAKEN if it exists. */
function atomicCreate(target: string, content: string): void {
  const tmp = writeTemp(target, content, 0o644);
  try {
    fs.linkSync(tmp, target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new FileAgentError('NAME_TAKEN', `${path.basename(target)} already exists`);
    }
    throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

type KeyChange = { key: string; value: string | string[] | null };

function planChanges(agent: FileAgent, changes: AgentFileChanges, keys: Set<string>): KeyChange[] {
  const out: KeyChange[] = [];
  if (changes.description !== undefined && changes.description !== agent.description) {
    out.push({ key: 'description', value: changes.description });
  }
  const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
  const allowKey = keys.has('allowedTools') || !keys.has('tools') ? 'allowedTools' : 'tools';
  if (changes.allowAllTools === true) {
    if (!agent.allowAllTools) {
      out.push({ key: 'allowedTools', value: null }, { key: 'tools', value: null });
    }
  } else if (changes.allowedTools !== undefined || changes.allowAllTools === false) {
    const next = changes.allowedTools ?? agent.allowedTools;
    if (agent.allowAllTools || !sameList(next, agent.allowedTools)) out.push({ key: allowKey, value: next });
  }
  if (changes.blockedTools !== undefined && !sameList(changes.blockedTools, agent.blockedTools)) {
    out.push({ key: 'blockedTools', value: changes.blockedTools.length === 0 ? null : changes.blockedTools });
  }
  return out;
}

function renderScalar(value: string): string {
  return stringify(value, { lineWidth: 0 }).replace(/\n$/, '');
}

/** Applies key changes to the YAML text, byte-preserving where possible. */
function editYaml(source: string, changes: KeyChange[], eol: string): string {
  if (changes.length === 0) return source;
  const doc = parseDocument(source);
  const map = isMap(doc.contents) ? doc.contents : null;
  const node = (key: string) => map?.get(key, true);
  const spliceable = changes.every((c) => {
    const n = node(c.key);
    return (
      typeof c.value === 'string' &&
      !c.value.includes('\n') &&
      isScalar(n) &&
      typeof n.value === 'string' &&
      n.range != null &&
      (n.type === 'PLAIN' || n.type === 'QUOTE_DOUBLE' || n.type === 'QUOTE_SINGLE')
    );
  });
  if (spliceable) {
    const edits = changes
      .map((c) => ({ range: (node(c.key) as Scalar).range!, text: renderScalar(c.value as string) }))
      .sort((a, b) => b.range[0] - a.range[0]);
    let out = source;
    for (const e of edits) out = out.slice(0, e.range[0]) + e.text + out.slice(e.range[1]);
    return out;
  }
  for (const c of changes) applyToDoc(doc, c);
  return doc.toString({ lineWidth: 0 }).replace(/\n/g, eol);
}

function applyToDoc(doc: Document, { key, value }: KeyChange): void {
  if (value === null) {
    doc.delete(key);
    return;
  }
  const existing = doc.get(key, true);
  const text = Array.isArray(value) ? value.join(', ') : value;
  if (isScalar(existing) && typeof existing.value === 'string' && !text.includes('\n')) {
    existing.value = text;
    return;
  }
  doc.set(key, Array.isArray(value) ? doc.createNode(value) : value);
}

function newDocument(entries: [string, unknown][]): Document {
  const doc = new Document({});
  for (const [k, v] of entries) doc.set(k, v);
  return doc;
}

function renderFile(doc: Document, body: string, eol: string): string {
  return `---${eol}${doc.toString({ lineWidth: 0 }).replace(/\n/g, eol)}---${eol}${body}`;
}

function buildNext(agent: FileAgent, text: string, changes: AgentFileChanges, newName?: string): string {
  const hasBom = text.startsWith(BOM);
  const full = hasBom ? text.slice(1) : text;
  const split = splitFrontmatter(full);
  const { eol } = split;
  let body = split.body;
  if (changes.instructions !== undefined && normalizeBody(changes.instructions) !== agent.instructions) {
    const lead = /^\s*/.exec(body)?.[0] ?? '';
    body = `${lead}${normalizeBody(changes.instructions).replace(/\n/g, eol)}${eol}`;
  }
  let out: string;
  if (split.inner) {
    const source = full.slice(split.inner.start, split.inner.end);
    const doc = parseDocument(source);
    const lenient = doc.errors.length > 0;
    const keys = new Set(
      lenient
        ? Object.keys(lenientParse(source) ?? {})
        : isMap(doc.contents)
          ? doc.contents.items.map((p) => String((p.key as { value?: unknown }).value))
          : [],
    );
    const planned = planChanges(agent, changes, keys);
    if (newName !== undefined) planned.push({ key: 'name', value: newName });
    const hasName = keys.has('name');
    let yamlText: string;
    if (lenient) {
      yamlText = lenientEdit(source, planned, eol);
    } else if (newName !== undefined && !hasName) {
      const d = parseDocument(source);
      for (const c of planned.filter((p) => p.key !== 'name')) applyToDoc(d, c);
      if (!isMap(d.contents)) d.contents = d.createNode({}) as never;
      if (isMap(d.contents)) d.contents.items.unshift(d.createPair('name', newName));
      yamlText = d.toString({ lineWidth: 0 }).replace(/\n/g, eol);
    } else {
      yamlText = editYaml(source, planned, eol);
    }
    const head = full.slice(0, split.inner.start) + yamlText + full.slice(split.inner.end, split.head.length);
    out = head + body;
  } else {
    const planned = planChanges(agent, changes, new Set());
    const entries: [string, unknown][] = [['name', newName ?? agent.name]];
    if (newName === undefined && planned.length === 0 && body === split.body) return text;
    const doc = newDocument(entries);
    for (const c of planned) if (c.value !== null) applyToDoc(doc, c);
    out = renderFile(doc, body, eol);
  }
  return hasBom ? BOM + out : out;
}

function verifyNext(
  next: string,
  stem: string,
  expected: {
    name: string;
    description: string;
    instructions: string;
    allowAllTools: boolean;
    allowedTools: string[];
    blockedTools: string[];
  },
): void {
  const parsed = parseAgentText(next, stem);
  const same =
    typeof parsed !== 'string' &&
    parsed.name === expected.name &&
    parsed.description === expected.description &&
    parsed.instructions === expected.instructions &&
    parsed.allowAllTools === expected.allowAllTools &&
    JSON.stringify(parsed.allowedTools) === JSON.stringify(expected.allowedTools) &&
    JSON.stringify(parsed.blockedTools) === JSON.stringify(expected.blockedTools);
  if (!same) {
    throw new FileAgentError(
      'INVALID_FILE',
      `The saved file would not read back as the intended agent${typeof parsed === 'string' ? `: ${parsed}` : ''}`,
    );
  }
}

function expectedAfter(agent: FileAgent, changes: AgentFileChanges, name: string) {
  const allowAll = changes.allowAllTools ?? (changes.allowedTools !== undefined ? false : agent.allowAllTools);
  return {
    name,
    description: changes.description ?? agent.description,
    instructions: changes.instructions !== undefined ? normalizeBody(changes.instructions) : agent.instructions,
    allowAllTools: allowAll,
    allowedTools: allowAll ? [] : (changes.allowedTools ?? agent.allowedTools),
    blockedTools: changes.blockedTools ?? agent.blockedTools,
  };
}

/** Throws NAME_TAKEN when another file in the folder already holds the name (frontmatter or duplicate). */
function assertNameFree(realRoot: string, name: string, exceptBase?: string): void {
  const folder = readAgentFolder(realRoot);
  const lower = name.toLowerCase();
  const held =
    folder.agents.some((a) => a.name.toLowerCase() === lower && path.basename(a.path) !== exceptBase) ||
    folder.duplicates.some((d) => d.name.toLowerCase() === lower);
  if (held) throw new FileAgentError('NAME_TAKEN', `An agent named "${name}" already exists`);
}

function reload(listedPath: string, real: string): FileAgent {
  const loaded = loadAgent(listedPath, real);
  if (typeof loaded === 'string')
    throw new FileAgentError('CONFLICT', `Saved file is no longer a valid agent: ${loaded}`);
  return loaded;
}

export function writeAgentFile(
  agent: FileAgent,
  changes: AgentFileChanges,
  options: FolderOptions & { dir: string },
): FileAgent {
  const loc = locate(agent, options);
  const { text } = readCurrent(agent, loc);
  const next = buildNext(agent, text, changes);
  if (next !== text) {
    verifyNext(next, path.basename(agent.path).replace(/\.md$/i, ''), expectedAfter(agent, changes, agent.name));
    atomicReplace(loc.target, next);
  }
  return reload(path.join(path.dirname(agent.path), path.basename(agent.path)), loc.target);
}

export function renameAgentFile(
  agent: FileAgent,
  newName: string,
  options: FolderOptions & { dir: string },
): FileAgent {
  if (!isValidAgentName(newName)) throw new FileAgentError('INVALID_NAME', `Invalid agent name "${newName}"`);
  const loc = locate(agent, options);
  const { text } = readCurrent(agent, loc);
  const next = buildNext(agent, text, {}, newName);
  const base = path.basename(agent.path);
  const stem = base.replace(/\.md$/i, '');
  if (newName.toLowerCase() !== agent.name.toLowerCase()) assertNameFree(loc.realRoot, newName, base);
  const renamesFile = !loc.isLink && stem === agent.name && newName !== agent.name;
  verifyNext(next, renamesFile ? newName : stem, expectedAfter(agent, {}, newName));
  if (!renamesFile) {
    if (next !== text) atomicReplace(loc.target, next);
    return reload(agent.path, loc.target);
  }
  const newBase = `${newName}.md`;
  const newTarget = path.join(loc.realRoot, newBase);
  const sameEntry = newBase.toLowerCase() === base.toLowerCase();
  if (!sameEntry && fs.readdirSync(loc.realRoot).some((e) => e.toLowerCase() === newBase.toLowerCase())) {
    throw new FileAgentError('NAME_TAKEN', `${newBase} already exists`);
  }
  if (sameEntry) {
    // Case-only rename: the new name addresses the same entry on a case-insensitive filesystem, so move the
    // entry first (never delete it), then rewrite its content; undo the move if the rewrite fails.
    fs.renameSync(loc.target, newTarget);
    try {
      atomicReplace(newTarget, next);
    } catch (e) {
      fs.renameSync(newTarget, loc.target);
      throw e;
    }
  } else {
    const tmp = writeTemp(newTarget, next, fs.statSync(loc.target).mode & 0o777);
    try {
      try {
        fs.linkSync(tmp, newTarget);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST')
          throw new FileAgentError('NAME_TAKEN', `${newBase} already exists`);
        throw e;
      }
      try {
        fs.unlinkSync(loc.target);
      } catch (e) {
        fs.rmSync(newTarget, { force: true });
        throw e;
      }
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  return reload(path.join(path.dirname(agent.path), newBase), newTarget);
}

export function deleteAgentFile(agent: FileAgent, options: FolderOptions & { dir: string }): void {
  const loc = locate(agent, options);
  readCurrent(agent, loc);
  fs.unlinkSync(path.join(loc.realRoot, path.basename(agent.path)));
}

export function createAgentFile(dir: string, input: NewAgentFile, options: FolderOptions = {}): FileAgent {
  if (!isValidAgentName(input.name)) throw new FileAgentError('INVALID_NAME', `Invalid agent name "${input.name}"`);
  const resolved = resolveAgentsDir(dir, options);
  fs.mkdirSync(resolved, { recursive: true });
  const realRoot = fs.realpathSync(resolved);
  const base = `${input.name}.md`;
  if (fs.readdirSync(realRoot).some((e) => e.toLowerCase() === base.toLowerCase())) {
    throw new FileAgentError('NAME_TAKEN', `${base} already exists`);
  }
  assertNameFree(realRoot, input.name);
  const entries: [string, unknown][] = [['name', input.name]];
  if (input.description) entries.push(['description', input.description]);
  if (input.allowAllTools === false) entries.push(['allowedTools', input.allowedTools ?? []]);
  if (input.blockedTools && input.blockedTools.length > 0) entries.push(['blockedTools', input.blockedTools]);
  const instructions = normalizeBody(input.instructions ?? '');
  const content = renderFile(newDocument(entries), instructions === '' ? '' : `${instructions}\n`, '\n');
  const target = path.join(realRoot, base);
  atomicCreate(target, content);
  return reload(path.join(resolved, base), target);
}
