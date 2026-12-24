import { describe, expect, test } from 'vitest';
import {
  agentDescription,
  isValidAgentName,
  normalizeAgentNames,
  normalizeAgentName,
  uniqueAgentName,
} from './agentName';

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

describe('README is reserved (the folder reader skips readme.md)', () => {
  test('is rejected in any case', () => {
    for (const name of ['README', 'readme', 'ReadMe']) expect(isValidAgentName(name)).toBe(false);
    expect(isValidAgentName('readme-2')).toBe(true);
  });
  test('normalize and unique never produce it', () => {
    expect(normalizeAgentName('README')).toBe('readme-agent');
    expect(normalizeAgentName('Read Me')).toBe('readMe-agent');
    expect(normalizeAgentName(' readme ')).toBe('readme-agent');
    expect(uniqueAgentName('readme', new Set())).toBe('readme-agent');
    expect(normalizeAgentNames(['README', 'readme'])).toEqual(['readme-agent', 'readme-agent-2']);
  });
});

describe('agentDescription', () => {
  test('falls back to a constant text naming the agent', () => {
    expect(agentDescription('x', '')).toBe('Automator agent x');
    expect(agentDescription('x', '  ')).toBe('Automator agent x');
    expect(agentDescription('x', 'Real')).toBe('Real');
  });
});
