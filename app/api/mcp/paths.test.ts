import { expect, test, vi } from 'vitest';
import type { Core } from '@core/index';
import { hidePaths } from './paths';

vi.mock('node:os', () => ({ default: { homedir: () => '/Users/John Smith' } }));

const core = {
  repositories: { list: () => [{ folder: '/work/my repos/pages' }] },
  dataDir: { root: '/var/automator/data' },
  config: { configDir: '/etc/automator' },
} as unknown as Core;

test.each([
  ['cwd:/var/lib/automator/repo', 'cwd:<path>'],
  ['file:///var/lib/secret/file.txt', '<path>'],
  ['at async file:/opt/app/server.js:10:5', 'at async <path>:10:5'],
  ['PATH=/usr/bin:/opt/secret/bin', 'PATH=<path>:<path>'],
  ['-I/usr/local/include/foo', '-I<path>'],
  ['open /srv/données/projet/secret failed', 'open <path> failed'],
  ['open "/opt/John Smith/private dir/key.pem": denied', 'open "<path>": denied'],
  ["open '/opt/a b/c d.txt'", "open '<path>'"],
  ['open /Users/John Smith/private dir/key.pem', 'open <path>'],
  ['cannot read /opt/My Data/key.pem', 'cannot read <path>'],
  ['open C:\\Users\\john\\key.pem', 'open <path>'],
  ['in /work/my repos/pages/src/a.ts', 'in <path>'],
])('hides the path in %j', (text, expected) => {
  expect(hidePaths(core, text)).toBe(expected);
});

test.each([
  'see https://gitlab.example.com/g/p/-/merge_requests/7 for details',
  'see src/core/index.ts and docs/a/b',
  'and/or, 1/2, <a></a>',
  'No such file: see below',
])('leaves %j alone', (text) => {
  expect(hidePaths(core, text)).toBe(text);
});

// A root whose last folder has a space is only hidden whole if it is known.
test.each(['/srv/app/My Folder', '/var/my data', '/etc/my config'])('hides the known root %j whole', (root) => {
  const spaced = {
    repositories: { list: () => [{ folder: '/srv/app/My Folder' }] },
    dataDir: { root: '/var/my data' },
    config: { configDir: '/etc/my config' },
  } as unknown as Core;

  expect(hidePaths(spaced, `cannot open ${root}`)).toBe('cannot open <path>');
});
