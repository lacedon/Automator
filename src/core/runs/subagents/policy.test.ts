import { describe, expect, test } from 'vitest';
import { effectivePolicy } from './policy';
import type { SubAgentSpec } from './types';

const sub = (over: Partial<SubAgentSpec> = {}): SubAgentSpec => ({
  name: 'helper',
  description: 'd',
  instructions: 'do it',
  allowAllTools: true,
  allowedTools: [],
  blockedTools: [],
  ...over,
});
const run = (over: Partial<SubAgentSpec> = {}) => sub(over);

describe('effectivePolicy (AC41, AC44)', () => {
  test('both allow-all: nothing restricted, denyTools still blocked', () => {
    expect(effectivePolicy(sub(), run(), ['Bash'])).toEqual({ allowAll: true, allowed: [], blocked: ['Bash'] });
  });

  test('sub allow-all inherits the Run agent allow-list', () => {
    const policy = effectivePolicy(sub(), run({ allowAllTools: false, allowedTools: ['Read', 'Grep'] }), []);
    expect(policy).toEqual({ allowAll: false, allowed: ['Read', 'Grep'], blocked: [] });
  });

  test('Run agent allow-all leaves the sub-agent allow-list as is', () => {
    const policy = effectivePolicy(sub({ allowAllTools: false, allowedTools: ['Read'] }), run(), []);
    expect(policy).toEqual({ allowAll: false, allowed: ['Read'], blocked: [] });
  });

  test('two allow-lists intersect', () => {
    const policy = effectivePolicy(
      sub({ allowAllTools: false, allowedTools: ['Read', 'Bash', 'Edit'] }),
      run({ allowAllTools: false, allowedTools: ['Read', 'Edit', 'Grep'] }),
      [],
    );
    expect(policy).toEqual({ allowAll: false, allowed: ['Read', 'Edit'], blocked: [] });
  });

  test('disjoint allow-lists give an empty allow-list, not allow-all', () => {
    const policy = effectivePolicy(
      sub({ allowAllTools: false, allowedTools: ['Bash'] }),
      run({ allowAllTools: false, allowedTools: ['Read'] }),
      [],
    );
    expect(policy).toEqual({ allowAll: false, allowed: [], blocked: [] });
  });

  test('blocked lists of both agents and denyTools are united without duplicates, and win over allow', () => {
    const policy = effectivePolicy(sub({ blockedTools: ['Bash', 'Edit'] }), run({ blockedTools: ['Edit', 'Write'] }), [
      'Bash',
      'WebFetch',
    ]);
    expect(policy.blocked).toEqual(['Bash', 'Edit', 'Write', 'WebFetch']);
  });

  test('a blocked tool is removed from the allow-list', () => {
    const policy = effectivePolicy(
      sub({ allowAllTools: false, allowedTools: ['Read', 'Bash'], blockedTools: ['Bash'] }),
      run(),
      [],
    );
    expect(policy).toEqual({ allowAll: false, allowed: ['Read'], blocked: ['Bash'] });
  });

  test('without a Run agent only the sub-agent policy and denyTools apply', () => {
    expect(effectivePolicy(sub({ blockedTools: ['Edit'] }), null, ['Bash'])).toEqual({
      allowAll: true,
      allowed: [],
      blocked: ['Edit', 'Bash'],
    });
  });
});
