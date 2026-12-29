import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { catalog } from '../catalog.js';
import { REGISTRY } from '../registry.js';
import {
  checkRules,
  ruleEight,
  ruleEleven,
  ruleFifteen,
  ruleFourteen,
  ruleInput,
  ruleNine,
  ruleOne,
  ruleSeventeen,
  ruleSixteen,
  ruleTen,
  ruleThirteen,
  ruleThree,
  ruleTwelve,
  ruleTwo,
  type Lookup,
  type RuleInput,
} from './bundle-rules.js';

// The repo has one bundle (chat-notifications), so rules 1 and 13 check only the sets that are in the repo.
// Set this to true once every area is in: then they also demand a home for every feature and all eight starters.
const ALL_SETS_IN_REPO = false;

const SKILLS = fileURLToPath(new URL('../../../../skills', import.meta.url));
const repo = ruleInput(REGISTRY, catalog, (name) => existsSync(join(SKILLS, name, 'SKILL.md')), ALL_SETS_IN_REPO);
const [base] = repo.bundles;
if (base === undefined) throw new Error('the repo catalog has no bundle');

const manual: Lookup = { switch: { kind: 'manual', howTo: 'Set it by hand.' }, effects: [] };

/** The repo input with extra registry entries, for bad data that names features the repo does not have. */
function withFeatures(input: RuleInput, extra: Record<string, Lookup>): RuleInput {
  return { ...input, features: new Map([...input.features, ...Object.entries(extra)]) };
}

describe('bundle rules: the repo catalog', () => {
  it('breaks no rule that is checked here', () => {
    expect(checkRules(repo)).toEqual([]);
  });
});

describe('rule 1: a feature has one home', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleOne(repo)).toEqual([]);
  });

  it('flags a feature that is in two bundles', () => {
    const copy = { ...base, id: 'copy-of-chat-notifications' };
    expect(ruleOne({ ...repo, bundles: [...repo.bundles, copy] })).not.toEqual([]);
  });
});

describe('rule 2: every id exists, and uses does not name an own member', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleTwo(repo)).toEqual([]);
  });

  it('flags a misspelt feature in uses', () => {
    expect(ruleTwo({ ...repo, bundles: [{ ...base, uses: [{ anyOf: ['telegrm'] }] }] })).not.toEqual([]);
  });
});

describe('rule 3: uses creates no loop between bundles', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleThree(repo)).toEqual([]);
  });

  it('flags two bundles that use each other', () => {
    const input = withFeatures(repo, { 'loop-x': manual, 'loop-y': manual });
    const a = { ...base, id: 'loop-a', core: [{ feature: 'loop-x' }], choices: [], addons: [], uses: [{ anyOf: ['loop-y'] }] };
    const b = { ...base, id: 'loop-b', core: [{ feature: 'loop-y' }], choices: [], addons: [], uses: [{ anyOf: ['loop-x'] }] };
    expect(ruleThree({ ...input, bundles: [a, b] })).not.toEqual([]);
  });
});

describe('rule 8: a switch with modes names an existing mode', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleEight(repo)).toEqual([]);
  });

  it('flags a member of a switch with modes that names no mode', () => {
    const input = withFeatures(repo, {
      'modes-x': { switch: { kind: 'env', env: 'OMC_MODES_X', on: '1', off: '0', modes: [{ value: 'deep', label: 'Deep' }] }, effects: [] },
    });
    expect(ruleEight({ ...input, bundles: [{ ...base, core: [{ feature: 'modes-x' }] }] })).not.toEqual([]);
  });
});

describe('rule 9: a part or add-on with a serious effect has startsOff or onBecause', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleNine(repo)).toEqual([]);
  });

  it('flags an add-on that sends data and has neither text', () => {
    const input = withFeatures(repo, {
      'sends-x': { switch: manual, effects: [{ kind: 'sends-data', when: 'on', text: 'Sends your text.' }] },
    });
    expect(ruleNine({ ...input, bundles: [{ ...base, addons: [...base.addons, { feature: 'sends-x', without: 'Nothing is sent.' }] }] })).not.toEqual([]);
  });
});

