import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { catalog as REAL_CATALOG } from '../../../features/feature-panel/catalog.js';
import { defaultDeps, loadBundlePanelWith } from '../../../features/feature-panel/panel.js';
import type { BundleEntry, Catalog, FeatureView, PanelModel } from '../../../features/feature-panel/types.js';
import { stringWidth, stripAnsi } from '../../../utils/string-width.js';
import { render, type Size } from '../render.js';
import { aboutOf, bundleRows, homeRows, isSelectableBundle, isSelectableHome } from '../rows.js';
import { initialState, listItems, update, type KeyName, type ScreenState, type View } from '../state.js';
import { fixtureCatalog, fixtureModel } from './bundle-fixture.js';

// How the bundles look: the columns, the description of the row under the cursor, the sizes, and the order of the confirmation.

const KEY_NAMES: readonly string[] = ['up', 'down', 'page-up', 'page-down', 'home', 'end', 'tab', 'enter', 'escape'];
const NORMAL: Size = { columns: 80, rows: 24 };
const SIDE: Size = { columns: 120, rows: 40 };

class Screen {
  state: ScreenState;

  constructor(
    model: PanelModel = fixtureModel(),
    catalog: Catalog = fixtureCatalog(),
    public size: Size = NORMAL,
  ) {
    this.state = initialState(model, catalog);
    this.measure();
  }

  private measure(): void {
    this.state = update(this.state, { type: 'measured', layout: render(this.state, this.size, { color: false }).layout }).state;
  }

  press(...inputs: string[]): this {
    for (const input of inputs) {
      this.state = update(this.state, KEY_NAMES.includes(input) ? { type: 'key', key: input as KeyName } : { type: 'text', text: input }).state;
      this.measure();
    }
    return this;
  }

  /** Puts the cursor of the home list on a bundle. */
  at(id: string): this {
    const cursor = homeRows(this.state)
      .filter(isSelectableHome)
      .findIndex((row) => row.kind === 'bundle' && row.bundle.id === id);
    this.state = { ...this.state, view: { name: 'groups', cursor, top: 0 } };
    this.measure();
    return this;
  }

  /** Puts the cursor of the open bundle on one of its features. */
  on(id: string): this {
    const cursor = bundleRows(this.state)
      .filter(isSelectableBundle)
      .findIndex((row) => row.kind === 'member' && row.control.feature.id === id);
    this.state = { ...this.state, view: { ...(this.state.view as Extract<View, { name: 'bundle' }>), cursor } };
    this.measure();
    return this;
  }

  lines(color = false): string[] {
    return render(this.state, this.size, { color }).lines;
  }

  text(): string {
    return this.lines().join('\n');
  }

  row(title: string): string {
    return this.lines().find((line) => line.includes(title)) ?? '';
  }

  /** The whole page of a view that scrolls. */
  page(): string {
    return render(this.state, { columns: this.size.columns, rows: 400 }, { color: false }).lines.join('\n');
  }
}

const flat = (text: string): string => text.replace(/\s+/g, ' ');

/** The fixture with some features replaced, and with the changes to one bundle. */
function changed(features: Record<string, Partial<FeatureView>>, bundle?: { id: string } & Partial<BundleEntry>): [PanelModel, Catalog] {
  const model = fixtureModel();
  const catalog = fixtureCatalog();
  return [
    { ...model, features: model.features.map((feature) => ({ ...feature, ...features[feature.id] })) },
    { ...catalog, bundles: catalog.bundles.map((entry) => (entry.id === bundle?.id ? { ...entry, ...bundle } : entry)) },
  ];
}

const CHAT_ON = { 'chat-core': { state: 'on', source: 'settings' }, 'route-dc': { state: 'on', source: 'settings' } } as const;

