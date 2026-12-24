import { expect, test } from 'vitest';
import { defaultAgentName } from './defaultAgent';

const assignments = [
  { repository: null, workflowType: 'mr-watch' as const, agent: 'one' },
  { repository: 'pages', workflowType: 'mr-watch' as const, agent: 'two' },
  { repository: 'blocked', workflowType: 'mr-watch' as const, agent: null },
];

test('prefers the Repository assignment, then the default, and treats a cleared assignment as none', () => {
  expect(defaultAgentName(assignments, 'pages', 'mr-watch')).toBe('two');
  expect(defaultAgentName(assignments, 'other', 'mr-watch')).toBe('one');
  expect(defaultAgentName(assignments, 'blocked', 'mr-watch')).toBeNull();
  expect(defaultAgentName(assignments, 'pages', 'jira-watch')).toBeNull();
});
