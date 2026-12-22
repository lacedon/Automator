import os from 'node:os';
import type { Core } from '@core/index';

// A private-use character standing for a known root while the rest of its path is consumed.
const ROOT = '\uE000';
// What ends an unquoted path.
const END = String.raw`\s'":;,()<>`;
// Further words belong to the path if a "/" follows within a few of them: "My Data/key.pem".
const SPACED = `(?:(?: [^${END}/]+){1,4}/[^${END}]*)*`;
const UNDER_ROOT = new RegExp(`\uE000[^${END}]*${SPACED}`, 'gu');
const NAME = String.raw`[\p{L}\p{M}\p{N}_.@~+-]`;
// Not inside a word, a relative path or a closing tag. A one-letter flag, as in -I/usr, is not a word.
const START = String.raw`(?:(?<![\p{L}\p{M}\p{N}_./<-])|(?<=(?:^|\s)-\p{L}))`;
const ABSOLUTE = String.raw`(?:/(?:${NAME}+/)+|\b[A-Za-z]:\\)`;
// Tried in this order: other URLs (kept), file URLs, quoted paths (which may hold any spaces), unquoted paths.
const PATHS = new RegExp(
  [
    String.raw`(?<url>\b(?!file:)[a-z][a-z0-9+.-]+://[^\s'"]+)`,
    String.raw`\bfile:/+(?:[A-Za-z]:)?[^${END}]*`,
    String.raw`(?<quote>["'\x60])${ABSOLUTE}[^\n]*?\k<quote>`,
    String.raw`${START}${ABSOLUTE}[^${END}]*${SPACED}`,
  ].join('|'),
  'gu',
);

// Replaces server paths in text Automator built (validity problems, errors, pre-check output).
export function hidePaths(core: Core, text: string): string {
  const roots = [
    ...core.repositories.list().map((repository) => repository.folder),
    core.dataDir.root,
    core.config.configDir,
    os.homedir(),
  ].sort((a, b) => b.length - a.length);
  // Known roots first, because they may contain spaces; then whatever else looks like an absolute path.
  let result = text;
  for (const root of roots) result = result.replaceAll(root, ROOT);
  return result.replace(UNDER_ROOT, '<path>').replace(PATHS, (found, ...rest) => {
    const { url, quote = '' } = rest.at(-1) as { url?: string; quote?: string };
    return url !== undefined ? found : `${quote}<path>${quote}`;
  });
}
