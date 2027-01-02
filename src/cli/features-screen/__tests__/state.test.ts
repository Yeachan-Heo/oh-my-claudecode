import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EFFECT_KINDS,
  type Catalog,
  type ChangeResult,
  type Effect,
  type FeatureView,
  type Gap,
  type GroupId,
  type Mode,
  type PanelModel,
  type SettingView,
  type SwitchView,
} from '../../../features/feature-panel/types.js';
import type { PlanLeft } from '../../../features/feature-panel/bundle-plan.js';
import { defaultDeps, loadPanelWith } from '../../../features/feature-panel/panel.js';
import { stringWidth, stripAnsi } from '../../../utils/string-width.js';
import { closingLines, plainLines, render, type Size } from '../render.js';
import { aboutOf, bundleRows, homeRows, isSelectableBundle, selectableAt, type HomeRow } from '../rows.js';
import {
  changeText,
  controlsOf,
  exitCodeOf,
  featuresIn,
  initialState,
  leftLine,
  listItems,
  openConditions,
  PROTECTION_HINT,
  searchFeatures,
  update,
  withPending,
  type Command,
  type Control,
  type KeyName,
  type PendingChange,
  type ScreenEvent,
  type ScreenState,
} from '../state.js';

// The screen on sample data: keys go through `update`, and after each one the frame is drawn and measured as the terminal does it.

/** A value that the panel must never show. */
const SECRET = 'rev-7f3a-secret';

function switchView(overrides: Partial<SwitchView> = {}): SwitchView {
  return {
    state: 'off',
    source: 'default',
    whenUnset: { state: 'off' },
    effects: [],
    canToggle: true,
    canReset: true,
    offByUser: false,
    revision: SECRET,
    ...overrides,
  };
}

/** A need that names the switches which can meet it, as the panel reads it from the registry. */
const switchGap = (text: string, ...anyOf: string[]): Gap => ({ kind: 'switch', text, anyOf });

function feature(id: string, title: string, overrides: Partial<FeatureView> = {}): FeatureView {
  const missing = overrides.missing ?? [];
  return {
    ...switchView(),
    id,
    title,
    summary: `What ${title} gives you.`,
    group: 'memory',
    missing,
    gaps: missing.map((text): Gap => ({ kind: 'missing', text })),
    offeredByHand: false,
    requires: [],
    appliesAfter: 'restart',
    settings: [],
    searchNames: [id, `OMC_${id.toUpperCase().replace(/-/g, '_')}`],
    docs: 'docs/FEATURES.md',
    ...overrides,
  };
}

const GROUPS: Array<{ id: GroupId; title: string }> = [
  { id: 'memory', title: 'Memory and knowledge' },
  { id: 'cost', title: 'Cost and context' },
  { id: 'messages', title: 'Messages and notifications' },
];

const settings: SettingView[] = [
  {
    name: 'OMC_RECALL_DEEP',
    kind: 'option',
    isSet: false,
    title: 'Deep recall',
    summary: 'Read older notes too.',
    control: switchView({ effects: [{ kind: 'costs-money', when: 'on', text: 'Deep recall calls a paid model.' }] }),
  },
  { name: 'OMC_RECALL_LIMIT', kind: 'value', isSet: true },
  { name: 'OMC_RECALL_MODEL', kind: 'value', isSet: false },
];

const RECALL = feature('recall', 'Recall notes', {
  state: 'on',
  source: 'settings',
  effects: [{ kind: 'removes-protection', when: 'off', text: 'Old notes are not checked any more.' }],
  settings,
});
const EVERYTHING = feature('everything', 'Every effect at once', {
  effects: EFFECT_KINDS.map((kind) => ({ kind, when: 'on' as const, text: `Sample sentence about ${kind}.` })),
  missing: ['Set SAMPLE_API_KEY.', 'sample-program is not on PATH.'],
});
const GUARD = feature('guard', 'Guard with modes', {
  source: 'default',
  whenUnset: { state: 'depends', note: 'On only inside a git repository.' },
  state: 'depends',
  modes: [
    { value: 'shadow', label: 'log only' },
    { value: 'deny', label: 'refuse the call' },
  ],
  effects: [
    { kind: 'blocks', when: 'on', mode: 'deny', text: 'Refuses matching calls.' },
    { kind: 'writes-files', when: 'on', mode: 'shadow', text: 'Writes a log.' },
  ],
});
// A switch whose on value is a mode: the plain `On` entry is the `queue` mode, and mode 1 adds the heavy commands of Claude.
const QUEUE_MODES: Mode[] = [
  { value: 'queue', label: 'only omc queue run commands wait' },
  { value: '1', label: "also Claude's heavy commands wait" },
];
const QUEUE_EFFECTS: Effect[] = [
  { kind: 'blocks', when: 'on', text: 'Commands run with omc queue run wait for a free check slot.' },
  { kind: 'blocks', when: 'on', mode: '1', text: "Claude's heavy commands wait too." },
];
const CHECK_QUEUE = feature('check-queue', 'Take turns on heavy checks', {
  source: 'settings',
  onValue: 'queue',
  modes: QUEUE_MODES,
  effects: QUEUE_EFFECTS,
});
// The same switch on by default: with no variable set, its `queue` entry is the one that is now.
const QUEUE_BY_DEFAULT = feature('queue-default', 'Queue on by default', {
  source: 'default',
  state: 'on',
  whenUnset: { state: 'on' },
  onValue: 'queue',
  modes: QUEUE_MODES,
  effects: QUEUE_EFFECTS,
});
// Mode 1, and a reset to the default, which is on: the reset shows the effects of the queue mode, not those of mode 1.
const QUEUE_RESET = feature('queue-reset', 'Queue with a reset', {
  source: 'settings',
  state: 'on',
  mode: '1',
  whenUnset: { state: 'on' },
  onValue: 'queue',
  modes: QUEUE_MODES,
  effects: QUEUE_EFFECTS,
});
// A switch that depends on the repository: its on value is the `deny` mode, which the cursor starts on, not the first mode.
const GUARD_DEPENDS = feature('guard-depends', 'Guard inside repositories', {
  source: 'default',
  whenUnset: { state: 'depends', note: 'On only inside a git repository.' },
  state: 'depends',
  onValue: 'deny',
  modes: [
    { value: 'shadow', label: 'log only' },
    { value: 'deny', label: 'refuse the call' },
  ],
  effects: [
    { kind: 'blocks', when: 'on', mode: 'deny', text: 'Refuses calls inside repositories.' },
    { kind: 'writes-files', when: 'on', mode: 'shadow', text: 'Writes a log inside repositories.' },
  ],
});
// A switch with modes that another feature needs: "Also turn on" turns it on with a plain `on`, which writes its on value.
const QUEUE_NEEDED = feature('queue-needed', 'Queue switch that is needed', {
  source: 'settings',
  onValue: 'queue',
  modes: QUEUE_MODES,
  effects: QUEUE_EFFECTS,
});
const NEEDS_QUEUE = feature('needs-queue', 'Needs the queue switch', {
  group: 'messages',
  missing: ['Turn on queue-needed first.'],
  gaps: [switchGap('Turn on queue-needed first.', 'queue-needed')],
});
const CUSTOM = feature('custom', 'Custom value', { state: 'custom', source: 'settings' });
const BY_HAND = feature('by-hand', 'Set by hand', { canToggle: false, howTo: 'Run `omc sample init` in your shell.' });
const EMAIL = feature('email', 'Email channel', {
  group: 'messages',
  summary: 'Read letters from a mailbox.',
  missing: ['Turn on channel first.'],
  gaps: [switchGap('Turn on channel first.', 'channel')],
  effects: [{ kind: 'sends-data', when: 'on', text: 'Mail goes to your provider.' }],
});
const CHANNEL = feature('channel', 'Channel server', { group: 'messages' });
const WATCH = feature('watch', 'Watch pull requests', {
  group: 'messages',
  state: 'on',
  source: 'settings',
  missing: ['Run `omc pr-watch daemon start`; the panel cannot see whether it is running.'],
});
const MANY = Array.from({ length: 42 }, (_, index) =>
  feature(`cost-${index}`, `Cost feature number ${String(index).padStart(2, '0')}`, {
    group: 'cost',
    summary: 'A long description that takes more than one line of a normal terminal, so that it has to be wrapped to fit.',
  }),
);

function sample(overrides: Partial<PanelModel> = {}): PanelModel {
  return { groups: GROUPS, features: [RECALL, EVERYTHING, GUARD, CUSTOM, BY_HAND, EMAIL, CHANNEL, WATCH, ...MANY], ...overrides };
}

/** No bundles: the feature-level screens are tested without the bundle layer. */
export const EMPTY_CATALOG: Catalog = { bundles: [], standalone: [], conflicts: [], guides: { bundles: {}, features: {}, options: {} } };

const NORMAL: Size = { columns: 80, rows: 24 };
const KEY_NAMES: readonly string[] = ['up', 'down', 'left', 'right', 'page-up', 'page-down', 'home', 'end', 'tab', 'back-tab', 'enter', 'escape', 'backspace', 'interrupt'];

class Driver {
  state: ScreenState;
  readonly commands: Command[] = [];

  constructor(
    model: PanelModel = sample(),
    public size: Size = NORMAL,
    catalog: Catalog = EMPTY_CATALOG,
  ) {
    this.state = initialState(model, catalog);
    this.measure();
  }

  private measure(): void {
    this.state = update(this.state, { type: 'measured', layout: render(this.state, this.size, { color: false }).layout }).state;
  }

  send(event: ScreenEvent): this {
    const step = update(this.state, event);
    this.state = step.state;
    if (step.command !== undefined) this.commands.push(step.command);
    this.measure();
    return this;
  }

  /** Presses keys: a key name, or text that is typed one character at a time. */
  press(...inputs: string[]): this {
    for (const input of inputs) {
      if (KEY_NAMES.includes(input)) this.send({ type: 'key', key: input as KeyName });
      else for (const text of input) this.send({ type: 'text', text });
    }
    return this;
  }

  /** Goes to a feature through the search. */
  find(id: string): this {
    this.press('/', id.toUpperCase(), 'enter');
    expect(this.text()).toContain(this.state.model.features.find((item) => item.id === id)?.title);
    return this;
  }

  resize(size: Size): this {
    this.size = size;
    this.measure();
    return this;
  }

  lines(color = false): string[] {
    return render(this.state, this.size, { color }).lines;
  }

  text(): string {
    return this.lines().join('\n');
  }

  /** The text of a view that scrolls, from its first to its last line. */
  wholeText(): string {
    const parts = [this.press('home').text()];
    while (this.state.view.name !== 'groups' && this.state.view.name !== 'list' && 'scroll' in this.state.view && this.state.view.scroll < this.state.layout.maxScroll) {
      parts.push(this.press('page-down').text());
    }
    return parts.join('\n');
  }

  saves(): Array<Extract<Command, { kind: 'save' }>> {
    return this.commands.flatMap((command) => (command.kind === 'save' ? [command] : []));
  }
}

const rowOf = (driver: Driver, title: string): string => driver.lines().find((line) => line.includes(title)) ?? '';
/** One line without the breaks that wrapping puts into a sentence. */
const flat = (text: string): string => text.replace(/\s+/g, ' ');

/** The menu line under the cursor. */
const cursorLine = (driver: Driver): string | undefined => driver.lines().find((line) => line.startsWith(' › '));

describe('features screen: the lists', () => {
  it('starts with the groups, their counters and the number of features to check', () => {
    const driver = new Driver();
    expect(rowOf(driver, 'Memory and knowledge')).toContain('1 of 5  on');
    expect(rowOf(driver, 'Messages and notifications')).toMatch(/1 of 3 +on +›/);
    expect(rowOf(driver, 'On, but check the setup')).toContain('1');
    expect(rowOf(driver, 'Cost and context')).toContain('0 of 42');
  });

  it('gives every state its own sign and word', () => {
    const driver = new Driver().press('down', 'down', 'enter');
    expect(rowOf(driver, 'Recall notes')).toContain('● on');
    expect(rowOf(driver, 'Every effect at once')).toContain('○ off');
    expect(rowOf(driver, 'Guard with modes')).toContain('◐ depends');
    expect(rowOf(driver, 'Custom value')).toContain('◆ set, custom');
  });

  it('shows a feature that is on but lacks a condition unlike one that works', () => {
    const driver = new Driver().press('down', 'down', 'down', 'down', 'enter', 'end');
    expect(rowOf(driver, 'Watch pull requests')).toContain('! check setup');
    expect(rowOf(driver, 'Watch pull requests')).not.toContain('●');
    expect(driver.text()).toContain('omc pr-watch daemon start');
  });

  it('keeps the cursor visible in a group of 42 features and moves to the next group with Tab', () => {
    const driver = new Driver().press('down', 'down', 'down', 'enter');
    for (let index = 0; index < 42; index += 1) {
      expect(driver.lines().some((line) => line.startsWith(' › ') && line.includes(`number ${String(index).padStart(2, '0')}`))).toBe(true);
      driver.press('down');
    }
    expect(driver.text()).toContain('42 of 42');
    expect(driver.press('tab').text()).toContain('OMC features › Messages and notifications');
    expect(driver.press('back-tab').text()).toContain('OMC features › Cost and context');
  });

  it('goes back one view with Esc and stays on the first one', () => {
    const driver = new Driver().press('down', 'down', 'enter', 'enter');
    expect(driver.state.view.name).toBe('details');
    expect(driver.press('escape').state.view.name).toBe('list');
    expect(driver.press('escape', 'escape').state.view.name).toBe('groups');
    expect(driver.commands).toEqual([]);
  });
});

