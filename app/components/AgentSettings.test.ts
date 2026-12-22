import { expect, test, vi } from 'vitest';
import { createTranslator } from 'next-intl';
import type { AgentAssignment, WorkflowType } from '@core/index';
import en from '../../messages/en.json';
import { buildAgentDeletionMessage } from './AgentSettings';

const t = createTranslator({ locale: 'en', messages: en, namespace: 'AgentSettings' });

vi.mock('../actions/agents', () => ({}));

test('buildAgentDeletionMessage lists every affected slot', () => {
  const references: AgentAssignment[] = [
    { repository: null, workflowType: 'mr-watch', agent: 'Reviewer' },
    { repository: 'api', workflowType: 'free-adhoc', agent: 'Reviewer' },
    { repository: 'pages', workflowType: 'jira-watch', agent: 'Reviewer' },
  ];
  const labels = new Map<WorkflowType, string>([
    ['mr-watch', 'Merge Request Automation'],
    ['jira-watch', 'Jira Automation'],
    ['free-adhoc', 'Free Adhoc'],
  ]);

  expect(buildAgentDeletionMessage('Reviewer', references, labels, t)).toBe(
    'Delete Agent "Reviewer"? It is assigned to: Default · Merge Request Automation; api · Free Adhoc; pages · Jira Automation. Each of these slots will have no Agent and block Runs until you assign another one.',
  );
});

test('buildAgentDeletionMessage preserves the unassigned wording', () => {
  expect(buildAgentDeletionMessage('Reviewer', [], new Map(), t)).toBe(
    'Delete Agent "Reviewer"? It is not assigned anywhere.',
  );
});
