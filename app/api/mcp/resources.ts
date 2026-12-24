import path from 'node:path';
import { formatDuration, type WorkflowType } from '@core/index';
import { automationDetail, automationList, needsYouList } from './automations';
import type { Context } from './context';
import { invalidInput, notFound } from './errors';
import { paginate } from './paging';
import { hidePaths } from './paths';
import { runDetail, runList, transcriptPage } from './runs';
import { SCHEME, uriOf } from './uri';

type Query = Partial<Record<string, string>>;

export type ResourceDefinition = {
  name: string;
  // Path segments; one starting with ':' is a variable.
  path: string[];
  // Query parameters it accepts, all optional and in any order.
  query: string[];
  description: string;
  read(ctx: Context, vars: Record<string, string>, query: Query): unknown;
};

function projects(ctx: Context, query: Query) {
  return paginate(
    ctx.projects().map(({ id, name, repositories }) => ({
      id,
      name,
      repositories: repositories.filter((repository) => ctx.sees(repository)),
    })),
    query.cursor,
  );
}

function repositoryItem(ctx: Context, repository: ReturnType<Context['repositories']>[number]) {
  const { core } = ctx;
  const projectId = core.access.projectOfRepository(repository.name);
  return {
    uri: uriOf('repositories', repository.name),
    name: repository.name,
    project: projectId === null ? null : (core.projects.get(projectId)?.name ?? null),
    connections: { gitlab: repository.gitlab, github: repository.github, jira: repository.jira },
    problems: core.repositories.status(repository.name).map((problem) => hidePaths(core, problem)),
  };
}

// What a new Automation can be configured with in this Repository, under its Project's effective settings.
function repositoryDetail(ctx: Context, name: string) {
  const { core } = ctx;
  const repository = ctx.repository(name);
  const settings = core.read.formOptions().byRepository[repository.name]!;
  const assignments = core.agents.listAssignments();
  // The Repository's own assignment wins over the installation-wide one, even when it assigns no Agent.
  const defaultAgent = (workflowType: WorkflowType) => {
    const of = (scope: string | null) =>
      assignments.find((a) => a.repository === scope && a.workflowType === workflowType);
    return (of(repository.name) ?? of(null))?.agent ?? null;
  };
  return {
    ...repositoryItem(ctx, repository),
    provider: settings.provider,
    models: settings.models,
    defaultModel: settings.defaultModel,
    intervals: {
      mr: formatDuration(settings.intervals.mr),
      default: formatDuration(settings.intervals.default),
    },
    initialReview: settings.initialReview,
    jiraEnabled: settings.jiraEnabled,
    skills: settings.skills.map((skill) => skill.name),
    defaultAgents: {
      mr: defaultAgent('mr-watch'),
      jira: defaultAgent('jira-watch'),
      free: defaultAgent('free-watch'),
    },
  };
}

// The connections the visible Repositories use: names and hosts only.
function connections(ctx: Context) {
  // A host may be configured without a scheme, and "name:8443" alone parses as a URL with the scheme "name".
  const hostOf = (value: string) => URL.parse(value.includes('://') ? value : `https://${value}`)?.host ?? value;
  const found = new Map<string, { type: 'github' | 'gitlab' | 'jira'; name: string; host: string }>();
  for (const repository of ctx.repositories()) {
    const config = ctx.core.configs.forRepository(repository.name);
    const used = [
      ['gitlab', repository.gitlab, repository.gitlab && config.gitlab[repository.gitlab]?.host],
      ['github', repository.github, repository.github && config.github[repository.github]?.host],
      ['jira', repository.jira, repository.jira && config.jira.connections[repository.jira]?.baseUrl],
    ] as const;
    for (const [type, name, address] of used) {
      if (name && address) found.set(`${type}/${name}`, { type, name, host: hostOf(address) });
    }
  }
  return [...found.keys()].sort().map((key) => found.get(key)!);
}

function idOf(value: string): number {
  if (!/^\d{1,15}$/.test(value)) throw notFound('Resource not found');
  return Number(value);
}

