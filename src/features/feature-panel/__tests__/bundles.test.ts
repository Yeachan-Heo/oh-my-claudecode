import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { catalog } from '../catalog.js';
import { REGISTRY } from '../registry.js';
import { planBundle } from '../bundle-plan.js';
import { retiredBundleProblem } from '../bundle-plan-planning.js';
import { bundleView, viewOf } from '../bundle-plan-state.js';
import { loadPanelWith } from '../panel.js';
import { depsWith, useBundleSandbox, userEnv } from './bundle-plan-fixture.js';
import {
  checkRules,
  ruleEight,
  ruleEleven,
  ruleFifteen,
  ruleFive,
  ruleFour,
  ruleFourteen,
  ruleInput,
  ruleNine,
  ruleOne,
  ruleSeven,
  ruleSeventeen,
  ruleSix,
  ruleSixteen,
  ruleTen,
  ruleThirteen,
  ruleThree,
  ruleTwelve,
  ruleTwo,
  type Lookup,
  type RuleInput,
} from './bundle-rules.js';

// All the bundle sets of the catalog are in the repo, so rules 1 and 13 also demand a home for every feature and all eight starters.
// Set this to false while a set is missing: then they check only the sets that are in the repo.
const ALL_SETS_IN_REPO = true;

const SKILLS = fileURLToPath(new URL('../../../../skills', import.meta.url));
const repo = ruleInput(REGISTRY, catalog, (name) => existsSync(join(SKILLS, name, 'SKILL.md')), ALL_SETS_IN_REPO);
// The tests copy this bundle. It is looked up by id, so the order of the catalog does not matter.
const base = repo.bundles.find((bundle) => bundle.id === 'chat-notifications');
if (base === undefined) throw new Error('the repo catalog has no bundle chat-notifications');

const manual: Lookup = { switch: { kind: 'manual', howTo: 'Set it by hand.' }, effects: [], title: 'Manual test feature', needs: [] };
/** Needs the reply feature, which no chat platform of the repo bundle provides. */
const reliesOnReply: Lookup = {
  switch: { kind: 'env', env: 'OMC_RELIES_ON_REPLY', on: '1', off: '0' },
  effects: [],
  title: 'Relies on reply',
  needs: [{ kind: 'feature', anyOf: ['reply-enabled'] }],
};
/** Needs the room event option of reply-enabled, which the need meets alone. */
const needsRooms: Lookup = {
  switch: { kind: 'env', env: 'OMC_NEEDS_ROOMS', on: '1', off: '0' },
  effects: [],
  title: 'Needs rooms',
  needs: [{ kind: 'env', anyOf: ['OMC_ROOM_EVENTS'], values: { OMC_ROOM_EVENTS: '1' } }],
};

/** The repo input with extra registry entries, for bad data that names features the repo does not have. */
function withFeatures(input: RuleInput, extra: Record<string, Lookup>): RuleInput {
  return { ...input, features: new Map([...input.features, ...Object.entries(extra)]) };
}

describe('bundle rules: the repo catalog', () => {
  it('breaks no rule that is checked here', () => {
    expect(checkRules(repo)).toEqual([]);
  });
});

/** The four kinds of user who meet the project memory set, by the values in their settings file, with the rows of turning it on. */
const MEMORY_USERS: Array<{ who: string; env: Record<string, string>; state: string; has: string[]; lacks: string[] }> = [
  {
    who: 'a new user',
    env: {},
    state: 'off',
    has: ['memory', 'memory-recall', 'memory-index', 'memory-history', 'off-record'],
    lacks: ['auto-memory'],
  },
  {
    who: 'a user with only project-recall',
    env: { OMC_MEMORY_RECALL: 'on' },
    state: 'off',
    has: ['memory', 'memory-index', 'off-record'],
    lacks: ['memory-recall'],
  },
  {
    who: 'a user with only decision-memory',
    env: { OMC_MEMORY: '1' },
    state: 'on',
    has: ['memory-capture', 'memory-history'],
    lacks: ['memory', 'memory-recall', 'memory-index', 'recall-search', 'off-record'],
  },
  {
    who: 'a user with both',
    env: { OMC_MEMORY: '1', OMC_MEMORY_RECALL: 'on' },
    state: 'on',
    has: ['memory-capture', 'memory-history'],
    lacks: ['memory', 'memory-recall', 'memory-index', 'recall-search', 'off-record'],
  },
];

