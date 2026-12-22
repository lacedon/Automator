import os from 'node:os';
import type { Core } from '@core/index';

// A private-use character standing for a known root while the rest of its path is consumed.
const ROOT = '\uE000';
const UNDER_ROOT = /\uE000[^\s'":;,)]*/g;
const OTHER_PATH = /(?<![\w.:/<-])\/(?:[\w.@~+-]+\/)+[\w.@~+-]*/g;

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
  return result.replace(UNDER_ROOT, '<path>').replace(OTHER_PATH, '<path>');
}
