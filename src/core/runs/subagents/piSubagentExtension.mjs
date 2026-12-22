// Automator's pi sub-agent extension. Loaded with `-e <this file>`; plain JavaScript on purpose (no build step), like
// src/core/chats/pi/automatorExtension.mjs.
//
// AUTOMATOR_SUBAGENTS = path to a per-run manifest written by prepareSubAgents:
//   { bin, model, agents: [{ name, description, promptFile, tools: string[] | null, excludeTools: string[] }] }
// It registers one tool, `automator_subagent` ({ agent, task }), that runs the named agent as a child pi process:
//   pi --mode json -p --no-extensions --no-session [--model M] --append-system-prompt <file>
//      [--tools a,b] [--exclude-tools c,d] -- "<task>"
// The child loads no extensions, so it has no sub-agent tool itself (depth 1). It inherits the parent environment
// (so the same auth), and its tool lists come from the manifest, which Automator already intersected with the Run
// agent's policy and runs.denyTools.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const OUTPUT_LIMIT = 1024 * 1024;

function finalText(output) {
  const texts = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === 'message_end' && event.message?.role === 'assistant' && Array.isArray(event.message.content)) {
      const parts = event.message.content.filter((p) => p?.type === 'text' && typeof p.text === 'string');
      if (parts.length > 0) {
        texts.length = 0;
        texts.push(...parts.map((p) => p.text));
      }
    }
  }
  return texts.join('\n');
}

function runChild(manifest, agent, task, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('The turn was stopped.'));
    const args = [
      '--mode',
      'json',
      '-p',
      '--no-extensions',
      '--no-session',
      ...(manifest.model ? ['--model', manifest.model] : []),
      '--append-system-prompt',
      agent.promptFile,
      ...(Array.isArray(agent.tools) ? ['--tools', agent.tools.join(',')] : []),
      ...(agent.excludeTools?.length > 0 ? ['--exclude-tools', agent.excludeTools.join(',')] : []),
      // `--` ends the options, so a model-written task that starts with `-` can never be read as a pi flag.
      '--',
      task,
    ];
    const child = spawn(manifest.bin, args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      if (stdout.length < OUTPUT_LIMIT) stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-2000);
    });
    const onAbort = () => {
      child.kill('SIGTERM');
      reject(new Error('The turn was stopped.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (code !== 0) return reject(new Error(`Sub-agent ${agent.name} failed (code ${code}): ${stderr.trim()}`));
      resolve(finalText(stdout) || '(the sub-agent returned no text)');
    });
  });
}

export default function automatorSubagents(pi) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(process.env.AUTOMATOR_SUBAGENTS ?? '', 'utf8'));
  } catch {
    return;
  }
  if (!Array.isArray(manifest?.agents) || manifest.agents.length === 0) return;
  const names = manifest.agents.map((agent) => agent.name);
  const catalogue = manifest.agents.map((agent) => `- ${agent.name}: ${agent.description}`).join('\n');
  pi.registerTool({
    name: 'automator_subagent',
    label: 'automator_subagent',
    description: `Delegate a self-contained task to one of these sub-agents and get its final answer back. It runs in its own context and cannot delegate further.\n${catalogue}`,
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: names, description: 'Name of the sub-agent.' },
        task: { type: 'string', description: 'Complete instructions for the sub-agent.' },
      },
      required: ['agent', 'task'],
    },
    async execute(_toolCallId, params, signal) {
      const agent = manifest.agents.find((candidate) => candidate.name === params?.agent);
      if (agent === undefined) throw new Error(`Unknown sub-agent "${params?.agent}". Available: ${names.join(', ')}`);
      const text = await runChild(manifest, agent, String(params?.task ?? ''), signal);
      return { content: [{ type: 'text', text }], details: {} };
    },
  });
}