export const RESOURCES: ResourceDefinition[] = [
  {
    name: 'projects',
    path: ['projects'],
    query: ['cursor'],
    description: 'Projects you can see, with their Repositories.',
    read: (ctx, _vars, query) => projects(ctx, query),
  },
  {
    name: 'repositories',
    path: ['repositories'],
    query: ['cursor'],
    description: 'Repositories an Automation can be created in.',
    read(ctx, _vars, query) {
      const page = paginate(ctx.repositories(), query.cursor);
      return { ...page, items: page.items.map((repository) => repositoryItem(ctx, repository)) };
    },
  },
  {
    name: 'repository',
    path: ['repositories', ':name'],
    query: [],
    description: 'Provider, models, default intervals, default Agents and skills of one Repository.',
    read: (ctx, vars) => repositoryDetail(ctx, vars.name!),
  },
  {
    name: 'agents',
    path: ['agents'],
    query: ['cursor'],
    description:
      'Agents an Automation can use (agent: the name), and the files of the agents folder that are invalid or duplicated.',
    read(ctx, _vars, query) {
      const agents = ctx.core.agents.selectable().map(({ name, description }) => ({ name, description }));
      // Files that are not offered, so a caller can tell a missing Agent from a broken one. Paths are shown relative
      // to the agents folder.
      const folder = ctx.core.agents.agentsDir();
      const shown = (file: string) => path.relative(folder, file);
      const problems = ctx.core.agents
        .problems()
        .map((problem) =>
          problem.kind === 'invalid'
            ? { kind: problem.kind, path: shown(problem.path), reason: hidePaths(ctx.core, problem.reason) }
            : { kind: problem.kind, name: problem.name, paths: problem.paths.map(shown) },
        );
      return { ...paginate(agents, query.cursor), problems };
    },
  },
  {
    name: 'connections',
    path: ['connections'],
    query: ['cursor'],
    description: 'GitHub, GitLab and Jira connections of the visible Repositories.',
    read: (ctx, _vars, query) => paginate(connections(ctx), query.cursor),
  },
  {
    name: 'automations',
    path: ['automations'],
    query: ['state', 'repository', 'cursor'],
    description: 'Automations, optionally by state (active, paused, needs_you, closed) and Repository.',
    read: (ctx, _vars, query) => automationList(ctx, query),
  },
  {
    name: 'automation',
    path: ['automations', ':id'],
    query: [],
    description: 'Settings, instructions, state, allowed actions and last Run of one Automation.',
    read: (ctx, vars) => automationDetail(ctx, idOf(vars.id!)),
  },
  {
    name: 'needs-you',
    path: ['needs-you'],
    query: ['cursor'],
    description: 'Automations waiting for a human decision, with the reason.',
    read: (ctx, _vars, query) => needsYouList(ctx, query.cursor),
  },
  {
    name: 'automation-runs',
    path: ['automations', ':id', 'runs'],
    query: ['cursor'],
    description: 'Runs of one Automation, newest first.',
    read: (ctx, vars, query) => runList(ctx, idOf(vars.id!), query.cursor),
  },
  {
    name: 'run',
    path: ['runs', ':id'],
    query: [],
    description: 'Outcome, summary, error and branch of one Run.',
    read: (ctx, vars) => runDetail(ctx, idOf(vars.id!)),
  },
  {
    name: 'run-transcript',
    path: ['runs', ':id', 'transcript'],
    query: ['cursor'],
    description: 'The transcript of a Run, 20,000 characters per page. Read the same cursor again for newer text.',
    read: (ctx, vars, query) => transcriptPage(ctx, idOf(vars.id!), query.cursor),
  },
];

export const isStatic = (resource: ResourceDefinition) => resource.path.every((segment) => !segment.startsWith(':'));

export function bareUri(resource: ResourceDefinition): string {
  return SCHEME + resource.path.map((s) => (s.startsWith(':') ? `{${s.slice(1)}}` : s)).join('/');
}

export const templateUri = (resource: ResourceDefinition): string =>
  bareUri(resource) + (resource.query.length === 0 ? '' : `{?${resource.query.join(',')}}`);

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw notFound('Resource not found');
  }
}

// The SDK's own {?...} templates require every variable in order, so URIs are matched here.
export function readResource(ctx: Context, uri: string): unknown {
  const separator = uri.indexOf('?');
  const location = separator === -1 ? uri : uri.slice(0, separator);
  const segments = location.startsWith(SCHEME) ? location.slice(SCHEME.length).split('/') : [];
  const resource = RESOURCES.find(
    ({ path }) =>
      path.length === segments.length &&
      path.every((part, i) => (part.startsWith(':') ? segments[i] !== '' : part === segments[i])),
  );
  if (resource === undefined) throw notFound('Resource not found');

  const query: Query = {};
  for (const [key, value] of new URLSearchParams(separator === -1 ? '' : uri.slice(separator + 1))) {
    if (!resource.query.includes(key) || query[key] !== undefined) {
      throw invalidInput(key, `Unexpected query parameter "${key}"`);
    }
    query[key] = value;
  }
  const vars = Object.fromEntries(
    resource.path.flatMap((part, i) => (part.startsWith(':') ? [[part.slice(1), decode(segments[i]!)]] : [])),
  );
  return resource.read(ctx, vars, query);
}
