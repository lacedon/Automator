#!/usr/bin/env node
// Wraps one of the other fake provider CLIs. Before the wrapped fake runs it snapshots the sub-agent materialization
// the launcher prepared (files vanish when the launcher cleans up after exit), into FAKE_SNAPSHOT.
// FAKE_SNAPSHOT_TARGET is the fake to run, e.g. fake-claude.mjs.
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const snapshot = { argv, agentsFile: null, manifest: null, opencodeAgents: null };
const agentsIndex = argv.indexOf('--agents');
if (agentsIndex !== -1) snapshot.agentsFile = JSON.parse(fs.readFileSync(argv[agentsIndex + 1], 'utf8'));
if (process.env.AUTOMATOR_SUBAGENTS)
  snapshot.manifest = JSON.parse(fs.readFileSync(process.env.AUTOMATOR_SUBAGENTS, 'utf8'));
if (process.env.OPENCODE_CONFIG_DIR) {
  const dir = path.join(process.env.OPENCODE_CONFIG_DIR, 'agents');
  snapshot.opencodeAgents = Object.fromEntries(
    fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]),
  );
}
fs.writeFileSync(process.env.FAKE_SNAPSHOT, JSON.stringify(snapshot));
await import(path.resolve(path.dirname(new URL(import.meta.url).pathname), process.env.FAKE_SNAPSHOT_TARGET));
