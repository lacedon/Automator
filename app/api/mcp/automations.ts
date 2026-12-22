import { formatDuration, intervalFor, type Watch } from '@core/index';
import type { Context } from './context';
import { notFound } from './errors';
import { hidePaths } from './paths';
import { uriOf } from './uri';

export const time = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

type RunFields = {
  id: number;
  status: string;
  outcome: string | null;
  resultStatus: string | null;
  interrupted: string | null;
  summary: string | null;
  queuedAt: number;
  startedAt: number | null;
  endedAt: number | null;
};

export function runItem(run: RunFields) {
  return {
    uri: uriOf('runs', run.id),
    id: run.id,
    status: run.status,
    outcome: run.outcome,
    resultStatus: run.resultStatus,
    interrupted: run.interrupted,
    summary: run.summary,
    queuedAt: time(run.queuedAt),
    startedAt: time(run.startedAt),
    endedAt: time(run.endedAt),
  };
}

// The Automation with this id, if the request may see it.
export function visibleAutomation(ctx: Context, id: number): Watch {
  const watch = ctx.core.watches.get(id);
  if (watch === null || !ctx.sees(watch.repository)) throw notFound('Automation not found');
  return watch;
}

export function automationItem(ctx: Context, watch: Watch) {
  return {
    uri: uriOf('automations', watch.id),
    id: watch.id,
    name: watch.name,
    title: watch.title,
    kind: watch.kind,
    repository: watch.repository,
    state: watch.state,
    interval: formatDuration(intervalFor(watch, ctx.core.configs.forRepository(watch.repository))),
    nextCheckAt: time(watch.nextCheckAt),
  };
}

export function automationDetail(ctx: Context, id: number) {
  const watch = visibleAutomation(ctx, id);
  const view = ctx.core.read.watchDetail(watch.id)!;
  const hidden = (text: string | null) => (text === null ? null : hidePaths(ctx.core, text));
  return {
    ...automationItem(ctx, watch),
    targetUrl: watch.targetUrl,
    instructions: watch.instructions,
    model: view.settings.model,
    modelIsDefault: view.settings.modelIsDefault,
    intervalIsDefault: view.settings.intervalIsDefault,
    initialReview: view.settings.initialReview,
    initialReviewIsDefault: view.settings.initialReviewIsDefault,
    agentId: watch.agentId,
    precheckInstructions: watch.precheckInstructions,
    precheckScript: watch.precheckScript,
    precheckProblem: hidden(watch.precheckProblem),
    needsYouReason: hidden(watch.needsYouReason),
    needsYouSince: time(watch.needsYouSince),
    closedReason: watch.closedReason,
    actions: view.actions.filter((action) => action !== 'delete'),
    lastRun: view.runs[0] === undefined ? null : runItem(view.runs[0]),
    runsUri: uriOf('automations', watch.id, 'runs'),
    createdAt: time(watch.createdAt),
    updatedAt: time(watch.updatedAt),
  };
}