describe('features screen: search', () => {
  const ids = (query: string): string[] => searchFeatures(sample().features, query).map((item) => item.id);

  it('finds a feature by its title, its summary and its search names', () => {
    expect(ids('pull requests')).toEqual(['watch']);
    expect(ids('mailbox')).toEqual(['email']);
    expect(ids('omc_by_hand')).toEqual(['by-hand']);
  });

  it('needs every word to match and puts a match in the title first', () => {
    expect(ids('email nothing-like-this')).toEqual([]);
    expect(ids('')).toEqual([]);
    const byTitle = feature('zz', 'Mailbox viewer');
    expect(searchFeatures([EMAIL, byTitle], 'mailbox')).toEqual([byTitle, EMAIL]);
  });

  it('takes letters as text while typing, and as keys again after Enter', () => {
    const driver = new Driver().press('/', 'watch q s');
    expect(driver.state.view).toMatchObject({ name: 'list', scope: { kind: 'search', query: 'watch q s' } });
    driver.press('backspace', 'backspace', 'backspace', 'backspace');
    expect(rowOf(driver, 'Watch pull requests')).not.toBe('');
    expect(driver.commands).toEqual([]);
    driver.press('enter', 'q');
    expect(driver.commands).toEqual([{ kind: 'quit' }]);
  });

  it('adds pasted text to the search and ignores it everywhere else', () => {
    const driver = new Driver().press('/').send({ type: 'paste', text: 'mail\nbox' });
    expect(driver.state.view).toMatchObject({ scope: { query: 'mail box' } });
    driver.press('escape', 'down', 'down', 'enter').send({ type: 'paste', text: ' sy' });
    expect(driver.state.pending.size).toBe(0);
    expect(driver.state.view.name).toBe('list');
  });
});

describe('features screen: details', () => {
  it('shows the source, the effects, what is missing, the settings and the docs', () => {
    const recall = new Driver().find('recall').press('enter').wholeText();
    expect(recall).toMatch(/Set in +settings\.json/);
    expect(recall).toContain('removes protection');
    expect(recall).toContain('Deep recall');
    expect(recall).toContain('docs/FEATURES.md');
    const everything = new Driver().find('everything').press('enter').wholeText();
    expect(everything).toContain('Set SAMPLE_API_KEY.');
    for (const kind of EFFECT_KINDS) expect(flat(everything)).toContain(`Sample sentence about ${kind}.`);
  });

  it('shows a value only as set or not set, and never a revision', () => {
    const driver = new Driver().find('recall').press('enter');
    const text = driver.wholeText();
    expect(text).toMatch(/◆ set +OMC_RECALL_LIMIT/);
    expect(text).toMatch(/○ not set +OMC_RECALL_MODEL/);
    expect(text).not.toContain(SECRET);
    expect(plainLines(sample()).join('\n')).not.toContain(SECRET);
  });

  it('shows how to set a feature that the panel cannot switch, and does not change it', () => {
    const driver = new Driver().find('by-hand').press(' ');
    expect(driver.state.pending.size).toBe(0);
    expect(driver.text()).toContain('Set this one by hand');
    expect(driver.press('enter').wholeText()).toContain('omc sample init');
  });

  it('offers the modes, and saves the one that was chosen', () => {
    const driver = new Driver().find('guard').press(' ');
    expect(driver.text()).toContain('On, shadow: log only');
    expect(driver.text()).toContain('On, deny: refuse the call');
    expect(driver.text()).toContain('On, standard mode');
    driver.press('home', 'down', 'down', 'enter', 's');
    const confirm = driver.wholeText();
    expect(confirm).toContain('depends → on, deny');
    expect(confirm).toContain('Refuses matching calls.');
    expect(confirm).not.toContain('Writes a log.');
    driver.press('y');
    expect(driver.saves()[0].changes).toEqual([{ target: { feature: 'guard' }, to: 'on', mode: 'deny', expected: SECRET }]);
  });

  it('shows the on value of a switch as one entry, saves that value, and shows only its effects', () => {
    const driver = new Driver(sample({ features: [...sample().features, CHECK_QUEUE] })).find('check-queue').press(' ');
    const menu = flat(driver.text());
    expect(menu).not.toContain('On, standard mode');
    expect(menu).toContain('On, queue: only omc queue run commands wait');
    expect(menu).toContain("On, 1: also Claude's heavy commands wait");
    // The cursor starts on Off, the state the switch has now. `home` only scrolls, so the cursor goes up to `On, queue`.
    driver.press('up', 'up', 'enter', 's');
    const confirm = flat(driver.wholeText());
    expect(confirm).toContain('Commands run with omc queue run wait for a free check slot.');
    expect(confirm).not.toContain('wait too.');
    driver.press('y');
    expect(driver.saves()[0].changes).toEqual([{ target: { feature: 'check-queue' }, to: 'on', mode: 'queue', expected: SECRET }]);
  });

  it('saves mode 1 as 1, and shows the effects of mode 1', () => {
    const driver = new Driver(sample({ features: [...sample().features, CHECK_QUEUE] })).find('check-queue').press(' ');
    // The cursor starts on Off; one `up` goes to `On, 1`.
    driver.press('up', 'enter', 's');
    expect(flat(driver.wholeText())).toContain("Claude's heavy commands wait too.");
    driver.press('y');
    expect(driver.saves()[0].changes).toEqual([{ target: { feature: 'check-queue' }, to: 'on', mode: '1', expected: SECRET }]);
  });

  it('puts the cursor and the mark on the mode that a switch on by default gives, and choosing it saves that mode', () => {
    const driver = new Driver(withFeatures(QUEUE_BY_DEFAULT)).find('queue-default').press('enter', 'enter');
    expect(cursorLine(driver)).toContain('On, queue: only omc queue run commands wait (now, not set)');
    driver.press('enter', 's');
    expect(flat(driver.wholeText())).toContain('→ on, queue');
    expect(driver.press('y').saves()[0].changes).toEqual([{ target: { feature: 'queue-default' }, to: 'on', mode: 'queue', expected: SECRET }]);
  });

  it('puts the cursor on the on value of a switch that depends on something, not on its first mode', () => {
    const driver = new Driver(withFeatures(GUARD_DEPENDS)).find('guard-depends').press(' ');
    expect(cursorLine(driver)).toContain('On, deny: refuse the call');
    const confirm = flat(driver.press('enter', 's').wholeText());
    expect(confirm).toContain('depends → on, deny');
    expect(confirm).toContain('Refuses calls inside repositories.');
    expect(confirm).not.toContain('Writes a log inside repositories.');
    expect(driver.press('y').saves()[0].changes).toEqual([{ target: { feature: 'guard-depends' }, to: 'on', mode: 'deny', expected: SECRET }]);
  });

  it('shows the mode that a waiting plain on gives, in the label, the menu and the screen state', () => {
    const driver = new Driver(withFeatures(QUEUE_NEEDED, NEEDS_QUEUE)).find('needs-queue').press(' ', 'enter');
    const waiting = driver.state.pending.get('feature:queue-needed');
    expect(waiting).toMatchObject({ to: 'on' });
    expect(waiting?.mode).toBeUndefined();
    expect(withPending(driver.state.model, driver.state.pending).features.find((feature) => feature.id === 'queue-needed')).toMatchObject({
      state: 'on',
      mode: 'queue',
    });
    expect(cursorLine(driver.find('queue-needed').press('enter', 'enter'))).toContain('On, queue');
    expect(flat(driver.press('escape', 'escape', 's').wholeText())).toContain('→ on, queue');
  });

  it('shows only the effects of the mode that a reset gives, when the default is on', () => {
    // The cursor starts on `On, 1`; two `down` go to the reset. `home` would only scroll, and a third `down` would reach `Leave it as it is`.
    const driver = new Driver(withFeatures(QUEUE_RESET)).find('queue-reset').press('enter', 'enter', 'down', 'down', 'enter', 's');
    const text = flat(driver.wholeText());
    expect(text).toContain('default (on)');
    expect(text).toContain('Commands run with omc queue run wait for a free check slot.');
    expect(text).not.toContain("Claude's heavy commands wait too.");
    expect(driver.press('y').saves()[0].changes).toEqual([{ target: { feature: 'queue-reset' }, to: 'reset', expected: SECRET }]);
  });

  it('switches a setting of a feature', () => {
    const driver = new Driver().find('recall').press('enter');
    for (let step = 0; step < 40 && !driver.lines().some((line) => line.startsWith(' › ') && line.includes('Deep recall')); step += 1) driver.press('down');
    driver.press(' ', 's');
    expect(driver.wholeText()).toContain('Deep recall calls a paid model.');
    expect(driver.press('y').saves()[0].changes).toEqual([{ target: { option: 'OMC_RECALL_DEEP' }, to: 'on', expected: SECRET }]);
  });

  it('shows the findings of a diagnosis with their next step, and drops a late answer', () => {
    const driver = new Driver().find('watch').press('d');
    expect(driver.commands).toEqual([{ kind: 'diagnose', id: 'watch', ticket: 1 }]);
    expect(driver.text()).toContain('Checking');
    driver.send({ type: 'diagnosed', ticket: 1, findings: [{ status: 'problem', message: 'The daemon is stopped.', nextStep: 'Start it.' }] });
    expect(driver.text()).toContain('! problem');
    expect(driver.text()).toContain('Next: Start it.');
    driver.press('escape', 'd').send({ type: 'diagnosed', ticket: 1, findings: [] });
    expect(driver.text()).toContain('Checking');
    expect(driver.send({ type: 'diagnosed', ticket: 2, findings: undefined }).text()).toContain('ended with an error');
  });
});

// Shows a known state from the shell while settings.json holds a value the panel does not know.
const STORED = feature('stored', 'Stored unknown value', { state: 'off', source: 'shell', storedCustom: true });
const SHELL_KNOWN = feature('shellknown', 'Shell known value', { state: 'off', source: 'shell' });
// A list that settings.json holds as not text: the shell shows a known state, and only a hand edit can replace the stored value.
const LIST_STORED = feature('list-stored', 'Stored list value', {
  state: 'off',
  source: 'shell',
  storedCustom: true,
  howTo: 'Fix it by hand in settings.json.',
});
// A list whose value the panel does not know and cannot switch: the screen names the file that holds it.
const CUSTOM_LIST = feature('custom-list', 'Custom list value', {
  state: 'custom',
  source: 'settings',
  canToggle: false,
  howTo: 'Fix it by hand in settings.json.',
});
const NEEDS_LIST = feature('needs-list', 'Needs the stored list', {
  group: 'messages',
  missing: ['Turn on list-stored first.'],
  gaps: [switchGap('Turn on list-stored first.', 'list-stored')],
});
const NEEDS_STORED = feature('needs-stored', 'Needs the stored value', {
  group: 'messages',
  missing: ['Turn on stored first.'],
  gaps: [switchGap('Turn on stored first.', 'stored')],
});
const NEEDS_SHELL = feature('needs-shell', 'Needs the shell value', {
  group: 'messages',
  missing: ['Turn on shellknown first.'],
  gaps: [switchGap('Turn on shellknown first.', 'shellknown')],
});
const NEEDS_THREE = feature('needs-three', 'Needs three features', {
  group: 'messages',
  missing: ['Turn on stored first.', 'Turn on shellknown first.', 'Turn on channel first.'],
  gaps: [
    switchGap('Turn on stored first.', 'stored'),
    switchGap('Turn on shellknown first.', 'shellknown'),
    switchGap('Turn on channel first.', 'channel'),
  ],
});
const NEEDS_EARLIER = feature('needs-earlier', 'Needs the earlier value', {
  group: 'messages',
  missing: ['Turn on stored first.'],
  gaps: [switchGap('Turn on stored first.', 'stored')],
});
// Shows a known state from the shell while settings.json holds a value the panel does not know, and that value needs the channel.
const STORED_NEEDY = feature('stored-needy', 'Stored needy value', {
  state: 'off',
  source: 'shell',
  storedCustom: true,
  missing: ['Turn on channel first.'],
  gaps: [switchGap('Turn on channel first.', 'channel')],
});
const NEEDS_NEEDY = feature('needs-needy', 'Needs the needy value', {
  group: 'messages',
  missing: ['Turn on stored-needy first.'],
  gaps: [switchGap('Turn on stored-needy first.', 'stored-needy')],
});
// A switch that the shell shows as on, and that nothing in settings.json sets.
const SHELL_ON = feature('shellon', 'Shell on value', { state: 'on', source: 'shell' });
const withFeatures = (...extra: FeatureView[]): PanelModel => sample({ features: [...sample().features, ...extra] });

describe('features screen: the default that a reset leads to', () => {
  it('names on when another place keeps the switch on after a reset, and off when nothing keeps it', () => {
    const kept = feature('kept', 'Kept switch', { whenUnset: { state: 'off' }, secondSource: { offWorks: true } });
    const plain = feature('plain', 'Plain switch', { whenUnset: { state: 'off' } });
    expect(changeText({ control: controlsOf(kept)[0] as Control, to: 'reset' })).toBe('default (on)');
    expect(changeText({ control: controlsOf(plain)[0] as Control, to: 'reset' })).toBe('default (off)');
  });

  it('offers the reset with the default it leads to, on when another place keeps the switch on', () => {
    const kept = feature('kept', 'Kept switch', { state: 'off', source: 'settings', whenUnset: { state: 'off' }, secondSource: { offWorks: true } });
    const driver = new Driver(sample({ features: [kept] })).find('kept').press('enter', 'enter');
    expect(driver.text()).toContain('Back to the default: on');
    expect(driver.text()).not.toContain('Back to the default: off');
  });
});