describe('the project memory bundle', () => {
  useBundleSandbox();
  const bundle = repo.bundles.find((item) => item.id === 'project-memory');

  it('is one memory set: OMC_MEMORY as its core, and the parts that it turns on or that are added to it', () => {
    expect(bundle?.core.map((member) => member.feature)).toEqual(['memory']);
    expect(bundle?.choices).toEqual([]);
    expect(bundle?.uses).toEqual([]);
    expect(bundle?.addons.map((member) => member.feature)).toEqual([
      'memory-recall',
      'memory-index',
      'memory-capture',
      'memory-utility',
      'memory-guard',
      'recall-search',
      'memory-history',
      'off-record',
      'project-memory-frame',
      'top-of-mind-directives',
      'tools-memory-directives',
      'auto-memory',
    ]);
    expect(repo.features.get('memory')?.switch).toEqual({ kind: 'env', env: 'OMC_MEMORY', on: '1', off: '0' });
  });

  it('is the starter at place 6 that project-recall held, and no bundle keeps either old id', () => {
    expect(repo.bundles.filter((item) => item.starter === 6).map((item) => item.id)).toEqual(['project-memory']);
    expect(repo.bundles.filter((item) => item.id === 'project-recall' || item.id === 'decision-memory')).toEqual([]);
  });

  it('keeps memory-history in the memory set only, not in the copies bundle', () => {
    const copies = repo.bundles.find((item) => item.id === 'memory-copies');
    expect(copies?.choices.flatMap((choice) => choice.of.map((member) => member.feature))).not.toContain('memory-history');
    expect(bundle?.addons.map((member) => member.feature)).toContain('memory-history');
  });

  it('says where the files are, how to turn it off and that the files stay', () => {
    const bundleAfter = catalog.guides.bundles['project-memory']?.after;
    const featureAfter = catalog.guides.features.memory?.after;
    expect(bundleAfter).toContain('omc features bundle disable project-memory');
    expect(featureAfter).toContain('omc features disable memory');
    for (const after of [bundleAfter, featureAfter]) {
      expect(after).toContain('.omc/wiki');
      expect(after).toMatch(/the files stay/i);
    }
  });

  it('says that the change record is an add-on, and that OMC_MEMORY=1 does not turn it on', () => {
    expect(viewOf(loadPanelWith(depsWith({}, { OMC_MEMORY: '1' })), 'memory-history').state).toBe('off');
    expect(catalog.guides.bundles['project-memory']?.after).toContain('This set adds the change record.');
  });

  it('names the set for an old id, and for no other id', () => {
    expect(retiredBundleProblem('decision-memory')).toContain('project-memory');
    expect(retiredBundleProblem('project-recall')).toContain('project-memory');
    expect(retiredBundleProblem('project-memory')).toBeUndefined();
    expect(retiredBundleProblem('no-such-bundle')).toBeUndefined();
  });

  for (const user of MEMORY_USERS) {
    describe(user.who, () => {
      it('has the state that its own switches give, and the update sets no switch', () => {
        const model = loadPanelWith(depsWith({}, user.env));
        expect(bundleView(model, catalog, 'project-memory').state).toBe(user.state);
        expect(userEnv()).toEqual(user.env);
      });

      it('plans only the differences on turning on, and leaves the auto summaries off', () => {
        const plan = planBundle(loadPanelWith(depsWith({}, user.env)), catalog, 'project-memory', 'on');
        const rows = plan.rows.map((row) => row.id);
        for (const id of user.has) expect(rows).toContain(id);
        for (const id of user.lacks) expect(rows).not.toContain(id);
        expect(plan.left.map((item) => item.id)).toContain('auto-memory');
      });

      it('shows the memory review in the plan, and a plan that is not applied writes nothing', () => {
        const plan = planBundle(loadPanelWith(depsWith({}, user.env)), catalog, 'project-memory', 'on');
        expect(plan.byHand.find((item) => item.id === 'memory')?.howTo).toContain('omc memory review');
        planBundle(loadPanelWith(depsWith({}, user.env)), catalog, 'project-memory', 'off');
        expect(userEnv()).toEqual(user.env);
      });
    });
  }
});

describe('off-record: one set, project memory', () => {
  const membersOf = (id: string): string[] => {
    const item = repo.bundles.find((bundle) => bundle.id === id);
    return [...(item?.core ?? []), ...(item?.choices.flatMap((choice) => choice.of) ?? []), ...(item?.addons ?? [])].map((member) => member.feature);
  };

  it('is a member of project-memory and of no other set', () => {
    expect(repo.bundles.filter((bundle) => membersOf(bundle.id).includes('off-record')).map((bundle) => bundle.id)).toEqual(['project-memory']);
  });

  it('leaves the private-data set with its other parts and add-on, and its summary does not name off-record', () => {
    const privateData = repo.bundles.find((bundle) => bundle.id === 'private-data');
    expect(membersOf('private-data')).toEqual(['public-boundary', 'private-tags', 'redact-tool-output']);
    expect(privateData?.choices.map((choice) => choice.pick)).toEqual(['all']);
    expect(privateData?.summary).not.toMatch(/off-record/);
  });
});

