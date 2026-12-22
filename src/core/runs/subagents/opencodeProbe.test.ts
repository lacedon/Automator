import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { probeOpenCodeVersion } from './opencode';
import { resolveSecrets } from '../../config/load';
import { testConfig } from '../../../../test/helpers/config';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fakeBin() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
  roots.push(root);
  const bin = path.join(root, 'opencode');
  const record = path.join(root, 'record.txt');
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify({token: process.env.MY_SERVICE_TOKEN ?? null})+'\\n');\nconsole.log('2.3.2');\n`,
    { mode: 0o755 },
  );
  return { bin, record };
}

describe('probeOpenCodeVersion', () => {
  test('credential-named env vars never reach the probe and the result is cached per binary', () => {
    const { bin, record } = fakeBin();
    const config = testConfig();
    const env = { ...process.env, MY_SERVICE_TOKEN: 'secret' };
    const secrets = resolveSecrets(config, env);
    expect(probeOpenCodeVersion(bin, env, secrets)).toBe('2.3.2');
    expect(probeOpenCodeVersion(bin, env, secrets)).toBe('2.3.2');
    const lines = fs.readFileSync(record, 'utf8').trim().split('\n');
    expect(lines).toEqual(['{"token":null}']);
  });

  test('an unknown version (missing binary) is cached as null and does not throw', () => {
    const config = testConfig();
    const secrets = resolveSecrets(config, process.env);
    expect(probeOpenCodeVersion('/nonexistent/opencode-x', process.env, secrets)).toBeNull();
  });
});
