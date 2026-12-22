import { describe, expect, test } from 'vitest';
import { isValidAgentName, normalizeAgentNames, normalizeAgentName } from './agentName';

describe('isValidAgentName', () => {
  test('accepts safe file stems and rejects everything else', () => {
    for (const name of ['a', 'tl-planner', 'A1.b_c-d', 'default-mrWatch']) expect(isValidAgentName(name)).toBe(true);
    for (const name of ['', '.hidden', '-x', '_x', 'a/b', 'a b', '..', '../x', 'ünï']) {
      expect(isValidAgentName(name)).toBe(false);
    }
  });
});

describe('normalizeAgentName', () => {
  test('splits on slashes, camelCases each part and joins with dashes (AC35)', () => {
    expect(normalizeAgentName('Default / MR Watch')).toBe('default-mrWatch');
    expect(normalizeAgentName('pages / Ticket Ad-hoc')).toBe('pages-ticketAd-hoc');
    expect(normalizeAgentName('owner/repo / Jira Watch')).toBe('owner-repo-jiraWatch');
    expect(normalizeAgentName('Strict reviewer')).toBe('strictReviewer');
  });

  test('always produces a valid name', () => {
    for (const raw of ['', '   ', '///', '../etc', '.dot', 'Ünïcode Name', '!!!', 'a  b\tc']) {
      expect(isValidAgentName(normalizeAgentName(raw))).toBe(true);
    }
  });

  test('keeps an already valid name unchanged', () => {
    expect(normalizeAgentName('tl-planner')).toBe('tl-planner');
    expect(normalizeAgentName('Reviewer')).toBe('reviewer');
  });
});

describe('normalizeAgentNames', () => {
  test('suffixes case-insensitive collisions with -2, -3 in input order (AC35)', () => {
    expect(normalizeAgentNames(['Default', 'default', 'DEFAULT', 'Other'])).toEqual([
      'default',
      'default-2',
      'default-3',
      'other',
    ]);
  });

  test('does not collide with a name already taken by a later agent', () => {
    expect(normalizeAgentNames(['Default', 'Default', 'default-2'])).toEqual(['default', 'default-2', 'default-2-2']);
  });
});
