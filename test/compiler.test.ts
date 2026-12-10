import { describe, expect, it } from 'vitest';
import { compileRule, compileRuleset, compileRulesetCached } from '../src/compiler';
import { COMPILER_CASES, rawRule } from './compiler-corpus';

describe('compiler corpus', () => {
  it('has at least 60 cases', () => {
    expect(COMPILER_CASES.length).toBeGreaterThanOrEqual(60);
  });

  for (const testCase of COMPILER_CASES) {
    it(`compiles: ${testCase.name}`, () => {
      const rule = compileRule(rawRule(testCase.text));

      expect(rule.when).toEqual(testCase.when);
      expect(rule.then.decision).toBe(testCase.decision);
      expect(rule.then.reason).toBe(testCase.reason);
      expect(rule.then.freeze).toBe(testCase.freeze ?? false);
      expect(rule.stop).toBe(testCase.stop ?? false);
    });
  }
});

describe('compiler ruleset behaviour', () => {
  it('evaluates rules in priority order, ties broken by id ascending', () => {
    const compiled = compileRuleset({
      version: 'R-TEST',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        rawRule('If the amount is 1 or more, then decline it as an account takeover, and keep checking the rest.', 'R-B', 10),
        rawRule('If the amount is 1 or more, then decline it as mule activity, and keep checking the rest.', 'R-A', 10),
        rawRule('If the amount is 1 or more, then decline it as card testing, and keep checking the rest.', 'R-C', 5),
      ],
    });

    expect(compiled.rules.map((r) => r.id)).toEqual(['R-C', 'R-A', 'R-B']);
  });

  it('collects the facts read by enabled rules only', () => {
    const compiled = compileRuleset({
      version: 'R-TEST',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-ON',
          priority: 10,
          enabled: true,
          text: 'If the amount is 1 or more, then decline it as an account takeover, and keep checking the rest.',
        },
        {
          id: 'R-OFF',
          priority: 20,
          enabled: false,
          text: 'If the rail is "RTGS", then decline it as card testing, and keep checking the rest.',
        },
      ],
    });

    expect(compiled.reads).toContain('event.amount');
    expect(compiled.reads).not.toContain('event.rail');
    expect(compiled.enabledById['R-OFF']).toBe(false);
  });

  it('caches a compiled ruleset by its text', () => {
    const ruleset = {
      version: 'R-TEST',
      default: { decision: 'APPROVE' as const, reason: 'NONE' as const },
      rules: [rawRule('If the amount is 1 or more, then decline it as an account takeover, and keep checking the rest.', 'R-1', 10)],
    };

    const first = compileRulesetCached(ruleset);
    const second = compileRulesetCached(ruleset);
    expect(first).toBe(second);
  });
});