describe('features screen: collecting changes', () => {
  it('marks a change as waiting, and Space takes it back', () => {
    const driver = new Driver().find('recall').press(' ');
    expect(rowOf(driver, 'Recall notes')).toContain('* turn off');
    expect(driver.text()).toContain('1 change waiting');
    expect(driver.press(' ').state.pending.size).toBe(0);
    expect(rowOf(driver, 'Recall notes')).toContain('● on');
  });

  it('replaces a value it does not know only after a question of its own', () => {
    const driver = new Driver().find('custom').press(' ');
    expect(driver.text()).toContain('Replace the value of Custom value?');
    driver.press('enter');
    expect(driver.state.pending.size).toBe(0);
    driver.press(' ', 'down', 'enter', 's');
    expect(driver.text()).toContain('Replaces a value the panel does not know.');
    expect(driver.press('y').saves()[0].changes).toEqual([{ target: { feature: 'custom' }, to: 'on', expected: SECRET, force: true }]);
  });

  it('asks before replacing a value settings.json holds that the shell hides', () => {
    const driver = new Driver(withFeatures(STORED)).find('stored').press(' ');
    expect(driver.text()).toContain('Replace the value of Stored unknown value?');
    expect(flat(driver.text())).toContain('settings.json holds a value the panel does not know. The panel does not show that value and cannot bring it back.');
    expect(driver.text()).not.toContain('It is set to a value the panel does not know.');
  });

  it('saves the replacement with force once the user agrees', () => {
    const driver = new Driver(withFeatures(STORED)).find('stored').press(' ', 'down', 'enter', 's');
    expect(driver.press('y').saves()[0].changes).toEqual([{ target: { feature: 'stored' }, to: 'on', expected: SECRET, force: true }]);
  });

  it('leaves no change waiting when the user refuses to replace the hidden value', () => {
    const driver = new Driver(withFeatures(STORED)).find('stored').press(' ', 'enter');
    expect(driver.state.pending.size).toBe(0);
  });

  it('keeps the agreed replacement waiting when it picks the state the shell shows', () => {
    const driver = new Driver(withFeatures(STORED)).find('stored').press('enter', 'enter', 'enter', 'down', 'enter');
    expect(driver.state.pending.get('feature:stored')).toMatchObject({ to: 'off', force: true });
  });

  it('says how to fix a list that settings.json holds as not text, and asks nothing', () => {
    const driver = new Driver(withFeatures(LIST_STORED)).find('list-stored').press(' ');
    expect(driver.text()).toContain('Fix it by hand in settings.json.');
    expect(driver.text()).not.toContain('Replace the value of');
    expect(driver.state.pending.size).toBe(0);
  });

  it('names the file to fix for a custom value that cannot be switched here, and asks nothing', () => {
    const driver = new Driver(withFeatures(CUSTOM_LIST)).find('custom-list').press(' ');
    expect(driver.text()).toContain('Fix it by hand in settings.json.');
    expect(driver.text()).not.toContain('Set this one by hand');
    expect(driver.state.pending.size).toBe(0);
  });

  it('does not offer to turn on a list that is fixed by hand', () => {
    const driver = new Driver(withFeatures(LIST_STORED, NEEDS_LIST)).find('needs-list').press(' ');
    expect(driver.text()).not.toContain('Also turn on');
    expect([...driver.state.pending.keys()]).toEqual(['feature:needs-list']);
  });

  it('asks nothing when the value settings.json holds is known to the panel', () => {
    const driver = new Driver(withFeatures(SHELL_KNOWN)).find('shellknown').press(' ');
    expect(driver.text()).not.toContain('Replace the value of');
    expect(driver.state.pending.get('feature:shellknown')).toMatchObject({ to: 'on', force: false });
  });

  it('takes the state the switch already has as no change, so nothing waits for it', () => {
    const driver = new Driver().find('recall').press('enter', 'enter', 'enter');
    expect(driver.state.view.name).toBe('details');
    expect(driver.state.pending.size).toBe(0);
  });

  it('proposes a feature that is needed, and turns it on only when the user agrees', () => {
    const alone = new Driver().find('email').press(' ');
    expect(alone.text()).toContain('Also turn on Channel server');
    expect([...alone.press('escape').state.pending.keys()]).toEqual(['feature:email']);
    expect(flat(alone.press('s').text())).toContain('Still missing: Turn on channel first.');

    const both = new Driver().find('email').press(' ', 'enter', 's');
    expect(flat(both.text())).toContain('Needs Channel server: turned on in this save.');
    expect(both.press('y').saves()[0].changes.map((change) => change.target)).toEqual([{ feature: 'channel' }, { feature: 'email' }]);
  });

  it('asks before "Also turn on" replaces a value settings.json holds that the panel does not know', () => {
    const driver = new Driver(withFeatures(STORED, NEEDS_STORED)).find('needs-stored').press(' ', 'enter');
    expect(driver.text()).toContain('Replace the value of Stored unknown value?');
    expect([...driver.press('enter').state.pending.keys()]).toEqual(['feature:needs-stored']);
  });

  it('goes on with the queue after "Also turn on" replaces the value the panel does not know', () => {
    const driver = new Driver(withFeatures(STORED, NEEDS_STORED)).find('needs-stored').press(' ', 'enter', 'down', 'enter');
    expect(driver.state.pending.get('feature:stored')).toMatchObject({ to: 'on', force: true });
    expect([...driver.state.pending.keys()]).toEqual(['feature:needs-stored', 'feature:stored']);
  });

  it('goes on with the other needs when the user keeps the value the panel does not know', () => {
    const driver = new Driver(withFeatures(STORED, SHELL_KNOWN, NEEDS_THREE)).find('needs-three').press(' ', 'enter');
    expect(driver.text()).toContain('Replace the value of Stored unknown value?');
    expect(driver.press('enter').text()).toContain('Also turn on Shell known value');
    expect(driver.press('enter').text()).toContain('Also turn on Channel server');
    driver.press('enter');
    expect(driver.state.view.name).toBe('list');
    expect([...driver.state.pending.keys()]).toEqual(['feature:needs-three', 'feature:shellknown', 'feature:channel']);
  });

  it('does not propose the needs of a switch whose stored value the user keeps', () => {
    const driver = new Driver(withFeatures(STORED_NEEDY, NEEDS_NEEDY)).find('needs-needy').press(' ', 'enter');
    expect(driver.text()).toContain('Replace the value of Stored needy value?');
    driver.press('enter');
    expect(driver.state.view.name).toBe('list');
    expect(driver.text()).not.toContain('Also turn on Channel server');
    expect([...driver.state.pending.keys()]).toEqual(['feature:needs-needy']);
  });

  it('saves the state that a switch gets from the shell when the user picks it', () => {
    const driver = new Driver(withFeatures(SHELL_ON)).find('shellon').press('enter', 'enter', 'enter');
    expect(driver.state.pending.get('feature:shellon')).toMatchObject({ to: 'on', force: false });
  });

  it('takes a replacement the user agreed to earlier into "Also turn on" without asking again', () => {
    const driver = new Driver(withFeatures(STORED, NEEDS_EARLIER)).find('stored').press('enter', 'enter', 'enter', 'down', 'enter');
    expect(driver.state.pending.get('feature:stored')).toMatchObject({ to: 'off', force: true });
    driver.press('escape').find('needs-earlier').press(' ', 'enter');
    expect(driver.text()).not.toContain('Replace the value of');
    expect(driver.state.pending.get('feature:stored')).toMatchObject({ to: 'on', force: true });
    expect([...driver.state.pending.keys()]).toEqual(['feature:stored', 'feature:needs-earlier']);
  });

  it('turns on the needed feature without a question when it holds no value to replace', () => {
    const driver = new Driver(withFeatures(SHELL_KNOWN, NEEDS_SHELL)).find('needs-shell').press(' ', 'enter');
    expect(driver.text()).not.toContain('Replace the value of');
    expect(driver.state.pending.get('feature:shellknown')).toMatchObject({ to: 'on', force: false });
  });

  it('only reads when the settings have a problem, and says so in every view', () => {
    const driver = new Driver(sample({ problem: 'settings.json is not valid JSON: /home/u/.claude/settings.json' }));
    expect(driver.text()).toContain('Read only. settings.json is not valid JSON');
    driver.press('down', 'down', 'enter', ' ');
    expect(driver.text()).toContain('Read only: nothing can be changed. Fix it, then run omc features again.');
    driver.press('enter', ' ', 'enter', 's');
    expect(driver.state.pending.size).toBe(0);
    expect(driver.state.view.name).toBe('details');
  });
});

describe('features screen: the confirmation', () => {
  it('shows every effect and everything that is missing', () => {
    const text = flat(new Driver().find('everything').press(' ', 's').wholeText());
    for (const kind of EFFECT_KINDS) expect(text).toContain(`Sample sentence about ${kind}.`);
    expect(text).toContain('Still missing: Set SAMPLE_API_KEY.');
    expect(text).toContain('Still missing: sample-program is not on PATH.');
    expect(text).toContain('off → on');
  });

  it('shows the effects of turning a protection off', () => {
    const text = new Driver().find('recall').press(' ', 's').text();
    expect(text).toContain('removes protection');
    expect(text).toContain('Old notes are not checked any more.');
  });

  it('saves nothing before y, whatever else is pressed', () => {
    const driver = new Driver().find('recall').press(' ', 's', 'enter', 's', ' ', 'tab', 'down');
    expect(driver.state.view.name).toBe('confirm');
    expect(driver.saves()).toEqual([]);
    driver.press('n');
    expect(driver.state.view.name).toBe('list');
    expect(driver.state.pending.size).toBe(1);
    expect(driver.press('s', 'y').saves()).toHaveLength(1);
  });

  it('takes y only after the last line has been shown', () => {
    const driver = new Driver(sample(), { columns: 60, rows: 14 }).find('everything').press(' ', 's');
    expect(driver.state.layout.maxScroll).toBeGreaterThan(0);
    driver.press('y');
    expect(driver.saves()).toEqual([]);
    expect(driver.text()).toContain('Read to the end');
    expect(driver.press('end', 'y').saves()).toHaveLength(1);
  });

  it('asks before it quits with changes that are not saved', () => {
    const driver = new Driver().find('recall').press(' ', 'q');
    expect(driver.text()).toContain('1 change not saved');
    expect(driver.press('escape').commands).toEqual([]);
    expect(driver.press('interrupt').commands).toEqual([]);
    expect(driver.press('interrupt').commands).toEqual([{ kind: 'quit' }]);
    expect(closingLines(driver.state, { columns: 80, color: false }).join('\n')).toContain('1 change not saved');
  });
});

describe('features screen: returning to a confirmation', () => {
  it('reads the confirmation again when a change was made on a view opened from it, so y does not save unseen changes', () => {
    const driver = new Driver(sample(), { columns: 60, rows: 14 }).find('recall').press(' ', 's', 'end');
    expect(driver.state.view).toMatchObject({ name: 'confirm', read: true });
    driver.press('?').find('everything').press(' ');
    expect(driver.state.pending.size).toBe(2);
    driver.press('escape', 'escape');
    expect(driver.state.view).toMatchObject({ name: 'confirm', read: false });
    expect(driver.state.layout.maxScroll).toBeGreaterThan(0);
    driver.press('y');
    expect(driver.saves()).toEqual([]);
    const saves = driver.press('end', 'y').saves();
    expect(saves).toHaveLength(1);
    expect(saves[0].changes.map((change) => change.target)).toEqual([{ feature: 'recall' }, { feature: 'everything' }]);
  });

  it('does not save with y on the row before the last one, and saves with the next y', () => {
    const driver = new Driver(sample(), { columns: 60, rows: 14 }).find('everything').press(' ', 's');
    const { maxScroll } = driver.state.layout;
    expect(maxScroll).toBeGreaterThan(1);
    driver.press(...Array.from({ length: maxScroll - 1 }, () => 'down'));
    expect(driver.text()).toContain('1 more line below');
    driver.press('y');
    expect(driver.saves()).toEqual([]);
    expect(driver.press('y').saves()).toHaveLength(1);
  });

  it('shows what going back to the default does, and saves it as a reset', () => {
    const driver = new Driver().find('recall').press('enter', 'enter', 'down', 'down', 'enter', 's');
    expect(driver.state.pending.get('feature:recall')?.to).toBe('reset');
    const text = flat(driver.wholeText());
    expect(text).toContain('default (off)');
    expect(text).toContain('Old notes are not checked any more.');
    expect(driver.press('y').saves()[0].changes).toEqual([{ target: { feature: 'recall' }, to: 'reset', expected: SECRET }]);
  });

  it('shows the effects of both states when a default depends on something', () => {
    const dependent = feature('dep', 'Depends feature', {
      state: 'on',
      source: 'settings',
      whenUnset: { state: 'depends', note: 'On only in repositories.' },
      effects: [
        { kind: 'costs-money', when: 'on', text: 'Costs money when on.' },
        { kind: 'removes-protection', when: 'off', text: 'Removes protection when off.' },
      ],
    });
    const driver = new Driver(sample({ features: [dependent] })).find('dep').press('enter', 'enter', 'down', 'down', 'enter', 's');
    const text = flat(driver.wholeText());
    expect(text).toContain('default (depends)');
    expect(text).toContain('Costs money when on.');
    expect(text).toContain('Removes protection when off.');
    expect(text).toContain('Default: On only in repositories.');
    expect(driver.press('y').saves()[0].changes).toEqual([{ target: { feature: 'dep' }, to: 'reset', expected: SECRET }]);
  });

  it('drops a diagnosis from before the save, so Esc after the save does not show it again', () => {
    const driver = new Driver()
      .find('recall')
      .press(' ', 'd', 's', 'end', 'y')
      .send({ type: 'saved', results: [{ target: { feature: 'recall' }, status: 'changed', message: '' }], model: sample() });
    expect(driver.state.view.name).toBe('results');
    expect(driver.press('escape').state.view.name).toBe('list');
  });

  it('drops a menu from before the save, so Esc after the save does not open it', () => {
    const driver = new Driver().find('recall').press(' ', 's', 'end');
    const menu: ScreenState['view'] = { name: 'menu', title: 'Old menu', text: [], options: [], leaving: false, scroll: 0, cursor: 0 };
    driver.state = { ...driver.state, back: [...driver.state.back, menu] };
    driver
      .press('y')
      .send({ type: 'saved', results: [{ target: { feature: 'recall' }, status: 'changed', message: '' }], model: sample() });
    expect(driver.press('escape').state.view.name).toBe('list');
  });

  it('does not bring the confirmation back with Esc once the changes are saved', () => {
    const driver = new Driver()
      .find('recall')
      .press(' ', 's', 'end', '?', 's', 'end', 'y')
      .send({ type: 'saved', results: [{ target: { feature: 'recall' }, status: 'changed', message: '' }], model: sample() });
    expect(driver.state.view.name).toBe('results');
    expect(driver.press('escape').state.view.name).toBe('help');
    expect(driver.press('escape').state.view.name).toBe('list');
  });
});