describe('rule 1: a feature has one home', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleOne(repo)).toEqual([]);
  });

  it('flags a feature with no home only when the catalog is complete', () => {
    expect(ruleOne({ ...repo, complete: true, bundles: [] }).map((error) => error.message)).toContain('no home in any bundle or standalone');
    expect(ruleOne({ ...repo, complete: false, bundles: [] })).toEqual([]);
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

describe('rule 4: a need of a core feature is met by the core, uses or a choice', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleFour(repo)).toEqual([]);
  });

  it('accepts a uses list that fits the need', () => {
    const input = withFeatures(repo, { 'reply-core': reliesOnReply });
    const bundle = { ...base, core: [{ feature: 'reply-core' }], choices: [], addons: [], uses: [{ anyOf: ['reply-enabled'] }] };
    expect(ruleFour({ ...input, bundles: [bundle] })).toEqual([]);
  });

  it('flags a core need that the choice does not meet on every road', () => {
    const input = withFeatures(repo, { 'reply-core': reliesOnReply });
    const bundle = { ...base, core: [{ feature: 'reply-core' }], addons: [], uses: [] };
    expect(ruleFour({ ...input, bundles: [bundle] }).map((error) => error.message)).toEqual([
      'core reply-core needs reply-enabled; neither the core, uses nor a choice meets it',
    ]);
  });

  it('flags a uses list that holds more than the need', () => {
    const input = withFeatures(repo, { 'reply-core': reliesOnReply });
    const uses = [{ anyOf: ['reply-enabled', 'telegram'] }];
    const bundle = { ...base, core: [{ feature: 'reply-core' }], choices: [], addons: [], uses };
    // The fit check and the missing-need check both fire; the test asserts the fit message on its own.
    expect(ruleFour({ ...input, bundles: [bundle] }).map((error) => error.message)).toContain(
      'uses reply-enabled or telegram does not fit the need of reply-core: reply-enabled',
    );
  });
});

describe('rule 5: a road of a one or any choice has its needs met', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleFive(repo)).toEqual([]);
  });

  it('flags a road whose startsOff does not name the feature it needs', () => {
    const choices = base.choices.map((choice) => ({
      ...choice,
      of: choice.of.map((item) => (item.feature === 'dingtalk' ? { ...item, startsOff: 'Set it up first.' } : item)),
    }));
    expect(ruleFive({ ...repo, bundles: [{ ...base, choices }] })).not.toEqual([]);
  });
});

describe('rule 6: a part or add-on has its needs met', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleSix(repo)).toEqual([]);
  });

  it('flags an add-on that needs a feature the bundle does not turn on', () => {
    const addons = [...base.addons, { feature: 'pressure-output', without: 'Output is not cut.', startsOff: 'Set it up first.' }];
    expect(ruleSix({ ...repo, bundles: [{ ...base, addons }] })).not.toEqual([]);
  });

  it('accepts a startsOff that names the feature it needs by its title', () => {
    const addons = [
      ...base.addons,
      { feature: 'pressure-output', without: 'Output is not cut.', startsOff: 'Turn on OMC status line (HUD) first.' },
    ];
    expect(ruleSix({ ...repo, bundles: [{ ...base, addons }] })).toEqual([]);
  });
});

describe('rule 7: an option that a need meets alone is listed on the member', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleSeven(repo)).toEqual([]);
  });

  it('flags a member that leaves out the option its need meets alone', () => {
    const input = withFeatures(repo, { 'needs-rooms': needsRooms });
    const addons = [...base.addons, { feature: 'needs-rooms', without: 'Rooms are not read.' }];
    expect(ruleSeven({ ...input, bundles: [{ ...base, addons }] })).not.toEqual([]);
  });

  it('flags an option that no need of the feature meets', () => {
    const input = withFeatures(repo, { 'needs-rooms': needsRooms });
    const options = [{ name: 'OMC_ROOM_EVENTS' }, { name: 'OMC_EMAIL_TRUST_FROM' }];
    const addons = [...base.addons, { feature: 'needs-rooms', without: 'Rooms are not read.', options }];
    expect(ruleSeven({ ...input, bundles: [{ ...base, addons }] })).not.toEqual([]);
  });

  it('accepts the option that the need meets, and the option of a manual feature', () => {
    const input = withFeatures(repo, { 'needs-rooms': needsRooms });
    const addons = [
      ...base.addons,
      { feature: 'needs-rooms', without: 'Rooms are not read.', options: [{ name: 'OMC_ROOM_EVENTS' }] },
      { feature: 'team-read-guard', without: 'Workers are not read-only.', options: [{ name: 'OMC_TEAM_WORKER_PERMISSIONS', mode: 'guarded' }] },
    ];
    expect(ruleSeven({ ...input, bundles: [{ ...base, addons }] })).toEqual([]);
  });
});

