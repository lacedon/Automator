import { getTranslations } from 'next-intl/server';
import { agentsConfig, SUB_AGENT_SUPPORT, type WorkflowType } from '@core/index';
import { AgentSettings } from '../../components/AgentSettings';
import { SubAgentSupport } from '../../components/SubAgentSupport';
import { getCore } from '../../lib/core';

export const dynamic = 'force-dynamic';

const WORKFLOW_LABEL_KEYS = {
  'mr-watch': 'wfMr',
  'jira-watch': 'wfJira',
  'free-watch': 'wfFree',
  'ticket-adhoc': 'wfTicketAdhoc',
  'free-adhoc': 'wfFreeAdhoc',
} as const satisfies Record<WorkflowType, string>;

export default async function AgentSettingsPage() {
  const core = getCore();
  const t = await getTranslations('AgentSettings');
  const WORKFLOWS = (Object.keys(WORKFLOW_LABEL_KEYS) as WorkflowType[]).map((type) => ({
    type,
    label: t(WORKFLOW_LABEL_KEYS[type]),
  }));
  const templates = WORKFLOWS.flatMap(({ type }) => core.agents.getTemplate(type) ?? []);
  return (
    <>
      <h1 className="page-title">{t('title')}</h1>
      <p className="muted">{t('intro')}</p>
      <AgentSettings
        agents={core.agents.list()}
        assignments={core.agents.listAssignments()}
        templates={templates}
        repositories={core.repositories.list().map((repository) => ({
          name: repository.name,
          status: core.repositories.status(repository.name),
        }))}
        workflows={WORKFLOWS}
        mode={agentsConfig(core.configs.forRepository(null)).source}
        problems={core.agents.problems()}
      />
      <SubAgentSupport support={SUB_AGENT_SUPPORT} />
    </>
  );
}