describe('rule 10: onBecause is not on a road, startsOff is not on the core', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleTen(repo)).toEqual([]);
  });

  it('flags startsOff in the core', () => {
    expect(ruleTen({ ...repo, bundles: [{ ...base, core: [{ feature: 'notify', startsOff: 'Set it up first.' }] }] })).not.toEqual([]);
  });

  it('flags onBecause on a road of a choice', () => {
    const choices = base.choices.map((choice, index) =>
      index === 0 ? { ...choice, of: choice.of.map((item, at) => (at === 0 ? { ...item, onBecause: 'Sends data.' } : item)) } : choice,
    );
    expect(ruleTen({ ...repo, bundles: [{ ...base, choices }] })).not.toEqual([]);
  });
});

describe('rule 11: choices have two items, pick all stands alone', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleEleven(repo)).toEqual([]);
  });

  it('flags pick all next to a core', () => {
    const checks = {
      id: 'checks',
      title: 'Edit checks',
      pick: 'all' as const,
      of: [
        { feature: 'checks-a', without: 'Risky edits pass.' },
        { feature: 'checks-b', without: 'Generated files can change.' },
      ],
    };
    expect(ruleEleven({ ...repo, bundles: [{ ...base, choices: [...base.choices, checks] }] })).not.toEqual([]);
  });
});

describe('rule 12: a bundle has a member and its texts fit the limits', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleTwelve(repo)).toEqual([]);
  });

  it('flags a bundle with an empty core and no choice', () => {
    expect(ruleTwelve({ ...repo, bundles: [{ ...base, core: [], choices: [] }] })).not.toEqual([]);
  });
});

describe('rule 13: starters are 1 to 8, each used once', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleThirteen(repo)).toEqual([]);
  });

  it('flags two bundles with the same starter', () => {
    const copy = { ...base, id: 'copy-of-chat-notifications' };
    expect(ruleThirteen({ ...repo, bundles: [base, copy] })).not.toEqual([]);
  });
});

describe('rule 14: conflict pairs are real, listed once, and one sentence', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleFourteen(repo)).toEqual([]);
  });

  it('flags a pair listed in both orders and an unknown id', () => {
    const conflicts = [
      ...repo.conflicts,
      { a: 'trace-events', b: 'hook-timing', text: 'Duplicate.' },
      { a: 'hook-timing', b: 'trace-events', text: 'Duplicate.' },
      { a: 'security-*', b: 'trace-events', text: 'Unknown.' },
    ];
    expect(ruleFourteen({ ...repo, conflicts })).not.toEqual([]);
  });
});

describe('rule 15: features that a bundle turns on together are not a conflict pair', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleFifteen(repo)).toEqual([]);
  });

  it('flags two add-ons without startsOff that are a pair', () => {
    const input = withFeatures(repo, { 'pair-a': manual, 'pair-b': manual });
    const bundle = {
      ...base,
      addons: [
        { feature: 'pair-a', without: 'A is lost.' },
        { feature: 'pair-b', without: 'B is lost.' },
      ],
    };
    const conflicts = [...repo.conflicts, { a: 'pair-a', b: 'pair-b', text: 'They clash.' }];
    expect(ruleFifteen({ ...input, bundles: [bundle], conflicts })).not.toEqual([]);
  });
});

describe('rule 16: a standalone entry has a kind, a reason, and a pair when it is CONFLICT', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleSixteen(repo)).toEqual([]);
  });

  it('flags kind CONFLICT without a pair', () => {
    const input = withFeatures(repo, { 'lone-x': manual });
    const standalone = [...repo.standalone, { feature: 'lone-x', kind: 'CONFLICT' as const, reason: 'A reason of enough length.' }];
    expect(ruleSixteen({ ...input, standalone })).not.toEqual([]);
  });
});

describe('rule 17: every skill of a bundle has its SKILL.md', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleSeventeen(repo)).toEqual([]);
  });

  it('flags a misspelt skill name', () => {
    expect(ruleSeventeen({ ...repo, bundles: [{ ...base, skills: ['gard'] }] })).not.toEqual([]);
  });
});