describe('rule 8: a switch with modes names an existing mode', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleEight(repo)).toEqual([]);
  });

  it('flags a member that names a mode on a switch with no modes', () => {
    const input = withFeatures(repo, {
      'plain-x': { switch: { kind: 'env', env: 'OMC_PLAIN_X', on: '1', off: '0' }, effects: [], title: 'Plain switch', needs: [] },
    });
    const bundle = { ...base, core: [{ feature: 'plain-x', mode: '1' }] };
    expect(ruleEight({ ...input, bundles: [bundle] }).map((error) => error.message)).toEqual([
      'plain-x has no modes; the bundle must not name mode 1',
    ]);
  });

  it('flags a member of a switch with modes that names no mode', () => {
    const input = withFeatures(repo, {
      'modes-x': {
        switch: { kind: 'env', env: 'OMC_MODES_X', on: '1', off: '0', modes: [{ value: 'deep', label: 'Deep' }] },
        effects: [],
        title: 'Modes test feature',
        needs: [],
      },
    });
    expect(ruleEight({ ...input, bundles: [{ ...base, core: [{ feature: 'modes-x' }] }] })).not.toEqual([]);
  });
});

describe('rule 9: a part or add-on with a serious effect has startsOff or onBecause', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleNine(repo)).toEqual([]);
  });

  it.each(['costs-money', 'sends-data', 'blocks', 'removes-protection'] as const)(
    'flags an add-on with a %s effect and neither text',
    (kind) => {
      const input = withFeatures(repo, {
        'serious-x': { switch: manual.switch, effects: [{ kind, when: 'on', text: 'A serious effect.' }], title: 'Serious effect', needs: [] },
      });
      const addons = [...base.addons, { feature: 'serious-x', without: 'Nothing is lost.' }];
      expect(ruleNine({ ...input, bundles: [{ ...base, addons }] })).not.toEqual([]);
    },
  );
});

describe('rule 10: onBecause is not on a road, startsOff is not on the core', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleTen(repo)).toEqual([]);
  });

  it('flags startsOff in the core', () => {
    const core = [{ feature: 'notify', startsOff: 'Set it up first.' }];
    expect(ruleTen({ ...repo, bundles: [{ ...base, core }] })).not.toEqual([]);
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
    const messages = ruleTwelve({ ...repo, bundles: [{ ...base, core: [], choices: [] }] }).map((error) => error.message);
    expect(messages).toEqual(['no member in the core or in a choice']);
  });

  it('flags a title of 41 characters and a summary of 111, and accepts 40 and 110', () => {
    const over = ruleTwelve({ ...repo, bundles: [{ ...base, title: 'x'.repeat(41), summary: 'y'.repeat(111) }] }).map((error) => error.message);
    expect(over).toEqual(['title has 41 characters; at most 40', 'summary has 111 characters; at most 110']);
    const at = ruleTwelve({ ...repo, bundles: [{ ...base, title: 'x'.repeat(40), summary: 'y'.repeat(110) }] });
    expect(at).toEqual([]);
  });

  it('flags a member text over 110 characters, with the feature and the key named', () => {
    const core = [{ feature: 'notify', without: 'w'.repeat(111) }];
    expect(ruleTwelve({ ...repo, bundles: [{ ...base, core }] }).map((error) => error.message)).toEqual([
      'notify without has 111 characters; at most 110',
    ]);
  });
});

describe('rule 13: starters are 1 to 8, each used once', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleThirteen(repo)).toEqual([]);
  });

  it('flags a starter that no bundle has only when the sets are complete', () => {
    expect(ruleThirteen({ ...repo, complete: true, bundles: [] }).map((error) => error.message)).toContain('no bundle has it');
    expect(ruleThirteen({ ...repo, complete: false, bundles: [] })).toEqual([]);
  });

  it('flags two bundles with the same starter', () => {
    const copy = { ...base, id: 'copy-of-chat-notifications' };
    // complete: false checks the duplicate alone, also once ALL_SETS_IN_REPO is true.
    expect(ruleThirteen({ ...repo, complete: false, bundles: [base, copy] })).not.toEqual([]);
  });
});

