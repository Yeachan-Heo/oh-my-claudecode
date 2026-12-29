import { describe, expect, it } from 'vitest';
import {
  EFFECT_KINDS,
  type ChangeResult,
  type FeatureView,
  type GroupId,
  type PanelModel,
  type SettingView,
  type SwitchView,
} from '../../../features/feature-panel/types.js';
import { stringWidth, stripAnsi } from '../../../utils/string-width.js';
import { closingLines, plainLines, render, type Size } from '../render.js';
import {
  exitCodeOf,
  initialState,
  openConditions,
  searchFeatures,
  update,
  type Command,
  type KeyName,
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

function feature(id: string, title: string, overrides: Partial<FeatureView> = {}): FeatureView {
  return {
    ...switchView(),
    id,
    title,
    summary: `What ${title} gives you.`,
    group: 'memory',
    missing: [],
    gaps: [],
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
const CUSTOM = feature('custom', 'Custom value', { state: 'custom', source: 'settings' });
const BY_HAND = feature('by-hand', 'Set by hand', { canToggle: false, howTo: 'Run `omc sample init` in your shell.' });
const EMAIL = feature('email', 'Email channel', {
  group: 'messages',
  summary: 'Read letters from a mailbox.',
  missing: ['Turn on channel first.'],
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

const NORMAL: Size = { columns: 80, rows: 24 };
const KEY_NAMES: readonly string[] = ['up', 'down', 'left', 'right', 'page-up', 'page-down', 'home', 'end', 'tab', 'back-tab', 'enter', 'escape', 'backspace', 'interrupt'];

class Driver {
  state: ScreenState;
  readonly commands: Command[] = [];

  constructor(
    model: PanelModel = sample(),
    public size: Size = NORMAL,
  ) {
    this.state = initialState(model);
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
    while (this.state.view.name !== 'groups' && this.state.view.name !== 'list' && this.state.view.scroll < this.state.layout.maxScroll) {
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

describe('features screen: the lists', () => {
  it('starts with the groups, their counters and the number of features to check', () => {
    const driver = new Driver();
    expect(rowOf(driver, 'Memory and knowledge')).toContain('1 of 5  on');
    expect(rowOf(driver, 'Messages and notifications')).toMatch(/1 of 3 .*! 1 to check/);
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
      expect(driver.lines().some((line) => line.startsWith('› ') && line.includes(`number ${String(index).padStart(2, '0')}`))).toBe(true);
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
    driver.press('home', 'down', 'down', 'enter', 's');
    const confirm = driver.wholeText();
    expect(confirm).toContain('depends → on, deny');
    expect(confirm).toContain('Refuses matching calls.');
    expect(confirm).not.toContain('Writes a log.');
    driver.press('y');
    expect(driver.saves()[0].changes).toEqual([{ target: { feature: 'guard' }, to: 'on', mode: 'deny', expected: SECRET }]);
  });

  it('switches a setting of a feature', () => {
    const driver = new Driver().find('recall').press('enter');
    for (let step = 0; step < 40 && !driver.lines().some((line) => line.startsWith('› ') && line.includes('Deep recall')); step += 1) driver.press('down');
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
const NEEDS_LIST = feature('needs-list', 'Needs the stored list', { group: 'messages', missing: ['Turn on list-stored first.'] });
const NEEDS_STORED = feature('needs-stored', 'Needs the stored value', { group: 'messages', missing: ['Turn on stored first.'] });
const NEEDS_SHELL = feature('needs-shell', 'Needs the shell value', { group: 'messages', missing: ['Turn on shellknown first.'] });
const NEEDS_THREE = feature('needs-three', 'Needs three features', {
  group: 'messages',
  missing: ['Turn on stored first.', 'Turn on shellknown first.', 'Turn on channel first.'],
});
const NEEDS_EARLIER = feature('needs-earlier', 'Needs the earlier value', { group: 'messages', missing: ['Turn on stored first.'] });
const withFeatures = (...extra: FeatureView[]): PanelModel => sample({ features: [...sample().features, ...extra] });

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

  it('says when another source wins over what is saved', () => {
    const model = sample({ features: [{ ...RECALL, source: 'shell' }] });
    const text = flat(new Driver(model).find('recall').press(' ', 's').text());
    expect(text).toContain('The shell sets this too');
    expect(text).not.toContain('Still missing');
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