describe('features screen: how a bundle looks in the list', () => {
  it('puts the sign in column 6, the title in column 8, then the state and the counter', () => {
    const row = new Screen().row('Refuse risky file edits');
    expect(row.slice(0, 7)).toBe('     ○ ');
    expect(row.indexOf('Refuse risky')).toBe(7);
    expect(row.indexOf('off')).toBe(48);
    expect(row).toMatch(/0 of 3 parts$/);
    expect(stringWidth(row)).toBe(77);
  });

  it('drops the counter below 78 columns and the state word below 63', () => {
    const row = (columns: number): string => new Screen(fixtureModel(), fixtureCatalog(), { columns, rows: 24 }).row('Refuse risky file edits');
    expect(row(78)).toContain('0 of 3 parts');
    expect(row(77)).not.toContain('parts');
    expect(row(77)).toContain('off');
    expect(row(63)).toContain('off');
    expect(row(62)).not.toContain('off');
    expect(row(62)).toContain('○ Refuse risky file edits');
  });

  it('gives every state its own sign and word', () => {
    const [partly, catalog] = changed({ 'chat-core': CHAT_ON['chat-core'] });
    expect(new Screen(partly, catalog).row('Chat notifications')).toMatch(/◑ Chat notifications +partly 1 of 2/);
    const [on] = changed(CHAT_ON);
    expect(new Screen(on, catalog).row('Chat notifications')).toMatch(/● Chat notifications +on /);
    const gap = 'Set SAMPLE_TOKEN.';
    const [setup] = changed({ ...CHAT_ON, 'chat-core': { ...CHAT_ON['chat-core'], missing: [gap], gaps: [{ kind: 'missing', text: gap }] } });
    const screen = new Screen(setup, catalog).at('chat');
    expect(screen.row('Chat notifications')).toMatch(/! Chat notifications +needs setup/);
    expect(screen.text()).toContain('! Chat core: Set SAMPLE_TOKEN.');
    expect(new Screen().at('session-hand').row('Set by hand')).toMatch(/□ Set by hand +by hand/);
  });

  it('never shows a state that is not saved as one that is', () => {
    const screen = new Screen().at('checks-all').press(' ');
    expect(screen.row('Refuse risky file edits')).toMatch(/› +\* Refuse risky file edits +turn on +0 of 3 parts/);
    screen.press('enter', 'down', ' ', 'escape');
    expect(screen.row('Refuse risky file edits')).toMatch(/\* .* turn on +0 of 3 parts/);
    // A switch changed by hand inside a bundle is shown by its own mark, and the bundle row is marked too when that change moves its numbers.
    const [on, catalog] = changed(CHAT_ON);
    const edited = new Screen(on, catalog).at('chat').press('enter').on('chat-ledger').press(' ');
    expect(edited.row('Chat ledger')).toMatch(/\* /);
    // The add-on that the hand change turns on is not counted in the saved numbers, so the row is marked: its count moves with a change not saved yet.
    expect(edited.press('escape').row('Chat notifications')).toMatch(/\* Chat notifications +edited +0 of 1 add-ons/);
  });

  it('counts the saved parts, and marks a bundle whose count a change by hand moves', () => {
    const screen = new Screen().at('checks-all').press('enter').on('sec-patterns').press(' ', 'escape');
    expect(screen.row('Refuse risky file edits')).toMatch(/\* Refuse risky file edits +turn on +0 of 3 parts/);
  });

  it('in a search, a bundle keeps its word beside its title and its title stays whole in the list at every size from 110 columns', () => {
    for (const size of [{ columns: 110, rows: 20 }, SIDE, NORMAL]) {
      const list = new Screen(fixtureModel(), fixtureCatalog(), size).press('/', 'chat', 'enter').row('Chat notifications').split('│')[0] ?? '';
      expect(list).toContain('bundle');
      expect(list).toContain('Chat notifications');
      expect(list).not.toContain('…');
    }
  });

  it('keeps the note of a member that the last line does not say, and drops only the one that the last line repeats', () => {
    // The member is on in another mode than the bundle uses, and it lacks a value: the last line says the lack, the note says the mode.
    const [model, catalog] = changed({ 'chat-ledger': { state: 'on', source: 'settings', mode: 'shadow', missing: ['Set LEDGER_KEY.'], gaps: [{ kind: 'missing', text: 'Set LEDGER_KEY.' }] } });
    catalog.bundles = catalog.bundles.map((entry) => (entry.id === 'chat' ? { ...entry, addons: entry.addons.map((addon) => ({ ...addon, mode: 'deny' })) } : entry));
    const screen = new Screen(model, catalog).at('chat').press('enter').on('chat-ledger');
    expect(flat(screen.text())).toContain('On, shadow; the bundle uses deny.');
    expect(flat(screen.text())).toContain('! Set LEDGER_KEY.');
  });

  it('keeps a feature’s place in a search beside the feature at the side of the list, which is 58 columns wide', () => {
    const driver = new Screen(fixtureModel(), fixtureCatalog(), SIDE).press('/', 'chat', 'enter');
    expect(driver.row('Chat core').split('│')[0]).toMatch(/Chat notifi/);
    expect(new Screen(fixtureModel(), fixtureCatalog(), { columns: 110, rows: 20 }).press('/', 'chat', 'enter').row('Chat core').split('│')[0]).toMatch(/Chat notifi/);
  });

  it('says in which area the cursor is, and counts the bundles above the areas', () => {
    const screen = new Screen();
    expect(screen.lines()[0]).toMatch(/OMC features +\d+ bundles, 12 areas$/);
    expect(screen.press('tab', 'tab', 'tab').lines()[0]).toMatch(/OMC features › Git and pull requests +area 2 of 12$/);
  });
});