describe('rule 14: conflict pairs are real, listed once, and one sentence', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleFourteen(repo)).toEqual([]);
  });

  it('flags a pair that is listed in the reverse order too', () => {
    const conflicts = [
      ...repo.conflicts,
      { a: 'trace-events', b: 'hook-timing', text: 'Duplicate.' },
      { a: 'hook-timing', b: 'trace-events', text: 'Duplicate.' },
    ];
    // The catalog may already list this pair; the test counts those too.
    const listed = repo.conflicts.filter((conflict) => [conflict.a, conflict.b].sort().join('|') === 'hook-timing|trace-events').length;
    expect(ruleFourteen({ ...repo, conflicts }).map((error) => error.message)).toContain(`listed ${listed + 2} times`);
  });

  it('flags a conflict with an unknown id, with the id named', () => {
    const conflicts = [...repo.conflicts, { a: 'security-*', b: 'trace-events', text: 'Unknown.' }];
    expect(ruleFourteen({ ...repo, conflicts }).map((error) => error.message)).toContain('unknown feature security-*');
  });

  it('flags a feature that conflicts with itself', () => {
    const conflicts = [...repo.conflicts, { a: 'trace-events', b: 'trace-events', text: 'Itself.' }];
    expect(ruleFourteen({ ...repo, conflicts }).map((error) => error.message)).toContain('a feature cannot conflict with itself');
  });

  it('flags a text of two sentences, and a text without a final full stop', () => {
    const two = [...repo.conflicts, { a: 'trace-events', b: 'hook-timing', text: 'One. Two.' }];
    const open = [...repo.conflicts, { a: 'trace-events', b: 'hook-timing', text: 'No full stop' }];
    const message = 'text is not one sentence ending with a full stop';
    expect(ruleFourteen({ ...repo, conflicts: two }).map((error) => error.message)).toContain(message);
    expect(ruleFourteen({ ...repo, conflicts: open }).map((error) => error.message)).toContain(message);
  });

  it('flags a text of 111 characters and accepts one of 110', () => {
    const over = [...repo.conflicts, { a: 'trace-events', b: 'hook-timing', text: `${'a'.repeat(110)}.` }];
    const at = [...repo.conflicts, { a: 'trace-events', b: 'hook-timing', text: `${'a'.repeat(109)}.` }];
    expect(ruleFourteen({ ...repo, conflicts: over }).map((error) => error.message)).toContain('text has 111 characters; at most 110');
    expect(ruleFourteen({ ...repo, conflicts: at }).some((error) => error.message.includes('at most 110'))).toBe(false);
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

describe('rule 16: a standalone entry has a kind, a reason, a pair when it is CONFLICT, and no member needs it', () => {
  it('has no errors on the repo catalog', () => {
    expect(ruleSixteen(repo)).toEqual([]);
  });

  it('flags kind CONFLICT without a pair', () => {
    const input = withFeatures(repo, { 'lone-x': manual });
    const standalone = [...repo.standalone, { feature: 'lone-x', kind: 'CONFLICT' as const, reason: 'A reason of enough length.' }];
    expect(ruleSixteen({ ...input, standalone })).not.toEqual([]);
  });

  it('flags a standalone feature that a member needs without startsOff or uses', () => {
    const input = withFeatures(repo, {
      'lone-y': manual,
      'needs-lone': { switch: manual.switch, effects: [], title: 'Needs lone', needs: [{ kind: 'feature', anyOf: ['lone-y'] }] },
    });
    const standalone = [...repo.standalone, { feature: 'lone-y', kind: 'OWN_SERVICE' as const, reason: 'A reason of enough length.' }];
    const bundle = { ...base, core: [{ feature: 'needs-lone' }], choices: [], addons: [], uses: [] };
    expect(ruleSixteen({ ...input, standalone, bundles: [bundle] })).not.toEqual([]);
  });

  it('accepts a member that needs it only with a startsOff', () => {
    const input = withFeatures(repo, {
      'lone-y': manual,
      'needs-lone': { switch: manual.switch, effects: [], title: 'Needs lone', needs: [{ kind: 'feature', anyOf: ['lone-y'] }] },
    });
    const standalone = [...repo.standalone, { feature: 'lone-y', kind: 'OWN_SERVICE' as const, reason: 'A reason of enough length.' }];
    const addons = [{ feature: 'needs-lone', without: 'Nothing is lost.', startsOff: 'Set lone-y up first.' }];
    expect(ruleSixteen({ ...input, standalone, bundles: [{ ...base, addons, choices: [], uses: [] }] })).toEqual([]);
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
