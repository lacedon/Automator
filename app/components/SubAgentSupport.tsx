import { useTranslations } from 'next-intl';
import type { ProviderName } from '@core/index';
import { providerLabel } from '../lib/providerLabel';

type Support = Record<ProviderName, { oneShot: boolean; interactive: boolean; interactiveUnverified?: boolean }>;

// The static enforcement gaps of docs/investigations/111-provider-subagents.md, and the limits behind "not supported".
const GAP_KEYS = {
  'claude-code': 'gapClaudeCode',
  codex: 'gapCodex',
  pi: 'gapPi',
  copilot: 'gapCopilot',
  opencode: 'gapOpencode',
} as const satisfies Record<ProviderName, string>;
const LIMIT_KEYS = { copilot: 'limitCopilot', codex: 'limitCodex', opencode: 'limitOpencode' } as const;

// Read-only: which providers can delegate to Agents as sub-agents, where, and what Automator cannot enforce there.
export function SubAgentSupport({ support }: { support: Support }) {
  const t = useTranslations('AgentSettings');
  const providers = Object.keys(support) as ProviderName[];
  const mark = (supported: boolean) => (supported ? t('supported') : t('unsupported'));
  return (
    <>
      <h2 className="section-h">{t('subAgentsHeading')}</h2>
      <p className="muted">{t('subAgentsIntro')}</p>
      <table className="table zebra-table" aria-label={t('subAgentsHeading')}>
        <thead>
          <tr>
            <th scope="col">{t('providerCol')}</th>
            <th scope="col" className="nowrap-col">
              {t('oneShotCol')}
            </th>
            <th scope="col" className="nowrap-col">
              {t('interactiveCol')}
            </th>
            <th scope="col">{t('limitCol')}</th>
            <th scope="col">{t('gapsCol')}</th>
          </tr>
        </thead>
        <tbody>
          {providers.map((provider) => {
            const limit = provider in LIMIT_KEYS ? LIMIT_KEYS[provider as keyof typeof LIMIT_KEYS] : null;
            return (
              <tr key={provider}>
                <th scope="row" className="entity-name">
                  {providerLabel(provider)}
                </th>
                <td className="nowrap-col">
                  <span>{mark(support[provider].oneShot)}</span>
                </td>
                <td className="nowrap-col">
                  <span>
                    {support[provider].interactive && support[provider].interactiveUnverified === true
                      ? t('unverified')
                      : mark(support[provider].interactive)}
                  </span>
                </td>
                <td>{limit === null ? <span className="muted">{t('noLimit')}</span> : t(limit)}</td>
                <td>{t(GAP_KEYS[provider])}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}