describe('features screen: what a change breaks', () => {
  const reply = feature('reply', 'Reply enabled', { state: 'on', source: 'settings' });
  const conditionsOf = (driver: Driver, id: string): string[] => {
    const change = driver.state.pending.get(`feature:${id}`);
    if (change === undefined) throw new Error(`no change for ${id}`);
    return openConditions(driver.state, change).map((condition) => condition.text);
  };

  it('says when turning a feature off stops another one that is on and has no other way to work', () => {
    const channels = feature('channels', 'Channel list', { state: 'on', source: 'settings', requires: [['reply']] });
    const driver = new Driver(sample({ features: [reply, channels] })).find('reply').press(' ');
    expect(conditionsOf(driver, 'reply')).toEqual(['Channel list stops working']);
  });

  it('marks a feature that stops working as a warning, not as a condition that is missing', () => {
    const channels = feature('channels', 'Channel list', { state: 'on', source: 'settings', requires: [['reply']] });
    const driver = new Driver(sample({ features: [reply, channels] })).find('reply').press(' ');
    const change = driver.state.pending.get('feature:reply');
    if (change === undefined) throw new Error('no change for reply');
    expect(openConditions(driver.state, change)).toEqual([{ text: 'Channel list stops working', warning: true }]);
  });

  it('shows the warning in the confirmation when turning the feature off, without Still missing', () => {
    const channels = feature('channels', 'Channel list', { state: 'on', source: 'settings', requires: [['reply']] });
    const text = flat(new Driver(sample({ features: [reply, channels] })).find('reply').press(' ', 's').wholeText());
    expect(text).toContain('Channel list stops working');
    expect(text).not.toContain('Still missing');
  });

  it('shows the warning in the confirmation when going back to a default that is off, without Still missing', () => {
    const channels = feature('channels', 'Channel list', { state: 'on', source: 'settings', requires: [['reply']] });
    const driver = new Driver(sample({ features: [reply, channels] })).find('reply').press('enter', 'enter', 'down', 'down', 'enter', 's');
    expect(driver.state.pending.get('feature:reply')?.to).toBe('reset');
    const text = flat(driver.wholeText());
    expect(text).toContain('Channel list stops working');
    expect(text).not.toContain('Still missing');
  });

  it('says nothing when another feature of the same need stays on', () => {
    const other = feature('other', 'Other source', { state: 'on', source: 'settings' });
    const channels = feature('channels', 'Channel list', { state: 'on', source: 'settings', requires: [['reply', 'other']] });
    const driver = new Driver(sample({ features: [reply, other, channels] })).find('reply').press(' ');
    expect(conditionsOf(driver, 'reply')).toEqual([]);
  });

  it('says nothing about a feature that is off already', () => {
    const channels = feature('channels', 'Channel list', { requires: [['reply']] });
    const driver = new Driver(sample({ features: [reply, channels] })).find('reply').press(' ');
    expect(conditionsOf(driver, 'reply')).toEqual([]);
  });

  it('offers no reset for a switch that cannot be reset, and offers it for one that can', () => {
    const command = feature('policy-switch', 'Policy switch', { state: 'on', source: 'other-file', canReset: false });
    const driver = new Driver(sample({ features: [command] })).find('policy-switch').press('enter', 'enter');
    expect(driver.text()).toContain('Off');
    expect(driver.text()).not.toContain('Back to the default');
    expect(new Driver().find('recall').press('enter', 'enter').text()).toContain('Back to the default: off');
  });
});

describe('features screen: results', () => {
  const result = (id: string, status: ChangeResult['status'], message = ''): ChangeResult => ({ target: { feature: id }, status, message });

  function savedDriver(results: ChangeResult[], model: PanelModel | undefined = sample()): Driver {
    const driver = new Driver();
    for (const id of ['recall', 'everything', 'channel']) driver.find(id).press(' ');
    return driver.press('s', 'end', 'y').send({ type: 'saved', results, model });
  }

  it('shows refused and skipped changes before the saved ones, with the reason', () => {
    const driver = savedDriver([
      result('recall', 'changed'),
      result('everything', 'refused', 'everything was changed after it was read.'),
      result('channel', 'skipped', 'The command did not run.'),
    ]);
    const text = driver.text();
    expect(text).toContain('Results: 1 saved, 1 refused, 1 skipped');
    expect(text).toContain('everything was changed after it was read.');
    expect(text).toContain('The command did not run.');
    expect(text.indexOf('! refused')).toBeLessThan(text.indexOf('✓ saved'));
    expect(exitCodeOf(driver.state)).toBe(1);
    expect(driver.press('enter').state.view.name).toBe('list');
  });

  it('says when a saved change does not hold or does not work yet', () => {
    const everythingOn = { ...EVERYTHING, state: 'on' as const, source: 'settings' as const };
    const driver = savedDriver(
      ['recall', 'everything', 'channel'].map((id) => result(id, 'changed')),
      sample({ features: [{ ...RECALL, source: 'shell' }, everythingOn, { ...CHANNEL, state: 'on', source: 'settings' }] }),
    );
    expect(driver.text()).toContain('The state is still "on", from the shell.');
    expect(driver.text()).toContain('Set SAMPLE_API_KEY.');
    expect(exitCodeOf(driver.state)).toBe(0);
  });

  it('counts a change without a result as skipped, and only reads when the state cannot be read again', () => {
    const driver = new Driver().find('recall').press(' ', 's', 'y').send({ type: 'saved', results: [], model: undefined });
    expect(flat(driver.text())).toContain('The save ended with an error before this change was finished.');
    expect(flat(driver.text())).toContain('The setting may already have been written to settings.json.');
    expect(flat(driver.text())).toContain('Check it with: omc features show recall');
    expect(driver.text()).toContain('Read only.');
    expect(exitCodeOf(driver.state)).toBe(1);
  });

  it('asks a running save to stop on Ctrl+C, then quits', () => {
    const driver = new Driver().find('recall').press(' ', 's', 'y', 'q', 'escape', 'interrupt');
    expect(driver.commands.map((command) => command.kind)).toEqual(['save', 'stop-save']);
    expect(driver.text()).toContain('Stopping after the current step.');
    driver.send({ type: 'saved', results: [result('recall', 'changed')], model: sample() });
    expect(driver.commands.at(-1)).toEqual({ kind: 'quit' });
    expect(closingLines(driver.state, { columns: 80, color: false }).join('\n')).toContain('Recall notes → off');
  });
});

describe('features screen: sizes and colour', () => {
  /** Every view, each on its own driver. */
  const views: Array<[name: string, open: (driver: Driver) => Driver]> = [
    ['groups', (driver) => driver],
    ['group', (driver) => driver.press('down', 'down', 'down', 'enter', 'page-down')],
    ['search', (driver) => driver.press('/', 'cost')],
    ['details', (driver) => driver.find('recall').press('enter')],
    ['effects', (driver) => driver.find('everything').press('enter', 'page-down')],
    ['choices', (driver) => driver.find('guard').press(' ')],
    ['confirmation', (driver) => driver.find('everything').press(' ', 's')],
    ['saving', (driver) => driver.find('recall').press(' ', 's', 'y')],
    ['results', (driver) => driver.find('recall').press(' ', 's', 'y').send({ type: 'saved', results: [], model: undefined })],
    ['diagnosis', (driver) => driver.find('watch').press('d').send({ type: 'diagnosed', ticket: 1, findings: [{ status: 'unknown', message: 'x'.repeat(200) }] })],
    ['help', (driver) => driver.press('?')],
  ];
  const sizes: Size[] = [NORMAL, { columns: 120, rows: 40 }, { columns: 50, rows: 20 }, { columns: 40, rows: 10 }, { columns: 30, rows: 8 }, { columns: 3, rows: 2 }];

  it.each(views)('fits the %s view into every size, with and without a problem', (_name, open) => {
    for (const model of [sample(), sample({ problem: `settings.json is not valid JSON: /home/${'long/'.repeat(30)}settings.json` })]) {
      // A read-only panel cannot open the views of a change; it is drawn where it stops.
      const driver = open(new Driver(model));
      for (const size of sizes) {
        for (const color of [true, false]) {
          const lines = driver.resize(size).lines(color);
          expect(lines).toHaveLength(size.rows);
          for (const line of lines) expect(stringWidth(line)).toBeLessThan(size.columns);
        }
      }
    }
  });

  it('works at 50x20 with short words and without descriptions', () => {
    const driver = new Driver(sample(), { columns: 50, rows: 20 }).press('down', 'down', 'down', 'enter');
    expect(rowOf(driver, 'Cost feature number 00')).toContain('○ off');
    expect(driver.text()).not.toContain('A long description');
    driver.press(' ');
    expect(rowOf(driver, 'Cost feature number 00')).toContain('* on');
  });

  it('asks for a larger terminal at 30x8, and no key changes anything there', () => {
    const driver = new Driver().find('recall').press(' ').resize({ columns: 30, rows: 8 });
    expect(flat(driver.text())).toContain('Please make the terminal larger');
    driver.press(' ', 's', 'y', 'enter');
    expect(driver.state.pending.size).toBe(1);
    expect(driver.commands).toEqual([]);
    expect(flat(driver.press('q').text())).toContain('y quits without saving');
    expect(driver.press('y').commands).toEqual([{ kind: 'quit' }]);
  });

  it('says the same with and without colour', () => {
    const driver = new Driver().press('down', 'down', 'enter');
    expect(driver.lines(true).join('')).toContain('\u001b[');
    expect(driver.lines(false).join('')).not.toContain('\u001b');
    expect(driver.lines(true).map(stripAnsi)).toEqual(driver.lines(false));
  });

  it('never prints a control sequence from the data', () => {
    const driver = new Driver(sample({ features: [feature('odd', 'Odd\u001b[31m name\u0007', { summary: 'a\u001b]0;title\u0007b\r\nc' })] })).press('enter', 'escape', 'down', 'down', 'enter');
    expect(driver.text()).toContain('Odd name');
    expect(driver.lines().join('')).not.toMatch(/\p{Cc}/u);
  });
});

// ---- the bundle layer: lists, bundles, picks, menus and the waiting changes

import { fixtureCatalog, fixtureModel } from './bundle-fixture.js';

const BUNDLE_CATALOG = fixtureCatalog();
const bundleDriver = (size: Size = NORMAL): Driver => new Driver(fixtureModel(), size, BUNDLE_CATALOG);

/** Moves the cursor of the home list to the row with this number among the rows that take the cursor. */
function moveCursor(driver: Driver, target: number): Driver {
  const cursor = (driver.state.view as { cursor: number }).cursor;
  const key = target < cursor ? 'up' : 'down';
  return driver.press(...Array.from({ length: Math.abs(target - cursor) }, () => key));
}

/** Moves the cursor of the home list to a bundle row (its starter row, or its area row) by pressing Down. */
function cursorToBundle(driver: Driver, id: string, place: 'starter' | 'area' = 'starter'): Driver {
  const rows: HomeRow[] = homeRows(driver.state);
  let target = -1;
  let seen = -1;
  for (const row of rows) {
    if (row.kind !== 'scope' && row.kind !== 'area' && row.kind !== 'bundle') continue;
    seen += 1;
    if (target < 0 && row.kind === 'bundle' && row.bundle.id === id && row.place === place) target = seen;
  }
  if (target < 0) throw new Error(`no row for ${id}`);
  return moveCursor(driver, target);
}

/** Moves the cursor of the home list to an area row. */
function cursorToArea(driver: Driver, group: GroupId): Driver {
  const rows: HomeRow[] = homeRows(driver.state);
  let target = -1;
  let seen = -1;
  for (const row of rows) {
    if (row.kind !== 'scope' && row.kind !== 'area' && row.kind !== 'bundle') continue;
    seen += 1;
    if (row.kind === 'area' && row.id === group) target = seen;
  }
  return moveCursor(driver, target);
}

const viewName = (driver: Driver): string => driver.state.view.name;
const pendingKeys = (driver: Driver): string[] => [...driver.state.pending.keys()].sort();

/** The switch under the cursor of the open bundle, or undefined on a row that names none. */
const cursorKey = (driver: Driver): string | undefined => {
  const rows = bundleRows(driver.state);
  const row = rows[selectableAt(rows, (driver.state.view as { cursor: number }).cursor, isSelectableBundle)];
  return row?.kind === 'member' ? row.control.key : undefined;
};

/** The fixture with `route-dc` on in the files, so that a route can be turned off by hand. */
function routeDcOn(): PanelModel {
  return patchedModel({ 'route-dc': { state: 'on', source: 'settings' } });
}

/** The bundle fixture with some features changed: the patch is merged into each feature it names. */
function patchedModel(patch: Record<string, Partial<FeatureView>>): PanelModel {
  const model = fixtureModel();
  return { ...model, features: model.features.map((feature) => (patch[feature.id] === undefined ? feature : { ...feature, ...patch[feature.id] })) };
}

