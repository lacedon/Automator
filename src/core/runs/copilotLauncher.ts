import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Secrets } from '../config/load';
import type { Config } from '../config/schema';
import { childEnv, copilotAuthEnvNames, spawnChild } from './childProcess';
import { startSubAgents } from './subagents/launch';
import { createLiveTranscript, lineSplitter, reportLiveFailure } from './liveTranscript';
import type { ProviderExit, ProviderLauncher, ProviderStartOptions, RunningProcess } from './providerLauncher';

export type CopilotExit = ProviderExit;
export type { RunningProcess } from './providerLauncher';

export type CopilotStartOptions = ProviderStartOptions & { extraArgs?: string[] };

export interface CopilotLauncher extends ProviderLauncher {
  start(options: CopilotStartOptions): RunningProcess;
}

export { childEnv };

export function createCopilotLauncher(baseConfig: Config, baseSecrets: Secrets): CopilotLauncher {
  return {
    start(opts) {
      const config = opts.scope?.config ?? baseConfig;
      const secrets = opts.scope?.secrets ?? baseSecrets;
      const secretEnvNames = new Set(secrets.envNames);
      for (const name of copilotAuthEnvNames) {
        if (opts.env[name] !== undefined) secretEnvNames.add(name);
      }
      // The share export goes to a sidecar so it cannot clobber the live stdout transcript mid-run.
      // Documented limitation (SUB_AGENT_SUPPORT): no per-process sub-agent mechanism, so this only logs the note.
      // Once Copilot is supported, use sub.args / sub.env like the Claude Code launcher and clean up on exit.
      startSubAgents(opts.subAgents, {
        provider: 'copilot',
        mode: 'one-shot',
        logPath: opts.logPath,
        denyTools: config.runs.denyTools,
        model: opts.model,
        bin: config.providers.copilot.bin,
        env: opts.env,
        secrets,
      })?.cleanup();
      const shareTranscriptPath = `${opts.transcriptPath}.share.md`;
      const args = [
        '-p',
        opts.prompt,
        '--model',
        opts.model,
        ...(opts.tools?.allowAll === false ? [] : ['--allow-all-tools']),
        // Path checks are separate from tool approval; without this Copilot cannot write copilot-result.json.
        '--add-dir',
        path.dirname(opts.transcriptPath),
        '--share',
        shareTranscriptPath,
        '--no-color',
        '--no-ask-user',
        '--log-level',
        'error',
        // Without allow-all, --no-ask-user denies unapproved tools, so the result file write must be allowed explicitly.
        ...(opts.tools?.allowAll === false ? ['--allow-tool', 'write'] : []),
        ...(opts.tools?.allowed ?? []).flatMap((pattern) => ['--allow-tool', pattern]),
        ...[...config.runs.denyTools, ...(opts.tools?.blocked ?? [])].flatMap((pattern) => ['--deny-tool', pattern]),
        ...(secretEnvNames.size > 0 ? ['--secret-env-vars', [...secretEnvNames].join(',')] : []),
        ...(opts.sessionId !== undefined ? ['--session-id', opts.sessionId] : []),
        ...(opts.extraArgs ?? []),
      ];

      // An old sidecar must never be renamed over this Run's transcript.
      fs.rmSync(shareTranscriptPath, { force: true });
      const live = createLiveTranscript(opts.transcriptPath, { separator: '' });
      // Stripping works on whole lines so an escape sequence split across chunks cannot leak through.
      const splitter = lineSplitter((line) => live.append(`${stripVTControlCharacters(line)}\n`));
      const child = spawnChild(config.providers.copilot.bin, args, {
        cwd: opts.cwd,
        env: opts.env,
        secrets,
        logPath: opts.logPath,
        preserveCopilotAuth: true,
        onStdout: (chunk) => splitter.push(chunk),
      });
      const exited = child.exited.then((exit) => {
        splitter.end();
        live.finish(null);
        reportLiveFailure(live, opts.logPath);
        try {
          // The share export is the final transcript when Copilot wrote one; otherwise the stdout transcript stays.
          if (fs.existsSync(shareTranscriptPath)) fs.renameSync(shareTranscriptPath, opts.transcriptPath);
        } catch {
          // A transcript problem must never change the Run outcome.
        }
        return exit;
      });

      return {
        ...child,
        exited,
        sessionId: Promise.resolve(opts.sessionId ?? null),
      };
    },
  };
}
