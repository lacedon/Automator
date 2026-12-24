import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { AgentForm } from '../../../components/AgentSettings';
import { getCore } from '../../../lib/core';

export const dynamic = 'force-dynamic';

// A malformed percent-escape in the URL is a missing Agent, not a server error.
function decodeName(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export default async function AgentPage({
  params,
  searchParams,
}: {
  params: Promise<{ name: string }>;
  searchParams: Promise<{ source?: string }>;
}) {
  const name = decodeName((await params).name);
  if (name === null) notFound();
  const core = getCore();
  const t = await getTranslations('AgentSettings');
  // An old name still opens the renamed Agent (rename aliases).
  // `?source=db` opens a shadowed DB Agent, whose name a file Agent holds.
  const source = (await searchParams).source;
  const agent =
    source === 'db' || source === 'file'
      ? (core.agents.list().find((a) => a.source === source && a.name.toLowerCase() === name.toLowerCase()) ?? null)
      : core.agents.find(name);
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
      <AgentForm key={agent.hash} agent={agent} rows={24} />
    </div>
  );
}