describe('features screen: the home list', () => {
  it('opens with the two shortcuts, the starter section, then the areas one after another', () => {
    const driver = bundleDriver();
    const lines = driver.lines();
    expect(lines[2]).toContain('On now');
    expect(lines[3]).toContain('On, but check the setup');
    expect(lines[4]).toContain('Good to start with');
    expect(lines[5]).toContain('Refuse risky file edits');
    expect(lines.findIndex((line) => line.includes('Code and skills'))).toBeGreaterThan(lines.findIndex((line) => line.includes('Good to start with')));
  });

  it('Tab moves from section to section, thirteen presses in all, and the header of the section is the first line', () => {
    const driver = bundleDriver();
    driver.press('tab');
    expect(driver.lines()[2]).toContain('Good to start with');
    driver.press('tab');
    expect(driver.lines()[2]).toContain('Code and skills');
    driver.press('tab', 'tab', 'tab', 'tab', 'tab', 'tab', 'tab', 'tab', 'tab', 'tab', 'tab');
    expect(driver.lines()[2]).toContain('Models and providers');
    driver.press('tab');
    expect(driver.lines()[2]).toContain('Good to start with');
  });

  it('back-tab goes to the previous section, and from the first one to the last', () => {
    const driver = bundleDriver().press('tab', 'back-tab');
    expect(driver.lines()[2]).toContain('Models and providers');
    driver.press('back-tab');
    expect(driver.lines()[2]).toContain('Browser, media and tools');
  });

  it('Down keeps the cursor row on the screen all through a long list', () => {
    const driver = bundleDriver();
    const rows = homeRows(driver.state).filter((row) => row.kind === 'bundle' || row.kind === 'area' || row.kind === 'scope');
    for (let step = 0; step < rows.length - 1; step++) {
      driver.press('down');
      expect(driver.lines().some((line) => line.startsWith(' › '))).toBe(true);
    }
  });

  it('Enter on an area opens its features, and Esc comes back to the same row', () => {
    const driver = cursorToArea(bundleDriver(), 'cost');
    const row = (driver.state.view as { cursor: number }).cursor;
    driver.press('enter');
    expect(viewName(driver)).toBe('list');
    driver.press('escape');
    expect(viewName(driver)).toBe('groups');
    expect((driver.state.view as { cursor: number }).cursor).toBe(row);
  });

  it('Enter on a bundle opens it, and Esc comes back to the same row', () => {
    const driver = cursorToBundle(bundleDriver(), 'chat');
    const row = (driver.state.view as { cursor: number }).cursor;
    driver.press('enter');
    expect(viewName(driver)).toBe('bundle');
    expect((driver.state.view as { id: string }).id).toBe('chat');
    driver.press('escape');
    expect((driver.state.view as { cursor: number }).cursor).toBe(row);
  });

  it('the On now count is the saved count, the same as the list it opens, and the bundle keeps its marker', () => {
    const driver = cursorToBundle(bundleDriver(), 'checks-all');
    expect(rowOf(driver, 'On now')).toContain(' 1');
    driver.press(' ');
    expect(pendingKeys(driver)).toEqual(['feature:gen-guard', 'feature:sec-patterns']);
    expect(driver.state.message).toBe('2 changes waiting for Refuse risky file edits. s saves them.');
    expect(rowOf(driver, 'On now')).toContain(' 1');
    expect(rowOf(driver, 'Refuse risky file edits')).toContain('*');
    const count = homeRows(driver.state).find((row) => row.kind === 'scope' && row.scope === 'on');
    expect(count).toMatchObject({ count: listItems(driver.state, { name: 'list', scope: { kind: 'on' }, cursor: 0 } as never).length });
  });

  it('Space on the same bundle takes back its changes, and a change made by hand stays', () => {
    const driver = cursorToBundle(bundleDriver(), 'checks-all').press(' ');
    expect(pendingKeys(driver)).toEqual(['feature:gen-guard', 'feature:sec-patterns']);
    cursorToArea(driver, 'safety');
    driver.press('enter', 'down', 'down', ' ', 'escape');
    expect(pendingKeys(driver)).toEqual(['feature:content-rules', 'feature:gen-guard', 'feature:sec-patterns']);
    cursorToBundle(driver, 'checks-all');
    driver.press(' ');
    expect(pendingKeys(driver)).toEqual(['feature:content-rules']);
    expect(driver.state.message).toBe('Took back the changes of Refuse risky file edits. Changes made by hand stay.');
  });

  it('Space on a bundle that is on asks what to do, and "Leave it as it is" closes the question', () => {
    const driver = cursorToBundle(bundleDriver(), 'solo-one', 'area');
    driver.press(' ');
    expect(viewName(driver)).toBe('menu');
    const labels = driver.lines().join('\n');
    expect(labels).toContain('Turn on the rest');
    expect(labels).toContain('Turn the bundle off');
    driver.press('down', 'down', 'enter');
    expect(viewName(driver)).toBe('groups');
    expect(driver.state.pending.size).toBe(0);
  });

  it('Space on a bundle by hand opens the steps to set it, and changes nothing', () => {
    const driver = cursorToBundle(bundleDriver(), 'session-hand', 'area');
    driver.press(' ');
    expect(viewName(driver)).toBe('bundle-details');
    expect(driver.text()).toContain('Do this by hand');
    expect(driver.text()).toContain('1. Hand core: Run `omc sample init` in your shell.');
    expect(driver.state.pending.size).toBe(0);
  });

  it('a search word of a bundle title finds the bundle before its features, each once', () => {
    const driver = bundleDriver().press('/', 'chat', 'enter');
    const lines = driver.lines();
    const bundle = lines.findIndex((line) => line.includes('Chat notifications'));
    const feature = lines.findIndex((line) => line.includes('Chat core'));
    expect(bundle).toBe(2);
    expect(lines.filter((line) => /Chat notifications +bundle\b/.test(line))).toHaveLength(1);
    expect(feature).toBeGreaterThan(bundle);
    // A feature's own row names its home, the bundle, in its right-hand column.
    expect(lines[feature]).toContain('Chat notifications');
  });

  it('a word that only a guide text holds finds its feature, and a word of a bundle guide finds the bundle', () => {
    expect(bundleDriver().press('/', 'marmalade').text()).toContain('Route dc');
    expect(bundleDriver().press('/', 'rhubarb', 'enter').text()).toContain('Chat notifications');
  });
});

describe('features screen: a bundle', () => {
  it('shows the about row with what it is used with, the core, the routes and the add-ons', () => {
    const driver = cursorToBundle(bundleDriver(), 'chat').press('enter');
    expect(viewName(driver)).toBe('bundle');
    const text = driver.text();
    expect(text).toContain('About this bundle   Used with: /configure');
    expect(text).toContain('Core');
    expect(text).toContain('Pick at least one: Where the messages go');
    expect(text).toContain('Add-ons');
    expect(text).toContain('Chat ledger');
  });

  it('Enter on the about row opens the whole description of the bundle', () => {
    const driver = cursorToBundle(bundleDriver(), 'chat').press('enter', 'enter');
    expect(viewName(driver)).toBe('bundle-details');
    expect(driver.text()).toContain('Sends messages to a chat, rhubarb style.');
  });

  it('Space on a member changes it by hand: the change is not the bundle\'s, so "a" keeps it', () => {
    const driver = cursorToBundle(bundleDriver(), 'checks-all').press('enter', 'down', ' ');
    expect(driver.state.pending.get('feature:sec-patterns')).toMatchObject({ to: 'on' });
    expect(driver.state.pending.get('feature:sec-patterns')?.bundle).toBeUndefined();
    driver.press('a');
    expect(driver.state.pending.get('feature:sec-patterns')).toMatchObject({ to: 'on' });
    expect(driver.state.pending.get('feature:sec-patterns')?.bundle).toBeUndefined();
    expect(driver.state.message ?? '').not.toContain('Took back');
  });

  it('Space on a switch that depends turns it on, and the second press turns it off', () => {
    const driver = new Driver(patchedModel({ 'sec-patterns': { state: 'depends', whenUnset: { state: 'depends', note: 'On in repositories.' } } }), NORMAL, BUNDLE_CATALOG);
    cursorToBundle(driver, 'checks-all').press('enter', 'down', ' ');
    expect(driver.state.pending.get('feature:sec-patterns')?.to).toBe('on');
    driver.press(' ');
    expect(driver.state.pending.get('feature:sec-patterns')?.to).toBe('off');
    driver.press(' ');
    expect(pendingKeys(driver)).toEqual([]);
  });

  it('in a search, the second Space on a switch that depends goes on to off', () => {
    const driver = new Driver(patchedModel({ 'sec-patterns': { state: 'depends', whenUnset: { state: 'depends', note: 'On in repositories.' } } }), NORMAL, BUNDLE_CATALOG);
    driver.press('/', 'sec-patterns', 'enter', ' ');
    expect(driver.state.pending.get('feature:sec-patterns')?.to).toBe('on');
    driver.press(' ');
    expect(driver.state.pending.get('feature:sec-patterns')?.to).toBe('off');
  });

  it('a route that waits from the list keeps its row when the bundle takes it back, and the cursor stays on it', () => {
    const driver = bundleDriver().press('/', 'way-5', 'enter', ' ', 'escape');
    expect(pendingKeys(driver)).toEqual(['feature:way-5']);
    cursorToBundle(driver, 'multi', 'area').press('enter', 'down', 'down', 'down', 'down');
    expect(cursorKey(driver)).toBe('feature:way-5');
    driver.press(' ');
    expect(pendingKeys(driver)).toEqual([]);
    expect(cursorKey(driver)).toBe('feature:way-5');
    expect(driver.text()).toContain('Way 4');
  });

  it('Space on a route of "one" refuses a second route while the first one is on', () => {
    // The route that is on comes first, so Pr flow is the second row under the heading.
    const driver = cursorToBundle(bundleDriver(), 'solo-one', 'area').press('enter', 'down', 'down', ' ');
    expect(driver.state.message).toBe('Turn off Auto merge first; only one of these can be on.');
    expect(driver.state.pending.size).toBe(0);
  });

  it('shows "more" behind the routes, and Enter on it shows all of them', () => {
    const driver = cursorToBundle(bundleDriver(), 'multi', 'area').press('enter');
    expect(driver.text()).toContain('2 more');
    expect(driver.text()).not.toContain('Way 5');
    driver.press('down', 'down', 'down', 'down', 'enter');
    expect(driver.text()).toContain('Way 5');
    expect(driver.text()).not.toContain('more');
  });

  it('keeps the cursor row on a small terminal while moving through the bundle', () => {
    const driver = cursorToBundle(bundleDriver({ columns: 40, rows: 10 }), 'multi', 'area').press('enter');
    for (let step = 0; step < 8; step++) {
      driver.press('down');
      expect(driver.lines().some((line) => line.startsWith(' › '))).toBe(true);
    }
  });

  it('two presses on a route in the middle leave nothing waiting, and the cursor stays on the same switch', () => {
    const driver = cursorToBundle(bundleDriver(), 'multi', 'area').press('enter', 'down', 'down');
    const before = cursorKey(driver);
    expect(before).toBe('feature:way-2');
    driver.press(' ');
    expect(pendingKeys(driver)).toEqual(['feature:way-2']);
    expect(cursorKey(driver)).toBe(before);
    driver.press(' ');
    expect(driver.state.pending.size).toBe(0);
    expect(cursorKey(driver)).toBe(before);
  });
});

