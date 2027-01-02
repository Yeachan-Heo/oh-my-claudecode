// A catalog of twelve areas with 90 bundles, and the model of the features they name. The bundles that the tests press through are
// written out; the rest are plain filler that makes the list long enough to scroll.

import type {
  BundleEntry,
  Catalog,
  Effect,
  FeatureView,
  GroupId,
  PanelModel,
  SwitchView,
} from '../../../features/feature-panel/types.js';

export const GROUPS: Array<{ id: GroupId; title: string }> = [
  { id: 'code', title: 'Code and skills' },
  { id: 'git', title: 'Git and pull requests' },
  { id: 'planning', title: 'Planning and tasks' },
  { id: 'safety', title: 'Safety and privacy' },
  { id: 'memory', title: 'Memory and knowledge' },
  { id: 'sessions', title: 'Sessions and diagnostics' },
  { id: 'cost', title: 'Cost and context' },
  { id: 'messages', title: 'Messages and notifications' },
  { id: 'long-running', title: 'Long-running work' },
  { id: 'teams', title: 'Teams and agents' },
  { id: 'browser', title: 'Browser, media and tools' },
  { id: 'models', title: 'Models and providers' },
];

/** The word that only a feature's guide text holds, and the word that only a bundle's guide text holds. */
export const FEATURE_GUIDE_WORD = 'marmalade';
export const BUNDLE_GUIDE_WORD = 'rhubarb';

function switchView(overrides: Partial<SwitchView> = {}): SwitchView {
  return {
    state: 'off',
    source: 'default',
    whenUnset: { state: 'off' },
    effects: [],
    canToggle: true,
    canReset: true,
    offByUser: false,
    revision: 'rev-fixture',
    ...overrides,
  };
}

function feature(id: string, group: GroupId, overrides: Partial<FeatureView> = {}): FeatureView {
  const missing = overrides.missing ?? [];
  return {
    ...switchView(),
    id,
    title: id.replace(/-/g, ' ').replace(/^./, (letter) => letter.toUpperCase()),
    summary: `What ${id} gives you.`,
    group,
    offeredByHand: false,
    requires: [],
    appliesAfter: 'restart',
    settings: [],
    searchNames: [id],
    docs: 'docs/FEATURES.md',
    ...overrides,
    missing,
    gaps: missing.map((text) => ({ kind: 'missing' as const, text })),
  };
}

const COSTS: Effect = { kind: 'costs-money', when: 'on', text: 'Each call is billed.' };
const WRITES: Effect = { kind: 'writes-files', when: 'on', text: 'Writes a log file.' };

const NAMED: BundleEntry[] = [
  {
    id: 'chat',
    group: 'messages',
    title: 'Chat notifications',
    summary: 'Sends session messages to a chat.',
    starter: 2,
    core: [{ feature: 'chat-core' }],
    choices: [
      {
        id: 'routes',
        title: 'Where the messages go',
        pick: 'any',
        of: [{ feature: 'route-tg' }, { feature: 'route-dc' }],
      },
    ],
    addons: [
      { feature: 'chat-ledger', without: 'Messages are not logged.', startsOff: 'Writes a log only after you turn it on.' },
    ],
    uses: [],
    skills: ['configure'],
  },
  {
    id: 'checks-all',
    group: 'safety',
    title: 'Refuse risky file edits',
    summary: 'Refuses risky code patterns in writes.',
    starter: 1,
    core: [],
    choices: [
      {
        id: 'checks',
        title: 'Edit checks',
        pick: 'all',
        of: [
          { feature: 'sec-patterns', without: 'Edits with eval( are not stopped.', onBecause: 'Also refuses ordinary eval( uses.' },
          { feature: 'gen-guard', without: 'Generated files can change.', onBecause: 'Refuses only marked generated files.' },
        ],
      },
    ],
    addons: [{ feature: 'content-rules', without: 'Your rules are not applied.', startsOff: 'Does nothing until rules exist.' }],
    uses: [],
    skills: ['guard'],
  },
  {
    id: 'paid',
    group: 'cost',
    title: 'Paid summaries',
    summary: 'Summarises sessions with a paid model.',
    starter: 3,
    core: [{ feature: 'paid-core', onBecause: 'It calls a paid model for each summary.' }],
    choices: [],
    addons: [{ feature: 'paid-extra', without: 'No extra summary.', onBecause: 'Each extra summary is billed.' }],
    uses: [],
    skills: [],
  },
  {
    id: 'solo-one',
    group: 'teams',
    title: 'Delivery of team work',
    summary: 'One way to deliver a team change.',
    core: [],
    choices: [
      {
        id: 'delivery',
        title: 'How work is delivered',
        pick: 'one',
        of: [{ feature: 'pr-flow' }, { feature: 'auto-merge' }],
      },
    ],
    addons: [],
    uses: [],
    skills: [],
  },
  {
    id: 'deliver',
    group: 'teams',
    title: 'Merge a pull request',
    summary: 'Merges a pull request when it is ready.',
    core: [],
    choices: [{ id: 'merging', title: 'When to merge', pick: 'one', of: [{ feature: 'merge-now' }, { feature: 'merge-later' }] }],
    addons: [],
    uses: [],
    skills: [],
  },
  {
    id: 'multi',
    group: 'browser',
    title: 'Many routes',
    summary: 'Five ways to reach the page.',
    core: [],
    choices: [
      {
        id: 'ways',
        title: 'Ways in',
        pick: 'any',
        of: ['way-1', 'way-2', 'way-3', 'way-4', 'way-5'].map((feature) => ({ feature })),
      },
    ],
    addons: [],
    uses: [],
    skills: [],
  },
  {
    id: 'session-hand',
    group: 'sessions',
    title: 'Set by hand',
    summary: 'Its switch is set in the shell.',
    core: [{ feature: 'hand-core' }],
    choices: [],
    addons: [],
    uses: [],
    skills: [],
  },
  {
    id: 'extras',
    group: 'cost',
    title: 'Extra summaries',
    summary: 'Plain summaries, with one paid extra.',
    core: [{ feature: 'extras-core' }],
    choices: [],
    addons: [{ feature: 'paid-side', without: 'No paid extra.', onBecause: 'Each paid extra is billed.' }],
    uses: [],
    skills: [],
  },
];

