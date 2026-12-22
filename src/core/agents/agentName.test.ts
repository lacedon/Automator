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

  test('keeps an already valid name unchanged, including its case', () => {
    expect(normalizeAgentName('tl-planner')).toBe('tl-planner');
    expect(normalizeAgentName('Reviewer')).toBe('Reviewer');
    expect(normalizeAgentName('Default')).toBe('Default');
    expect(normalizeAgentName('MRWatch')).toBe('MRWatch');
  });
});

describe('normalizeAgentNames', () => {
  test('suffixes case-insensitive collisions with -2, -3 in input order (AC35)', () => {
    expect(normalizeAgentNames(['Default', 'default', 'DEFAULT', 'Other'])).toEqual([
      'Default',
      'default-2',
      'DEFAULT-3',
      'Other',
    ]);
  });

  test('does not collide with a name already taken by a later agent', () => {
    expect(normalizeAgentNames(['Default', 'Default', 'default-2'])).toEqual(['Default', 'Default-2', 'default-2-2']);
  });
});

describe('name length (one validator for DB and file agents)', () => {
  test('caps names at 100 characters', () => {
    expect(isValidAgentName('a'.repeat(100))).toBe(true);
    expect(isValidAgentName('a'.repeat(101))).toBe(false);
  });

  test('normalizing an over-long name yields a valid one, also with a collision suffix', () => {
    const long = 'a'.repeat(150);
    const [first, second] = normalizeAgentNames([long, long]);
    expect(isValidAgentName(first!)).toBe(true);
    expect(isValidAgentName(second!)).toBe(true);
    expect(first).not.toBe(second);
  });
});