describe('features screen: picks and menus', () => {
  it('Space picks a route, Enter goes on, and the picked route and its core wait for the save', () => {
    const driver = cursorToBundle(bundleDriver(), 'chat').press(' ');
    expect(viewName(driver)).toBe('pick');
    driver.press('enter');
    expect(driver.state.message).toBe('Pick at least one first.');
    driver.press(' ', 'enter');
    expect(viewName(driver)).toBe('groups');
    expect(pendingKeys(driver)).toEqual(['feature:chat-core', 'feature:route-dc']);
  });

  it('Esc in the pick leaves the bundle with nothing changed', () => {
    const driver = cursorToBundle(bundleDriver(), 'chat').press(' ', 'escape');
    expect(viewName(driver)).toBe('groups');
    expect(driver.state.pending.size).toBe(0);
  });

  it('for "one", a second pick replaces the first', () => {
    const driver = cursorToBundle(bundleDriver(), 'deliver', 'area').press(' ');
    expect(viewName(driver)).toBe('pick');
    driver.press(' ', 'down', ' ', 'enter');
    expect(pendingKeys(driver)).toEqual(['feature:merge-later']);
  });

  it('a costs-money core asks first, and Enter on its default "Do not turn on" changes nothing', () => {
    const driver = cursorToBundle(bundleDriver(), 'paid').press(' ');
    expect(viewName(driver)).toBe('menu');
    expect(driver.text()).toContain('Costs money in Paid summaries?');
    expect(driver.text()).toContain('› Do not turn on this bundle');
    driver.press('enter');
    expect(viewName(driver)).toBe('groups');
    expect(driver.state.pending.size).toBe(0);
  });

  it('"Turn them on too" puts the core and the paid add-on into the waiting changes', () => {
    const driver = cursorToBundle(bundleDriver(), 'paid').press(' ', 'down', 'down', 'enter');
    expect(pendingKeys(driver)).toEqual(['feature:paid-core', 'feature:paid-extra']);
  });

  it('when the core and an add-on both cost money, a third answer turns the bundle on without the add-on', () => {
    const driver = cursorToBundle(bundleDriver(), 'paid').press(' ', 'down');
    expect(driver.text()).toContain('› Turn it on without: Paid extra');
    driver.press('enter');
    expect(pendingKeys(driver)).toEqual(['feature:paid-core']);
    const confirm = driver.press('s').wholeText();
    expect(confirm).toContain('! Costs money');
    expect(confirm).toContain('Paid extra: you left it out');
  });

  it('the filter of the pick takes letters, Backspace and Enter, and Ctrl+C still asks to quit', () => {
    const driver = cursorToBundle(bundleDriver(), 'chat').press(' ', '/', 'tgx', 'backspace');
    expect(driver.state.view).toMatchObject({ name: 'pick', query: 'tg', typing: true });
    expect(driver.text()).toContain('Filter: tg_');
    driver.press('enter', ' ', 'enter');
    expect(pendingKeys(driver)).toEqual(['feature:chat-core', 'feature:route-tg']);
    const other = cursorToBundle(bundleDriver(), 'chat').press(' ', '/', 'interrupt');
    expect(other.commands).toEqual([{ kind: 'quit' }]);
  });

  it('an add-on that costs money is left out by "Leave these out", and the rest stays', () => {
    const driver = cursorToBundle(bundleDriver(), 'extras', 'area').press(' ');
    expect(driver.text()).toContain('› Leave these out');
    driver.press('enter');
    expect(pendingKeys(driver)).toEqual(['feature:extras-core']);
  });

  it('a removed protection asks in its own menu, and the default answer "Leave these out" keeps the switch', () => {
    const driver = new Driver(patchedModel({ 'gen-guard': { effects: [{ kind: 'removes-protection', when: 'on', text: 'Lets it pass.' }] } }), NORMAL, BUNDLE_CATALOG);
    cursorToBundle(driver, 'checks-all').press(' ');
    expect(viewName(driver)).toBe('menu');
    expect(driver.text()).toContain('Removes protection in Refuse risky file edits?');
    expect(driver.text()).toContain('› Leave these out');
    driver.press('enter');
    expect(viewName(driver)).toBe('groups');
    expect(pendingKeys(driver)).toEqual(['feature:sec-patterns']);
  });

  it('a costs-money consent and a protection consent come one after another, and each answer decides its own', () => {
    const driver = new Driver(
      patchedModel({
        'gen-guard': { effects: [{ kind: 'costs-money', when: 'on', text: 'Costs.' }] },
        'sec-patterns': { effects: [{ kind: 'removes-protection', when: 'on', text: 'Lets it pass.' }] },
      }),
      NORMAL,
      BUNDLE_CATALOG,
    );
    cursorToBundle(driver, 'checks-all').press(' ');
    expect(driver.text()).toContain('Costs money in Refuse risky file edits?');
    driver.press('down', 'enter');
    expect(driver.text()).toContain('Removes protection in Refuse risky file edits?');
    expect(viewName(driver)).toBe('menu');
    driver.press('enter');
    expect(viewName(driver)).toBe('groups');
    expect(pendingKeys(driver)).toEqual(['feature:gen-guard']);
  });

  it('a costs-money bundle chosen in the pick asks in its menu, and Enter on the default "Do not turn on" changes nothing', () => {
    const driver = new Driver(patchedModel({ 'route-dc': { effects: [{ kind: 'costs-money', when: 'on', text: 'Costs.' }] } }), NORMAL, BUNDLE_CATALOG);
    cursorToBundle(driver, 'chat').press(' ', ' ', 'enter');
    expect(driver.text()).toContain('Costs money in Chat notifications?');
    expect(driver.text()).toContain('› Do not turn on this bundle');
    driver.press('enter');
    expect(driver.state.pending.size).toBe(0);
  });

  it('Esc in the costs-money menu of a bundle changes nothing and goes back to the groups', () => {
    const driver = cursorToBundle(bundleDriver(), 'paid').press(' ', 'escape');
    expect(viewName(driver)).toBe('groups');
    expect(driver.state.pending.size).toBe(0);
  });
});

describe('features screen: a bundle and the save', () => {
  it('a save that fails for one switch says so, and after the results the bundle prepares that switch again', () => {
    const driver = cursorToBundle(bundleDriver(), 'checks-all').press(' ', 's', 'y');
    const saved = patchedModel({ 'sec-patterns': { state: 'on', source: 'settings' } });
    driver.send({
      type: 'saved',
      results: [
        { target: { feature: 'sec-patterns' }, status: 'changed', message: '' },
        { target: { feature: 'gen-guard' }, status: 'failed', message: 'The file could not be written.' },
      ],
      model: saved,
    });
    expect(exitCodeOf(driver.state)).toBe(1);
    expect(driver.text()).toContain('The file could not be written.');
    driver.press('enter');
    expect(driver.state.plans.size).toBe(0);
    expect(viewName(driver)).toBe('groups');
    // One part is on in the files, so Space asks first: "Turn on the rest" prepares the failed switch again.
    cursorToBundle(driver, 'checks-all').press(' ', 'enter');
    expect(pendingKeys(driver)).toEqual(['feature:gen-guard']);
  });

  it('a plan of a saved bundle does not show once the results are left by search', () => {
    const driver = cursorToBundle(bundleDriver(), 'checks-all').press(' ', 's', 'y');
    const saved = patchedModel({ 'sec-patterns': { state: 'on', source: 'settings' }, 'gen-guard': { state: 'on', source: 'settings' } });
    driver.send({
      type: 'saved',
      results: [
        { target: { feature: 'sec-patterns' }, status: 'changed', message: '' },
        { target: { feature: 'gen-guard' }, status: 'changed', message: '' },
      ],
      model: saved,
    });
    expect(viewName(driver)).toBe('results');
    driver.press('/', 'sec-patterns', 'enter', ' ', 's');
    expect(viewName(driver)).toBe('confirm');
    expect(driver.wholeText()).not.toContain('you left it out');
  });

  it('Space on an add-on the bundle adds leaves it out of the save, and the confirmation says so', () => {
    const driver = cursorToBundle(bundleDriver(), 'paid').press(' ', 'down', 'down', 'enter');
    driver.press('enter', 'down', 'down', ' ');
    expect(pendingKeys(driver)).toEqual(['feature:paid-core']);
    const confirm = driver.press('s').wholeText();
    expect(confirm).toContain('Paid extra: you left it out');
    driver.press('y');
    expect(driver.saves()[0].changes.map((change) => change.target)).toEqual([{ feature: 'paid-core' }]);
  });

  it('when every switch of a bundle is kept, the menu says so and how to turn a protecting switch off', () => {
    const both = patchedModel({
      'sec-patterns': { state: 'on', source: 'settings', effects: [{ kind: 'removes-protection', when: 'off', text: 'Lets it pass.' }] },
      'gen-guard': { state: 'on', source: 'settings', effects: [{ kind: 'removes-protection', when: 'off', text: 'Lets it pass when off.' }] },
    });
    const driver = cursorToBundle(new Driver(both, NORMAL, BUNDLE_CATALOG), 'checks-all').press(' ', 'down', 'enter');
    expect(viewName(driver)).toBe('menu');
    expect(driver.state.view).toMatchObject({ title: 'Nothing to turn off here' });
    expect(flat(driver.text())).toContain(`Gen guard: kept: turning it off removes protection. ${PROTECTION_HINT}`);
  });

  it('turning a bundle off keeps a protecting part, says how to turn it off, and that takes its own confirmation', () => {
    const protecting = patchedModel({
      'sec-patterns': { state: 'on', source: 'settings' },
      'gen-guard': { state: 'on', source: 'settings', effects: [{ kind: 'removes-protection', when: 'off', text: 'Lets it pass when off.' }] },
    });
    const off = cursorToBundle(new Driver(protecting, NORMAL, BUNDLE_CATALOG), 'checks-all').press(' ', 'down', 'enter');
    expect(off.state.message).toBe('1 change waiting for Refuse risky file edits. s saves them.');
    expect(flat(off.press('s').wholeText())).toContain(`Gen guard: kept: turning it off removes protection. ${PROTECTION_HINT}`);
    const own = cursorToBundle(new Driver(protecting, NORMAL, BUNDLE_CATALOG), 'checks-all').press('enter', 'down', 'down', ' ', 's');
    expect(pendingKeys(own)).toEqual(['feature:gen-guard']);
    expect(own.wholeText()).toContain('! Removes protection');
  });
});

describe('features screen: waiting changes and the confirmation', () => {
  it('withPending applies the waiting switches to the model the bundles read', () => {
    const model = fixtureModel();
    const driver = bundleDriver();
    const pending = new Map([
      ['feature:route-dc', { control: { key: 'feature:route-dc' } as never, to: 'on' as const, force: false, bundle: 'chat' }],
    ]);
    expect(withPending(model, pending).features.find((feature) => feature.id === 'route-dc')?.state).toBe('on');
    expect(model.features.find((feature) => feature.id === 'route-dc')?.state).toBe('off');
    expect(driver.state.pending.size).toBe(0);
  });

  it('the confirmation shows the conflict of a pair that a manual change turns on together', () => {
    const driver = cursorToArea(bundleDriver(), 'teams').press('enter', ' ', 's');
    expect(viewName(driver)).toBe('confirm');
    const text = driver.wholeText();
    expect(text).toContain("Get in each other's way");
    expect(text).toContain('Both merge the same pull request.');
  });
});

describe('features screen: a waiting change counts as saved in the needs, the plans and the counters', () => {
  // extras-core is on and needs the switch of Sec patterns: the saved model has that gap open; with the switch on it has none.
  const NEEDS_SEC = { state: 'on' as const, source: 'settings' as const, missing: ['Turn on Sec patterns first.'], gaps: [{ kind: 'switch' as const, text: 'Turn on Sec patterns first.', anyOf: ['sec-patterns'] }] };
  const bundleState = (driver: Driver, id: string): string | undefined => {
    const row = homeRows(driver.state).find((candidate) => candidate.kind === 'bundle' && candidate.bundle.id === id);
    return row?.kind === 'bundle' ? row.bundle.state : undefined;
  };

  it('a need that a waiting switch meets is met for the bundle, the same as once that switch is saved on', () => {
    const waiting = new Driver(patchedModel({ 'extras-core': NEEDS_SEC }), NORMAL, BUNDLE_CATALOG).find('sec-patterns').press(' ', 'escape');
    expect(pendingKeys(waiting)).toEqual(['feature:sec-patterns']);
    const saved = new Driver(patchedModel({ 'extras-core': { state: 'on', source: 'settings', missing: [], gaps: [] }, 'sec-patterns': { state: 'on', source: 'settings' } }), NORMAL, BUNDLE_CATALOG);
    expect(bundleState(saved, 'extras')).toBe('on');
    expect(bundleState(waiting, 'extras')).toBe('on');
    expect(bundleState(new Driver(patchedModel({ 'extras-core': NEEDS_SEC }), NORMAL, BUNDLE_CATALOG), 'extras')).toBe('setup');
  });

  it('a plan of a bundle whose changes were taken back does not show in the confirmation', () => {
    const driver = cursorToBundle(bundleDriver(), 'checks-all').press(' ');
    expect(pendingKeys(driver)).toEqual(['feature:gen-guard', 'feature:sec-patterns']);
    cursorToBundle(driver, 'checks-all').press('enter', 'down', ' ', 'down', ' ', 'escape');
    expect(pendingKeys(driver)).toEqual([]);
    const confirm = flat(driver.find('chat-core').press(' ', 's').wholeText());
    expect(confirm).toContain('Chat core');
    expect(confirm).not.toContain('Content rules');
    expect(confirm).not.toContain('you left it out');
  });

  it('a bundle changes nothing while the files cannot be read', () => {
    const driver = new Driver({ ...fixtureModel(), problem: 'The file cannot be read.' }, NORMAL, BUNDLE_CATALOG);
    cursorToBundle(driver, 'checks-all').press(' ');
    expect(driver.state.pending.size).toBe(0);
    expect(driver.state.message).toBe('Read only: nothing can be changed. Fix it, then run omc features again.');
  });

  it('a conflict that waits from earlier is not the warning of a switch that has nothing to do with it', () => {
    const driver = bundleDriver().find('pr-flow').press(' ', 'escape');
    expect(pendingKeys(driver)).toEqual(['feature:pr-flow']);
    cursorToBundle(driver, 'checks-all').press('enter', 'down', ' ');
    expect(pendingKeys(driver)).toEqual(['feature:pr-flow', 'feature:sec-patterns']);
    expect(driver.state.message ?? '').not.toContain('Both merge');
  });

  it('a need that a waiting option meets is met, and the confirmation names the feature that the option belongs to', () => {
    const model = patchedModel({
      'chat-core': { state: 'off', source: 'default', missing: ['Set OMC_X.'], gaps: [{ kind: 'switch', text: 'Set OMC_X.', anyOf: ['option:OMC_X'] }] },
      'sec-patterns': {
        state: 'on',
        source: 'settings',
        settings: [{ name: 'OMC_X', kind: 'option', isSet: false, title: 'Option X', summary: 'A setting.', control: switchView() }],
      },
    });
    const driver = new Driver(model, NORMAL, BUNDLE_CATALOG).find('chat-core').press(' ');
    expect(flat(driver.press('s').wholeText())).toContain('Still missing: Set OMC_X.');
    driver.press('escape').find('sec-patterns').press('enter', 'down', ' ', 'escape');
    expect(pendingKeys(driver)).toEqual(['feature:chat-core', 'option:OMC_X']);
    const text = flat(driver.press('s').wholeText());
    expect(text).not.toContain('Still missing');
    expect(text).toContain('Needs Sec patterns: turned on in this save.');
  });

  it('a setting of a feature without a switch of its own does not warn that it does nothing without the feature', () => {
    const model = patchedModel({
      'hand-core': { settings: [{ name: 'OMC_HAND', kind: 'option', isSet: false, title: 'Hand option', summary: 'A setting.', control: switchView() }] },
    });
    const driver = new Driver(model, NORMAL, BUNDLE_CATALOG).find('hand-core').press('enter', 'down', ' ', 'escape');
    expect(pendingKeys(driver)).toEqual(['option:OMC_HAND']);
    expect(flat(driver.press('s').wholeText())).not.toContain('does nothing without it');
  });

  it('the counter of an area is the saved count, as the list it opens is', () => {
    const driver = bundleDriver().find('sec-patterns').press(' ', 'escape');
    expect(pendingKeys(driver)).toEqual(['feature:sec-patterns']);
    expect(viewName(driver)).toBe('groups');
    const saved = featuresIn(driver.state.model, { kind: 'group', id: 'safety' }).filter((feature) => feature.state === 'on').length;
    const area = homeRows(driver.state).find((row) => row.kind === 'area' && row.id === 'safety');
    expect(area).toMatchObject({ on: saved, total: 3 + 7 });
    expect(saved).toBe(0);
  });
});

