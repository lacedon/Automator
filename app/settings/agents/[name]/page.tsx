import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { AgentForm } from '../../../components/AgentSettings';
import { getCore } from '../../../lib/core';

export const dynamic = 'force-dynamic';

export default async function AgentPage({ params }: { params: Promise<{ name: string }> }) {
  const name = decodeURIComponent((await params).name);
  const core = getCore();
  const t = await getTranslations('AgentSettings');
  // An old name still opens the renamed Agent (rename aliases).
  const agent = core.agents.findAgent(name);
  if (agent === null) notFound();
  const serves = core.agents.listAssignments().filter((a) => a.agent?.toLowerCase() === agent.name.toLowerCase());
  return (
    <div className="agent-page">
      <Link href="/settings/agents" className="plain-link">
        {t('backToSettings')}
      </Link>
      <h1 className="page-title">{agent.name}</h1>
      <p className="muted">
        {serves.length === 0
          ? t('notAssigned')
          : t('serves', {
              slots: serves.map((a) => `${a.repository ?? t('slotDefault')} · ${a.workflowType}`).join('; '),
            })}
      </p>
      <AgentForm key={`${agent.updatedAt}`} agent={agent} rows={24} />
    </div>
  );
}