function fillers(): BundleEntry[] {
  const out: BundleEntry[] = [];
  for (const group of GROUPS) {
    for (let k = 0; k < 7; k++) {
      const id = `fill-${group.id}-${k}`;
      out.push({
        id,
        group: group.id,
        title: `Filler ${group.id} ${k}`,
        summary: 'A plain switch that only fills the list.',
        ...(group.id === 'code' && k === 0 ? { starter: 4 } : {}),
        ...(group.id === 'git' && k === 0 ? { starter: 5 } : {}),
        ...(group.id === 'planning' && k === 0 ? { starter: 6 } : {}),
        ...(group.id === 'safety' && k === 0 ? { starter: 7 } : {}),
        ...(group.id === 'memory' && k === 0 ? { starter: 8 } : {}),
        core: [{ feature: id }],
        choices: [],
        addons: [],
        uses: [],
        skills: [],
      });
    }
  }
  return out;
}

export function fixtureBundles(): BundleEntry[] {
  return [...NAMED, ...fillers()];
}

export function fixtureCatalog(): Catalog {
  return {
    bundles: fixtureBundles(),
    standalone: [],
    conflicts: [{ a: 'pr-flow', b: 'auto-merge', text: 'Both merge the same pull request.' }],
    guides: {
      bundles: {
        chat: { does: `Sends messages to a chat, ${BUNDLE_GUIDE_WORD} style.`, when: 'When you want to know.', after: 'Messages stop when off.', youNeed: 'Nothing else.' },
      },
      features: {
        'route-dc': { does: `Posts to Discord, ${FEATURE_GUIDE_WORD} style.`, when: 'Always.', after: 'Stops when off.', with: [] },
      },
      options: {},
    },
  };
}

/** The features of the fixture. `auto-merge` is on, so the `one` bundle counts as on and a second route is refused. */
export function fixtureModel(): PanelModel {
  const features: FeatureView[] = [
    feature('chat-core', 'messages', { effects: [] }),
    feature('route-tg', 'messages', { missing: ['Add a Telegram bot token.'] }),
    feature('route-dc', 'messages'),
    feature('chat-ledger', 'messages', { effects: [WRITES] }),
    feature('sec-patterns', 'safety', { effects: [] }),
    feature('gen-guard', 'safety', { effects: [] }),
    feature('content-rules', 'safety'),
    feature('paid-core', 'cost', { effects: [COSTS] }),
    feature('paid-extra', 'cost', { effects: [COSTS] }),
    feature('pr-flow', 'teams'),
    feature('auto-merge', 'teams', { state: 'on', source: 'settings' }),
    feature('merge-now', 'teams'),
    feature('merge-later', 'teams'),
    ...['way-1', 'way-2', 'way-3', 'way-4', 'way-5'].map((id) => feature(id, 'browser')),
    feature('hand-core', 'sessions', { canToggle: false, offeredByHand: true, howTo: 'Run `omc sample init` in your shell.' }),
    feature('extras-core', 'cost'),
    feature('paid-side', 'cost', { effects: [COSTS] }),
    feature('memory', 'memory', { title: 'Decision memory' }),
    ...fillers().map((bundle) => feature(bundle.core[0]?.feature ?? bundle.id, bundle.group)),
  ];
  return { groups: GROUPS, features };
}

/** The bundle ids of the fixture that the filler provides, in catalog order. */
export function fillerIds(group: GroupId): string[] {
  return fillers()
    .filter((bundle) => bundle.group === group)
    .map((bundle) => bundle.id);
}