describe('features screen: a change made by hand while a bundle is planned', () => {
  it('a route turned off by hand is turned on again when the question picks it: the pick is the newer decision, and it counts as a change', () => {
    const driver = new Driver(routeDcOn(), NORMAL, BUNDLE_CATALOG);
    driver.find('route-dc').press(' ', 'escape');
    expect(pendingKeys(driver)).toEqual(['feature:route-dc']);
    cursorToBundle(driver, 'chat').press(' ', ' ', 'enter');
    expect(pendingKeys(driver)).toEqual(['feature:chat-core', 'feature:route-dc']);
    expect(driver.state.pending.get('feature:route-dc')).toMatchObject({ to: 'on', bundle: 'chat' });
    expect(driver.state.message).toBe('2 changes waiting for Chat notifications. s saves them.');
  });

  it('a route that the question does not pick keeps its hand change, and a part turned off by hand stays off', () => {
    const driver = new Driver(routeDcOn(), NORMAL, BUNDLE_CATALOG);
    driver.find('route-dc').press(' ', 'escape');
    cursorToBundle(driver, 'chat').press(' ', 'down', ' ', 'enter');
    expect(driver.state.pending.get('feature:route-dc')).toMatchObject({ to: 'off' });
    expect(driver.state.pending.get('feature:route-dc')?.bundle).toBeUndefined();
    expect(driver.state.message).toBe('2 changes waiting for Chat notifications. s saves them.');
  });

  it('a core switch changed by hand is not counted as waiting for the bundle, and the message says it stays by hand', () => {
    const driver = new Driver(patchedModel({ 'chat-core': { state: 'on', source: 'settings' }, 'route-dc': { state: 'on', source: 'settings' } }), NORMAL, BUNDLE_CATALOG);
    driver.find('chat-core').press(' ', 'escape');
    expect(pendingKeys(driver)).toEqual(['feature:chat-core']);
    cursorToBundle(driver, 'chat').press(' ');
    expect(pendingKeys(driver)).toEqual(['feature:chat-core']);
    expect(driver.state.message).toBe('Nothing more to change for Chat notifications. Chat core stays as you set it by hand.');
  });

  it('a route turned on by hand is seen by its bundle, and does not block the bundle', () => {
    const driver = cursorToArea(bundleDriver(), 'messages').press('enter', 'down', ' ', 'escape');
    expect(pendingKeys(driver)).toEqual(['feature:route-tg']);
    cursorToBundle(driver, 'chat').press(' ');
    expect(driver.state.message).toBe('1 change waiting for Chat notifications. s saves them.');
    expect(pendingKeys(driver)).toEqual(['feature:chat-core', 'feature:route-tg']);
    expect(driver.state.pending.get('feature:route-tg')?.bundle).toBeUndefined();
  });

  it('a route turned off by hand stays off when its bundle is turned on with another route', () => {
    const driver = new Driver(routeDcOn(), NORMAL, BUNDLE_CATALOG);
    cursorToArea(driver, 'messages').press('enter', 'down', 'down', ' ', 'escape');
    expect(driver.state.pending.get('feature:route-dc')?.to).toBe('off');
    cursorToBundle(driver, 'chat').press(' ', 'down', ' ', 'enter');
    expect(pendingKeys(driver)).toEqual(['feature:chat-core', 'feature:route-dc', 'feature:route-tg']);
    expect(driver.state.pending.get('feature:route-dc')?.to).toBe('off');
    expect(driver.state.pending.get('feature:route-dc')?.bundle).toBeUndefined();
  });

  it('an add-on that is on and is turned off by hand stays off when its bundle is turned on, and is not the bundle\'s change', () => {
    const driver = new Driver(patchedModel({ 'content-rules': { state: 'on', source: 'settings' } }), NORMAL, BUNDLE_CATALOG);
    cursorToArea(driver, 'safety').press('enter', 'down', 'down', ' ', 'escape');
    expect(driver.state.pending.get('feature:content-rules')).toMatchObject({ to: 'off' });
    cursorToBundle(driver, 'checks-all').press(' ');
    expect(pendingKeys(driver)).toEqual(['feature:content-rules', 'feature:gen-guard', 'feature:sec-patterns']);
    expect(driver.state.pending.get('feature:content-rules')).toMatchObject({ to: 'off' });
    expect(driver.state.pending.get('feature:content-rules')?.bundle).toBeUndefined();
    expect(driver.state.pending.get('feature:sec-patterns')?.bundle).toBe('checks-all');
  });
});

describe('features screen: the menu of a bundle that is on', () => {
  it('"Turn the bundle off" waits for the save with the switch that is on, and tags it with the bundle', () => {
    const driver = cursorToBundle(bundleDriver(), 'solo-one', 'area').press(' ', 'down', 'enter');
    expect(viewName(driver)).toBe('groups');
    expect(pendingKeys(driver)).toEqual(['feature:auto-merge']);
    // Its default is off, so the plan goes back to the default (rule 11 of the disable plan), not to off.
    expect(driver.state.pending.get('feature:auto-merge')).toMatchObject({ to: 'reset', bundle: 'solo-one' });
  });

  it('"Turn on the rest" says there is nothing left to turn on when every part is on', () => {
    const driver = cursorToBundle(bundleDriver(), 'solo-one', 'area').press(' ', 'enter');
    expect(driver.state.message).toBe('Nothing to turn on here.');
    expect(driver.state.pending.size).toBe(0);
  });
});

describe('features screen: keys inside a bundle', () => {
  it('d on a member diagnoses that feature, and Esc comes back to the bundle', () => {
    const driver = cursorToBundle(bundleDriver(), 'chat').press('enter', 'down', 'd');
    expect(viewName(driver)).toBe('diagnosis');
    expect(driver.commands).toContainEqual({ kind: 'diagnose', id: 'chat-core', ticket: 1 });
    driver.press('escape');
    expect(viewName(driver)).toBe('bundle');
  });
});

describe('features screen: the rest of the keys inside a bundle', () => {
  it('a does what Space does on the bundle: the routes of a bundle that needs a pick open the pick', () => {
    const driver = cursorToBundle(bundleDriver(), 'chat').press('enter', 'a');
    expect(viewName(driver)).toBe('pick');
  });

  it('Enter on a member opens the details of its feature, and Esc comes back to the bundle', () => {
    const driver = cursorToBundle(bundleDriver(), 'chat').press('enter', 'down', 'enter');
    expect(viewName(driver)).toBe('details');
    expect((driver.state.view as { id: string }).id).toBe('chat-core');
    driver.press('escape');
    expect(viewName(driver)).toBe('bundle');
  });
});

describe('features screen: a bundle that is on only by hand, and not saved yet', () => {
  it('a bundle that the files hold partly, and that waiting changes turn on, says so neutrally and offers no "Take back"', () => {
    const model = patchedModel({ 'chat-core': { state: 'on', source: 'settings' } });
    const driver = cursorToBundle(new Driver(model, NORMAL, BUNDLE_CATALOG), 'chat').press('enter', 'down', 'down', 'down', ' ', 'a');
    expect(viewName(driver)).toBe('menu');
    const text = flat(driver.text());
    expect(text).toContain('Its state comes from changes that wait for a save; s saves them.');
    expect(text).not.toContain('Set by hand');
    expect(text).not.toContain('Take back');
    expect(text).not.toContain('This bundle is on.');
    expect(text).toContain('Turn the bundle off');
    expect(text).not.toContain('Turn on the rest');
  });

  it('"Turn the bundle off" on such a bundle turns off the part the files hold on, and nothing else', () => {
    const model = patchedModel({ 'chat-core': { state: 'on', source: 'settings' } });
    const driver = cursorToBundle(new Driver(model, NORMAL, BUNDLE_CATALOG), 'chat').press('enter', 'down', 'down', 'down', ' ', 'a');
    // With no part on in the files there is no "Turn the bundle off" to choose; here it is the first option of the menu.
    driver.press('enter');
    expect(driver.state.pending.get('feature:chat-core')?.to).toBe('reset');
    expect(pendingKeys(driver)).not.toContain('feature:chat-ledger');
  });

  it('a bundle with no part on in the files offers no "Turn the bundle off"', () => {
    const driver = cursorToBundle(bundleDriver(), 'checks-all').press('enter', 'down', ' ', 'down', ' ', 'down', ' ', 'a');
    expect(viewName(driver)).toBe('menu');
    const text = flat(driver.text());
    expect(text).toContain('Its state comes from changes that wait for a save; s saves them.');
    expect(text).not.toContain('Turn the bundle off');
    expect(text).not.toContain('Take back');
  });

  it('"Turn the bundle off" is offered when an add-on that the files hold on is on, though no core or part is', () => {
    const model = patchedModel({ 'content-rules': { state: 'on', source: 'settings' } });
    const driver = cursorToBundle(new Driver(model, NORMAL, BUNDLE_CATALOG), 'checks-all').press('enter', 'down', ' ', 'down', ' ', 'a');
    expect(viewName(driver)).toBe('menu');
    expect(flat(driver.text())).toContain('Turn the bundle off');
  });

  it('still says the bundle is on when the files hold it on, and offers the rest', () => {
    const driver = cursorToBundle(bundleDriver(), 'solo-one', 'area').press(' ');
    expect(flat(driver.text())).toContain('This bundle is on.');
    expect(driver.text()).toContain('Turn on the rest');
  });
});

describe('features screen: the line of a plan that leaves a switch on', () => {
  const left: PlanLeft = { id: 'recall', title: 'Recall notes', role: 'core', text: 'you left it out' };

  it('names the protection only when the plan turns the bundle off', () => {
    expect(leftLine(sample(), left, 'off')).toBe(`Recall notes: you left it out. ${PROTECTION_HINT}`);
    expect(leftLine(sample(), left, 'on')).toBe('Recall notes: you left it out');
  });

  it('puts a full stop before the hint, and does not add a second one to a sentence that has one', () => {
    expect(leftLine(sample(), { ...left, text: 'Left off: a check is missing.' }, 'off')).toBe(`Recall notes: Left off: a check is missing. ${PROTECTION_HINT}`);
    expect(leftLine(sample(), { ...left, text: 'you left it out.' }, 'off')).toBe(`Recall notes: you left it out. ${PROTECTION_HINT}`);
  });
});

describe('features screen: the cursor after a question over a bundle', () => {
  const rowUnderCursor = (driver: Driver) => {
    const rows = bundleRows(driver.state);
    return rows[selectableAt(rows, (driver.state.view as { cursor: number }).cursor, isSelectableBundle)];
  };

  it('is on the row it was on when the question of a route opened, when the answer adds a row above the "more" row', () => {
    const driver = cursorToBundle(bundleDriver(), 'multi', 'area').press('enter', 'down', 'down', 'down', 'down', 'a', 'down', 'down', 'down', 'down', ' ', 'enter');
    expect(pendingKeys(driver)).toEqual(['feature:way-5']);
    expect(rowUnderCursor(driver)).toMatchObject({ kind: 'more', choice: 'ways' });
  });

  it('is on the same row after the question is left with Esc', () => {
    const driver = cursorToBundle(bundleDriver(), 'multi', 'area').press('enter', 'down', 'down', 'down', 'down', 'a', 'escape');
    expect(viewName(driver)).toBe('bundle');
    expect(rowUnderCursor(driver)).toMatchObject({ kind: 'more', choice: 'ways' });
  });
});

describe('features screen: a route that a bundle took over a change made by hand', () => {
  it('gets its change by hand back when the bundle is taken back', () => {
    const driver = new Driver(routeDcOn(), NORMAL, BUNDLE_CATALOG);
    driver.find('route-dc').press(' ', 'escape');
    cursorToBundle(driver, 'chat').press(' ', ' ', 'enter');
    expect(driver.state.pending.get('feature:route-dc')).toMatchObject({ to: 'on', bundle: 'chat' });
    cursorToBundle(driver, 'chat').press(' ');
    expect(pendingKeys(driver)).toEqual(['feature:route-dc']);
    expect(driver.state.pending.get('feature:route-dc')).toMatchObject({ to: 'off' });
    expect(driver.state.pending.get('feature:route-dc')?.bundle).toBeUndefined();
  });
});

describe('features screen: the question about money for a switch that a change by hand keeps', () => {
  // Paid summaries without its add-on: the one part left is the one that a change by hand keeps.
  const noAddon: Catalog = { ...BUNDLE_CATALOG, bundles: BUNDLE_CATALOG.bundles.map((bundle) => (bundle.id === 'paid' ? { ...bundle, addons: [] } : bundle)) };

  it('is not asked about a core part that was set on in the files and is kept off by hand', () => {
    const driver = new Driver(patchedModel({ 'paid-core': { state: 'on', source: 'settings' } }), NORMAL, noAddon).find('paid-core').press(' ', 'escape');
    expect(pendingKeys(driver)).toEqual(['feature:paid-core']);
    cursorToBundle(driver, 'paid').press(' ');
    expect(driver.text()).not.toContain('Costs money in');
    expect(driver.state.message).toBe('Nothing more to change for Paid summaries. Paid core stays as you set it by hand.');
    expect(pendingKeys(driver)).toEqual(['feature:paid-core']);
  });

  it('is still asked about the money of a part that the bundle will save', () => {
    const driver = cursorToBundle(new Driver(fixtureModel(), NORMAL, BUNDLE_CATALOG), 'paid').press(' ');
    expect(driver.text()).toContain('Costs money in Paid summaries?');
    expect(flat(driver.text())).toContain('Paid core: Each call is billed.');
  });
});