describe('features screen: the description of the row', () => {
  it('stands under the list, and next to it from 110 columns and 20 rows on', () => {
    const below = new Screen().at('chat');
    expect(below.lines()[16]).toContain('rhubarb style');
    expect(below.lines()[17]).toContain('When it helps: When you want to know.');
    const side = new Screen(fixtureModel(), fixtureCatalog(), { columns: 110, rows: 20 }).at('chat');
    const right = side.lines().map((line) => line.slice(59));
    expect(right[2]).toBe('│ Chat notifications');
    expect(right.join('\n')).toContain('│ What it does\n│ Sends messages to a chat, rhubarb style.');
    expect(right.join('\n')).toContain('Turning it on: ');
  });

  it('opens with what is lost without the feature and why it starts on or off', () => {
    const screen = new Screen().at('checks-all').press('enter').on('sec-patterns');
    expect(screen.text()).toContain('Without it: Edits with eval( are not stopped.');
    expect(screen.text()).toContain('Starts on: Also refuses ordinary eval( uses.');
    expect(screen.on('content-rules').text()).toContain('Starts off: Does nothing until rules exist.');
  });

  it('keeps the first words of the description and its last line when little fits', () => {
    const long = 'A sentence that takes a good part of the line. '.repeat(6).trim();
    const [model, catalog] = changed({}, { id: 'chat' });
    const guide = { does: long, when: long, after: long, youNeed: long };
    const guides = { ...catalog.guides, bundles: { chat: guide } };
    for (const size of [NORMAL, { columns: 60, rows: 16 }, { columns: 110, rows: 20 }]) {
      const text = new Screen(model, { ...catalog, guides }, size).at('chat').text();
      expect(text).toContain('A sentence that takes a good part');
      expect(text).toContain('…');
      expect(text).toContain('Turning it on: ');
    }
  });

  it('names the effects that depend on the pick apart from the sure ones', () => {
    const sends = { kind: 'sends-data', when: 'on', text: 'Sends it.' } as const;
    const costs = { kind: 'costs-money', when: 'on', text: 'Costs it.' } as const;
    const [model, catalog] = changed({ 'route-tg': { effects: [sends] }, 'route-dc': { effects: [sends, costs] } });
    expect(new Screen(model, catalog).at('chat').text()).toContain('Turning it on: sends data; your pick may add: costs money');
  });

  it('says next to a member what it lacks, and names three of many features that can meet a need', () => {
    const text = 'Turn on way-1 or way-2 or way-3 or way-4 or way-5 first.';
    const [model, catalog] = changed({
      'chat-ledger': { missing: [text], gaps: [{ kind: 'switch', text, anyOf: ['way-1', 'way-2', 'way-3', 'way-4', 'way-5'] }] },
    });
    const wide = new Screen(model, catalog, { columns: 109, rows: 30 }).at('chat').press('enter').on('chat-ledger');
    expect(wide.row('Chat ledger')).toContain('Turn on one of:');
    expect(flat(wide.text())).toContain('Needs first: Turn on one of: Way 1, Way 2, Way 3 or 2 more.');
    expect(new Screen(model, catalog).at('chat').press('enter').row('Chat ledger')).not.toContain('Turn on');
  });

  it('describes the feature under the cursor of "On now" while other changes wait', () => {
    const screen = new Screen().at('checks-all').press(' ', 'home', 'enter');
    expect(screen.state.view).toMatchObject({ name: 'list', scope: { kind: 'on' } });
    expect(screen.lines().find((line) => line.startsWith(' › '))).toContain('Auto merge');
    expect(aboutOf(screen.state)?.title).toBe('Auto merge');
  });

  it('a need that a waiting switch meets is no "Needs first" in the description of "On now"', () => {
    const text = 'Turn on route dc first.';
    const [model, catalog] = changed({ 'chat-ledger': { state: 'on', source: 'settings', missing: [], gaps: [{ kind: 'switch', text, anyOf: ['route-dc'] }] } });
    const screen = new Screen(model, catalog).at('chat').press('enter').on('route-dc').press(' ', 'escape', 'escape', 'home', 'enter');
    expect(screen.state.view).toMatchObject({ name: 'list', scope: { kind: 'on' } });
    const index = listItems(screen.state, screen.state.view as Extract<View, { name: 'list' }>).findIndex(
      (item) => item.kind === 'feature' && item.feature.id === 'chat-ledger',
    );
    expect(index).toBeGreaterThanOrEqual(0);
    screen.press(...Array.from({ length: index }, () => 'down'));
    expect(aboutOf(screen.state)?.title).toBe('Chat ledger');
    expect(aboutOf(screen.state)?.note).toBeUndefined();
  });

  it('shows real descriptions, not the summaries, with their effects', () => {
    const home = join(tmpdir(), 'omc-features-screen-no-such-home');
    const model = loadBundlePanelWith({ ...defaultDeps(), env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') }, home, cwd: home });
    const { bundles, features } = REAL_CATALOG.guides;
    const screen = new Screen(model, REAL_CATALOG).at('chat-notifications');
    expect(flat(screen.text())).toContain(bundles['chat-notifications']?.does.slice(0, 40));
    expect(screen.text()).toContain('sends data');
    screen.press('enter').on('notify-compaction');
    expect(flat(screen.text())).toContain(features['notify-compaction']?.does.slice(0, 40));
    expect(screen.text()).toContain('Turning it on: sends data');
  });
});

describe('features screen: a long title in a search', () => {
  it('is cut to its column, and the bundle that lists the feature stays on the row', () => {
    const [model, catalog] = changed({ 'chat-ledger': { title: 'A very long title for a feature that goes on and on and on past the column '.repeat(2) } });
    const screen = new Screen(model, catalog).press('/', 'chat-ledger', 'enter');
    const row = screen.row('A very long title');
    expect(row).toContain('…');
    expect(row).toContain('Chat notifications');
    expect(stringWidth(row)).toBeLessThan(NORMAL.columns);
  });
});

describe('features screen: full descriptions', () => {
  it('of a bundle: what turning it on does, how to make it smaller, and what stays off', () => {
    const page = new Screen().at('checks-all').press('enter', 'enter').page();
    expect(page).toMatch(/Used with\n +\/guard/);
    expect(page.indexOf('Turning it on')).toBeGreaterThan(page.indexOf('Used with'));
    expect(page).toContain('To make it smaller');
    expect(page).toContain('- Sec patterns: Edits with eval( are not stopped.');
    expect(page).toMatch(/Stays off, and why\n +- Content rules: Does nothing until rules exist\./);
  });

  it('of a feature: what it gets in the way of, and its place in the bundle', () => {
    const screen = new Screen().at('solo-one').press('enter').on('pr-flow').press('enter');
    expect(screen.state.view.name).toBe('details');
    expect(screen.page()).toContain('Gets in the way of Auto merge: Both merge the same pull request.');
    expect(new Screen().at('checks-all').press('enter').on('gen-guard').press('enter').page()).toMatch(
      /In the bundle: Refuse risky file edits\n +Without it: Generated files can change\./,
    );
  });
});

describe('features screen: the confirmation', () => {
  it('opens with money and protection in blocks of their own, then the changes, and ends with what stays', () => {
    const page = new Screen().at('paid').press(' ', 'down', 'down', 'enter', 's').page();
    const order = ['! Costs money', 'Paid core: Each call is billed.', 'The changes', 'off → on'].map((text) => page.indexOf(text));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(page).toContain('Starts on: It calls a paid model for each summary.');
    const [model, catalog] = changed({ 'gen-guard': { effects: [{ kind: 'removes-protection', when: 'on', text: 'Lets it pass.' }] } });
    expect(new Screen(model, catalog).at('checks-all').press(' ', 'down', 'enter', 's').page()).toMatch(/! Removes protection\n +Gen guard: Lets it pass\./);
  });

  it('warns that a bundle stops working when its core goes off, and not when a part goes off', () => {
    const [model, catalog] = changed({ ...CHAT_ON, 'sec-patterns': { state: 'on' }, 'gen-guard': { state: 'on' } });
    const core = new Screen(model, catalog).at('chat').press('enter').on('chat-core').press(' ');
    expect(core.text()).toContain('* on → off: Chat notifications stops working');
    expect(core.press('s').page()).toContain('! Chat notifications stops working');
    expect(new Screen(model, catalog).at('checks-all').press('enter').on('gen-guard').press(' ', 's').page()).not.toContain('stops working');
  });
});

describe('features screen: sizes of the bundle views', () => {
  const views: Array<[name: string, open: (screen: Screen) => Screen]> = [
    ['home', (screen) => screen.at('multi')],
    ['bundle', (screen) => screen.at('chat').press('enter').on('chat-ledger')],
    ['bundle with changes', (screen) => screen.at('checks-all').press(' ', 'enter', 'down')],
    ['pick', (screen) => screen.at('chat').press(' ', 'down')],
    ['consent', (screen) => screen.at('paid').press(' ')],
    ['steps by hand', (screen) => screen.at('session-hand').press(' ')],
    ['full description', (screen) => screen.at('chat').press('enter', 'enter')],
    ['confirmation', (screen) => screen.at('checks-all').press(' ', 's')],
  ];
  const sizes: Size[] = [SIDE, { columns: 110, rows: 20 }, NORMAL, { columns: 60, rows: 16 }, { columns: 50, rows: 20 }, { columns: 40, rows: 10 }, { columns: 30, rows: 8 }, { columns: 3, rows: 2 }];

  it.each(views)('fits the %s view into every size, says the same with and without colour, and keeps the cursor on the screen', (_name, open) => {
    for (const size of sizes) {
      const screen = open(new Screen(fixtureModel(), fixtureCatalog(), size.columns < 40 ? NORMAL : size));
      screen.size = size;
      const lines = screen.lines();
      expect(lines).toHaveLength(size.rows);
      for (const line of lines) expect(stringWidth(line)).toBeLessThan(size.columns);
      expect(screen.lines(true).map(stripAnsi)).toEqual(lines);
      if (size.columns < 40) continue;
      const { name } = screen.state.view;
      if (name === 'groups' || name === 'bundle' || name === 'pick') expect(lines.filter((line) => line.startsWith(' › '))).toHaveLength(1);
      // The last line of the description is there wherever a description is.
      const last = aboutOf(screen.state)?.last ?? '';
      if (last !== '' && size.columns >= 60) expect(flat(screen.text())).toContain(last.slice(0, 20));
    }
  });
});