describe('features screen: what a waiting switch meets', () => {
  const waiting = (feature: FeatureView, to: 'on' | 'off' = 'on'): ReadonlyMap<string, PendingChange> =>
    new Map([[`feature:${feature.id}`, { control: controlsOf(feature)[0] as Control, to, force: false }]]);
  const gapsOfEmail = (model: PanelModel, pending: ReadonlyMap<string, PendingChange>): number =>
    withPending(model, pending).features.find((feature) => feature.id === 'email')?.gaps.length ?? -1;
  // A model whose `gapsAfter` reads the planned changes: the need of email is met only when channel is planned on.
  const planning: PanelModel = {
    ...sample(),
    gapsAfter: (feature, changes) =>
      feature === 'email' && !changes.some((change) => change.id === 'channel' && change.to === 'on') ? [switchGap('Turn on channel first.', 'channel')] : [],
  };

  it('a switch that waits meets the need of another feature', () => {
    expect(gapsOfEmail(sample(), waiting(CHANNEL))).toBe(0);
  });

  it('a need that gapsAfter reads with the planned change is met only when the change is planned on', () => {
    expect(gapsOfEmail(planning, waiting(CHANNEL))).toBe(0);
    expect(gapsOfEmail(planning, waiting(CHANNEL, 'off'))).toBe(1);
  });
});

describe('features screen: a need that the planned values decide, in the real panel', () => {
  const LIMIT = 'Set OMC_RUN_BUDGET_USD or OMC_RUN_BUDGET_TOKENS.';
  const home = join(tmpdir(), 'omc-features-screen-budget-no-such-home');
  const panelWith = (env: Record<string, string>): PanelModel =>
    loadPanelWith({ ...defaultDeps(), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...env }, home, cwd: home });

  it('turning on "Stop a run at its budget" without a limit shows the missing limit, in the description and in the confirmation', () => {
    const driver = new Driver(panelWith({}), NORMAL).find('budget-enforce').press(' ', 'enter');
    expect(driver.state.pending.get('feature:budget-enforce')?.to).toBe('on');
    expect(aboutOf(driver.state)?.note).toContain(LIMIT);
    expect(flat(driver.press('s').wholeText())).toContain(LIMIT);
  });

  it('with a limit in the shell, turning it on shows no missing limit', () => {
    const driver = new Driver(panelWith({ OMC_RUN_BUDGET_USD: '5' }), NORMAL).find('budget-enforce').press(' ', 'enter');
    expect(driver.state.pending.get('feature:budget-enforce')?.to).toBe('on');
    expect(aboutOf(driver.state)?.note ?? '').not.toContain(LIMIT);
    expect(flat(driver.press('s').wholeText())).not.toContain(LIMIT);
  });
});

describe('features screen: a switch that another place decides', () => {
  const home = join(tmpdir(), 'omc-features-screen-held-no-such-home');
  const panelWith = (env: Record<string, string>): PanelModel =>
    loadPanelWith({ ...defaultDeps(), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...env }, home, cwd: home });
  const SHELL_DECIDES = 'The shell sets it; change it there. A change here would do nothing.';

  it('Space on a switch that the shell holds changes nothing, and says who decides it', () => {
    const driver = new Driver(panelWith({ OMC_TASK_LIST: '0' }), NORMAL).find('task-list').press(' ');
    expect(pendingKeys(driver)).toEqual([]);
    expect(driver.state.message).toBe(SHELL_DECIDES);
  });

  it('Space on a switch with modes that the shell holds does not open the modes, and Enter in its details does not either', () => {
    const list = new Driver(panelWith({ OMC_BUDGET_ENFORCE: 'hard' }), NORMAL).find('budget-enforce').press(' ');
    expect(viewName(list)).toBe('list');
    expect(pendingKeys(list)).toEqual([]);
    expect(list.state.message).toBe(SHELL_DECIDES);
    const details = new Driver(panelWith({ OMC_BUDGET_ENFORCE: 'hard' }), NORMAL).find('budget-enforce').press('enter', 'enter');
    expect(viewName(details)).toBe('details');
    expect(pendingKeys(details)).toEqual([]);
    expect(details.state.message).toBe(SHELL_DECIDES);
  });

  it('Space on a setting that the shell holds changes nothing, and says who decides it', () => {
    const model = sample({
      features: sample().features.map((feature) =>
        feature.id !== 'recall'
          ? feature
          : {
              ...feature,
              settings: feature.settings.map((setting) =>
                setting.name !== 'OMC_RECALL_DEEP' || setting.control === undefined
                  ? setting
                  : { ...setting, control: { ...setting.control, source: 'shell' as const, held: 'The shell sets it; change it there.' } },
              ),
            },
      ),
    });
    const driver = new Driver(model).find('recall').press('enter');
    for (let step = 0; step < 40 && !driver.lines().some((line) => line.startsWith(' › ') && line.includes('Deep recall')); step += 1) driver.press('down');
    driver.press(' ');
    expect(pendingKeys(driver)).toEqual([]);
    expect(driver.state.message).toBe(SHELL_DECIDES);
  });

  it('a switch that the project file holds says so, and names the command that writes the own setting', () => {
    const project = mkdtempSync(join(tmpdir(), 'omc-features-screen-project-'));
    try {
      mkdirSync(join(project, '.claude'));
      writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_TASK_LIST: '0' } }));
      const model = loadPanelWith({ ...defaultDeps(), env: { HOME: project, CLAUDE_CONFIG_DIR: join(project, 'user-claude') }, home: project, cwd: project });
      const driver = new Driver(model, NORMAL).find('task-list').press(' ');
      expect(pendingKeys(driver)).toEqual([]);
      expect(driver.state.message).toContain('sets it; change it there.');
      expect(driver.state.message).toContain('A change here would do nothing in this project.');
      expect(driver.state.message).toContain('omc features enable task-list or omc features disable task-list; the project file still wins here.');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('a need that the shell holds is not proposed, and stays in the confirmation as still missing', () => {
    const driver = new Driver(panelWith({ OMC_TASK_LIST: '0' }), NORMAL).find('task-journal').press(' ');
    expect(viewName(driver)).toBe('list');
    expect(pendingKeys(driver)).toEqual(['feature:task-journal']);
    const text = flat(driver.press('s').wholeText());
    expect(text).toContain('Still missing:');
    expect(text).not.toContain('turned on in this save');
  });

  it('a switch that the shell holds on counts as on for a conflict, so the pair warns when its partner turns on', () => {
    const model = patchedModel({
      'pr-flow': { state: 'on', source: 'shell', held: 'The shell sets it; change it there.' },
      'auto-merge': { state: 'off', source: 'default' },
    });
    const driver = new Driver(model, NORMAL, BUNDLE_CATALOG).find('auto-merge').press(' ', 's');
    expect(viewName(driver)).toBe('confirm');
    expect(driver.wholeText()).toContain("Get in each other's way");
    expect(driver.wholeText()).toContain('Both merge the same pull request.');
  });

  it('a bundle plan leaves a core switch that the shell holds to the steps by hand, and adds no change for it', () => {
    const model = patchedModel({ 'chat-core': { state: 'off', source: 'shell', held: 'The shell sets it; change it there.' } });
    const driver = cursorToBundle(new Driver(model, NORMAL, BUNDLE_CATALOG), 'chat').press(' ', ' ', 'enter', 's');
    expect(pendingKeys(driver)).not.toContain('feature:chat-core');
    expect(flat(driver.wholeText())).toContain('Chat core: The shell sets it; change it there.');
  });

  it('a switch that the shell and settings.json set to the same value takes the change, and says the shell may win', () => {
    const config = mkdtempSync(join(tmpdir(), 'omc-features-screen-config-'));
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
    try {
      writeFileSync(join(config, 'settings.json'), JSON.stringify({ env: { OMC_TASK_LIST: '1' } }));
      const model = loadPanelWith({ ...defaultDeps(), env: { HOME: home, CLAUDE_CONFIG_DIR: config, OMC_TASK_LIST: '1' }, home, cwd: home });
      const driver = new Driver(model, NORMAL).find('task-list').press(' ', 's');
      expect(viewName(driver)).toBe('confirm');
      expect(flat(driver.wholeText())).toContain('If your shell profile exports this value, it wins over what is saved here.');
      expect(pendingKeys(driver)).toEqual(['feature:task-list']);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
      rmSync(config, { recursive: true, force: true });
    }
  });

  it('a manual switch that the project file holds names the instruction for it, not an omc command that cannot write it', () => {
    const project = mkdtempSync(join(tmpdir(), 'omc-features-screen-manual-'));
    try {
      mkdirSync(join(project, '.claude'));
      writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_BASH_INTERCEPT: 'cat' } }));
      const model = loadPanelWith({ ...defaultDeps(), env: { HOME: project, CLAUDE_CONFIG_DIR: join(project, 'user-claude') }, home: project, cwd: project });
      const driver = new Driver(model, NORMAL).find('bash-intercept').press(' ');
      expect(pendingKeys(driver)).toEqual([]);
      expect(driver.state.message).toContain('.claude/settings.json sets it; change it there.');
      expect(driver.state.message).toContain('Set OMC_BASH_INTERCEPT to a comma list of rules');
      expect(driver.state.message).not.toContain('omc features');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('a security switch that the shell forces on by OMC_SECURITY=strict takes no change, and names OMC_SECURITY', () => {
    const driver = new Driver(panelWith({ OMC_SECURITY: 'strict' }), NORMAL).find('security-restrict-tool-paths').press(' ');
    expect(pendingKeys(driver)).toEqual([]);
    expect(driver.state.message).toBe('OMC_SECURITY=strict in the shell forces this on; change OMC_SECURITY there. A change here would do nothing.');
  });

  it('a security switch that a project file forces on by OMC_SECURITY=strict takes no change, and no omc command is offered for it', () => {
    const project = mkdtempSync(join(tmpdir(), 'omc-features-screen-strict-'));
    try {
      mkdirSync(join(project, '.claude'));
      writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env: { OMC_SECURITY: 'strict' } }));
      const model = loadPanelWith({ ...defaultDeps(), env: { HOME: project, CLAUDE_CONFIG_DIR: join(project, 'user-claude') }, home: project, cwd: project });
      const driver = new Driver(model, NORMAL).find('security-restrict-tool-paths').press(' ');
      expect(pendingKeys(driver)).toEqual([]);
      expect(driver.state.message).toBe('OMC_SECURITY=strict in .claude/settings.json forces this on; change OMC_SECURITY there. A change here would do nothing.');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('a route that another route holds on names who holds it, when the choice refuses the change', () => {
    const model = patchedModel({
      'pr-flow': { state: 'on', source: 'shell', held: 'The shell sets it; change it there.' },
      'auto-merge': { state: 'off', source: 'default' },
    });
    const rival = model.features.find((feature) => feature.id === 'pr-flow')?.title;
    const driver = cursorToBundle(new Driver(model, NORMAL, BUNDLE_CATALOG), 'solo-one', 'area').press('enter');
    for (let step = 0; step < 40 && !driver.lines().some((line) => line.startsWith(' › ') && /auto[- ]merge/i.test(line)); step += 1) driver.press('down');
    driver.press(' ');
    expect(pendingKeys(driver)).toEqual([]);
    expect(driver.state.message).toBe(`Turn off ${rival} first; only one of these can be on. The shell sets it; change it there.`);
  });

  it('a strict mode that settings.json sets, and a waiting change that turns security off: the save comes first', () => {
    const config = mkdtempSync(join(tmpdir(), 'omc-features-screen-strict-user-'));
    try {
      writeFileSync(join(config, 'settings.json'), JSON.stringify({ env: { OMC_SECURITY: 'strict' } }));
      process.env.CLAUDE_CONFIG_DIR = config;
      const model = loadPanelWith({ ...defaultDeps(), env: { HOME: config, CLAUDE_CONFIG_DIR: config }, home: config, cwd: config });
      const driver = new Driver(model, NORMAL).find('security').press(' ').find('security-restrict-tool-paths').press(' ');
      expect(pendingKeys(driver)).toEqual(['feature:security']);
      expect(driver.state.message).toBe('Save the change that turns security off first, then change this switch.');
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
      rmSync(config, { recursive: true, force: true });
    }
  });

  it('the same strict mode without a waiting change still says that settings.json decides it, and names OMC_SECURITY', () => {
    const config = mkdtempSync(join(tmpdir(), 'omc-features-screen-strict-plain-'));
    try {
      writeFileSync(join(config, 'settings.json'), JSON.stringify({ env: { OMC_SECURITY: 'strict' } }));
      process.env.CLAUDE_CONFIG_DIR = config;
      const model = loadPanelWith({ ...defaultDeps(), env: { HOME: config, CLAUDE_CONFIG_DIR: config }, home: config, cwd: config });
      const driver = new Driver(model, NORMAL).find('security-restrict-tool-paths').press(' ');
      expect(pendingKeys(driver)).toEqual([]);
      expect(driver.state.message).toBe('OMC_SECURITY=strict in settings.json forces this on; change OMC_SECURITY there. A change here would do nothing.');
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
      rmSync(config, { recursive: true, force: true });
    }
  });
});

