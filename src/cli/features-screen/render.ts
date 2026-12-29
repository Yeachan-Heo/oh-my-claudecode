/**
 * Draws the `omc features` screen: a state and a size give the lines of one frame. Nothing here writes to the terminal.
 *
 * Every state has a sign and a word, so it reads the same without colour. A frame leaves the last column free: a character there
 * makes some terminals wrap the line or lose the character.
 */

import { Chalk } from 'chalk';
import { conflictsAfter } from '../../features/feature-panel/bundle-plan.js';
import type { ChangeResult, Effect, EffectKind, FeatureView, Finding, PanelModel, SwitchView } from '../../features/feature-panel/types.js';
import { padToWidth, sliceByWidth, stringWidth, stripAnsi, truncateToWidth } from '../../utils/string-width.js';
import {
  aboutOfBundle,
  boardOf,
  bundleRowsOf,
  homeRows,
  isSelectableBundle,
  isSelectableHome,
  pickRows,
  selectableAt,
  waitingOf,
  type About,
  type BundleRow,
} from './rows.js';
import {
  changeText,
  controlsOf,
  EFFECT_ORDER,
  EFFECT_TEXT,
  effectsOf,
  effectsWhen,
  featureById,
  featuresIn,
  listItems,
  modeText,
  modelNow,
  needsCheck,
  openConditions,
  pendingChanges,
  plural,
  SOURCE_TEXT,
  stateWord,
  pendingAsChanges,
  type Control,
  type Layout,
  type LogEntry,
  type PendingChange,
  type ReadingView,
  type Scope,
  type ScreenState,
  type View,
} from './state.js';

export interface Size {
  columns: number;
  rows: number;
}

export interface Frame {
  /** One text per terminal row. */
  lines: string[];
  layout: Layout;
}

const MIN_COLUMNS = 40;
const MIN_ROWS = 10;
/** Below this many columns there are no descriptions and the states use short words. */
const WIDE = 60;
/** Below this many rows the rule under the title is dropped, then the description of the selected feature. */
const RULE_ROWS = 14;
const ABOUT_ROWS = 16;

// ---- lines

type Tone = 'dim' | 'strong' | 'good' | 'warn' | 'bad' | 'accent';
type Span = string | readonly [text: string, ...tones: Tone[]];
type Line = readonly Span[];

/** One line of plain text: no escape sequence, control character or bidirectional mark reaches the terminal. */
function clean(text: string): string {
  return stripAnsi(text).replace(/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/gu, ' ');
}

function textOf(span: Span): string {
  return clean(typeof span === 'string' ? span : span[0]);
}

function widthOf(line: Line): number {
  return line.reduce((sum, span) => sum + stringWidth(textOf(span)), 0);
}

/** Turns a line into text of at most `width` columns. The text is cut first and coloured after, so a cut never leaves a colour open. */
function painter(color: boolean): (line: Line, width: number) => string {
  const chalk = new Chalk({ level: color ? 1 : 0 });
  const tones: Record<Tone, (text: string) => string> = {
    dim: chalk.dim,
    strong: chalk.bold,
    good: chalk.green,
    warn: chalk.yellow,
    bad: chalk.red,
    accent: chalk.cyan,
  };
  return (line, width) => {
    let left = width;
    let out = '';
    for (const span of line) {
      if (left <= 0) break;
      const text = truncateToWidth(textOf(span), left, '…');
      left -= stringWidth(text);
      const spanTones = typeof span === 'string' ? [] : (span.slice(1) as Tone[]);
      out += spanTones.reduce((painted, tone) => tones[tone](painted), text);
      if (text !== textOf(span)) break;
    }
    return out;
  };
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of clean(text).split(' ').filter((part) => part !== '')) {
    const joined = line === '' ? word : `${line} ${word}`;
    if (stringWidth(joined) <= width) {
      line = joined;
      continue;
    }
    if (line !== '') lines.push(line);
    line = word;
    while (stringWidth(line) > width) {
      const head = sliceByWidth(line, 0, width);
      if (head === '') break;
      lines.push(head);
      line = line.slice(head.length);
    }
  }
  if (line !== '' || lines.length === 0) lines.push(line);
  return lines;
}

/** A line with something at its right edge. The left part is cut when both do not fit. */
function bar(left: Line, right: Line, width: number): Line {
  const rightWidth = widthOf(right);
  if (rightWidth === 0) return left;
  const room = width - rightWidth - 2;
  const spans: Span[] = [];
  let used = 0;
  for (const span of left) {
    const text = truncateToWidth(textOf(span), Math.max(0, room - used), '…');
    used += stringWidth(text);
    spans.push(typeof span === 'string' ? text : [text, ...(span.slice(1) as Tone[])]);
  }
  return [...spans, ' '.repeat(Math.max(2, width - used - rightWidth)), ...right];
}

/** The lines of a view that scrolls. */
class Page {
  readonly lines: Line[] = [];
  readonly anchors: number[] = [];

  constructor(readonly width: number) {}

  get wide(): boolean {
    return this.width >= WIDE - 1;
  }

  /** The next line is a switch or a menu option. */
  anchor(): void {
    this.anchors.push(this.lines.length);
  }

  line(...spans: Span[]): void {
    this.lines.push(spans);
  }

  blank(): void {
    if (this.lines.length > 0) this.lines.push([]);
  }

  /** Wrapped text at `indent`. `lead` stands in front of the first line, or above it when it is too wide. */
  text(text: string, indent: number, lead: Line = [], ...tones: Tone[]): void {
    const wrapped = wrap(text, Math.max(8, this.width - indent));
    const leadWidth = widthOf(lead);
    if (leadWidth > indent) {
      this.lines.push(lead);
      for (const part of wrapped) this.lines.push([' '.repeat(indent), [part, ...tones]]);
      return;
    }
    wrapped.forEach((part, index) => {
      const front: Line = index === 0 ? [...lead, ' '.repeat(indent - leadWidth)] : [' '.repeat(indent)];
      this.lines.push([...front, [part, ...tones]]);
    });
  }
}

// ---- words and signs

interface Look {
  sign: string;
  word: string;
  /** For a narrow terminal. */
  short: string;
  tones: Tone[];
}

const LOOKS = {
  on: { sign: '●', word: 'on', short: 'on', tones: ['good'] },
  check: { sign: '!', word: 'check setup', short: 'check', tones: ['warn'] },
  off: { sign: '○', word: 'off', short: 'off', tones: ['dim'] },
  depends: { sign: '◐', word: 'depends', short: 'depends', tones: [] },
  custom: { sign: '◆', word: 'set, custom', short: 'set', tones: ['accent'] },
} satisfies Record<string, Look>;

/** How a switch looks. A feature that is on but lacks something never gets the look of one that works. */
function lookOf(control: Pick<Control, 'view' | 'feature' | 'isOption'>): Look {
  const { view } = control;
  if (view.state === 'on' && !control.isOption && needsCheck(control.feature)) return LOOKS.check;
  return { ...LOOKS[view.state], word: stateWord(view) };
}

const PENDING_WORD = { on: 'turn on', off: 'turn off', reset: 'to default' } as const;

function pendingLook(change: PendingChange): Look {
  return { sign: '*', word: PENDING_WORD[change.to], short: change.to, tones: ['accent', 'strong'] };
}

const STATE_WIDTH = 15;
const SHORT_STATE_WIDTH = 10;

/** The sign and the word of a switch, or of the change that waits for it. */
function stateCell(state: ScreenState, control: Control, wide: boolean): Span {
  const change = state.pending.get(control.key);
  const look = change === undefined ? lookOf(control) : pendingLook(change);
  const width = wide ? STATE_WIDTH : SHORT_STATE_WIDTH;
  const text = truncateToWidth(`${look.sign} ${wide ? look.word : look.short}`, width - 1, '…');
  return [padToWidth(text, width), ...look.tones];
}

const EFFECT_TONES: Record<EffectKind, Tone[]> = {
  'costs-money': ['warn'],
  'sends-data': ['warn'],
  'removes-protection': ['warn'],
  blocks: ['warn'],
  'git-or-github': ['warn'],
  'writes-files': [],
  'runs-program': [],
  'less-context': [],
};

function kindsText(effects: readonly Effect[]): string {
  const kinds = EFFECT_ORDER.filter((kind) => effects.some((effect) => effect.kind === kind));
  return kinds.length === 0 ? 'no side effects' : kinds.map((kind) => EFFECT_TEXT[kind]).join(' · ');
}

const APPLIES_TEXT: Record<FeatureView['appliesAfter'], string> = {
  restart: 'after you restart Claude Code',
  'next-command': 'with the next omc command',
  now: 'at once',
};

function pointer(selected: boolean): Span {
  return selected ? ['› ', 'accent', 'strong'] : '  ';
}

function titleSpan(text: string, selected: boolean): Span {
  return selected ? [text, 'strong'] : text;
}

// ---- lists

interface Body {
  lines: Line[];
  layout: Omit<Layout, 'fits'>;
  /** Shown at the right end of the title. */
  position: string;
}

/** The part of a list around its cursor. The cursor keeps to the middle, so there is always something to see on both sides. */
function listBody(rows: Line[], cursorLine: number, height: number, position: string): Body {
  const start = Math.max(0, Math.min(cursorLine - Math.floor(height / 2), rows.length - height));
  return { lines: rows.slice(start, start + height), layout: { page: height, maxScroll: 0, anchors: [] }, position };
}

function scopeTitle(model: PanelModel, scope: Scope): string {
  switch (scope.kind) {
    case 'on':
      return 'On now';
    case 'check':
      return 'On, but check the setup';
    case 'search':
      return `Search: ${scope.query}`;
    case 'group':
      return model.groups.find((group) => group.id === scope.id)?.title ?? scope.id;
  }
}

/** The longest title of a feature, and of a group plus one space. */
const TITLE_WIDTH = 40;
const NAME_WIDTH = 27;

/** The state word of a bundle: the same signs as the switches, with `partly` and `by hand` for the bundle's own states. */
const BUNDLE_LOOKS: Record<BundleView['state'], Look> = {
  on: { sign: '●', word: 'on', short: 'on', tones: ['good'] },
  setup: { sign: '!', word: 'check setup', short: 'check', tones: ['warn'] },
  partly: { sign: '◑', word: 'partly', short: 'partly', tones: [] },
  off: { sign: '○', word: 'off', short: 'off', tones: ['dim'] },
  hand: { sign: '□', word: 'by hand', short: 'hand', tones: ['dim'] },
};

/** One line of a bundle in a list: its state (or `*` while its changes wait), its title, and its counter. */
function bundleLine(state: ScreenState, view: BundleView, selected: boolean, width: number): Line {
  const wide = width >= WIDE - 1;
  const look = BUNDLE_LOOKS[view.state];
  const waiting = waitingOf(state, view.id);
  const sign = waiting === undefined ? look.sign : '*';
  const word = view.state === 'partly' ? `partly ${view.places.on} of ${view.places.total}` : look.word;
  const counter =
    view.counter === undefined ? '' : `${view.counter.on} of ${view.counter.total} ${view.counter.kind === 'parts' ? 'parts' : 'add-ons'}`;
  const title = padToWidth(view.title, wide ? TITLE_WIDTH + 2 : NAME_WIDTH);
  return [
    pointer(selected),
    [padToWidth(`${sign} ${wide ? word : look.short}`, wide ? STATE_WIDTH : SHORT_STATE_WIDTH), ...look.tones],
    titleSpan(title, selected),
    ...(wide ? [[counter, 'dim' as const]] : []),
  ];
}

/** The home list: the two shortcuts, the starter section, then each area with its bundles. `top` is the first row on the screen. */
function homeBody(state: ScreenState, view: Extract<View, { name: 'groups' }>, width: number, height: number): Body {
  const rows = homeRows(state);
  const at = selectableAt(rows, view.cursor, isSelectableHome);
  const lines = rows.map((row, index): Line => homeLine(state, row, index === at, width));
  return { lines: lines.slice(view.top, view.top + height), layout: { page: height, maxScroll: Math.max(0, lines.length - height), anchors: [] }, position: '' };
}

function homeLine(state: ScreenState, row: HomeRow, selected: boolean, width: number): Line {
  const wide = width >= WIDE - 1;
  switch (row.kind) {
    case 'gap':
      return [];
    case 'scope': {
      const look = row.scope === 'on' ? LOOKS.on : LOOKS.check;
      const tones: Tone[] = row.count === 0 ? ['dim'] : look.tones;
      return [pointer(selected), [`${look.sign} `, ...tones], titleSpan(padToWidth(row.title, NAME_WIDTH - 2), selected), [String(row.count).padStart(3), ...tones]];
    }
    case 'starter':
      return ['  ', [row.title, 'strong']];
    case 'area': {
      const count = wide ? `${String(row.on).padStart(3)} of ${String(row.total).padEnd(2)} on  ›` : `${String(row.on).padStart(3)}/${row.total}`;
      return [pointer(selected), titleSpan(padToWidth(row.title, NAME_WIDTH), selected), [count, ...(row.on === 0 ? (['dim'] as const) : [])]];
    }
    case 'bundle':
      return bundleLine(state, row.bundle, selected, width);
  }
}

/** The bundle view: a line for the about row, the headings, each switch of the bundle and each `more`. */
function bundleBody(state: ScreenState, view: Extract<View, { name: 'bundle' }>, width: number, height: number): Body {
  const rows = bundleRowsOf(state, view.id, view.expanded);
  const at = selectableAt(rows, view.cursor, isSelectableBundle);
  const lines = rows.map((row, index): Line => bundleRowLine(state, row, index === at, width));
  return {
    lines: lines.slice(view.top, view.top + height),
    layout: { page: height, maxScroll: Math.max(0, lines.length - height), anchors: [] },
    position: '',
  };
}

function bundleRowLine(state: ScreenState, row: BundleRow, selected: boolean, width: number): Line {
  switch (row.kind) {
    case 'about':
      return ['  ', [`About this bundle${row.skills.length === 0 ? '' : `   Used with: ${row.skills.map((skill) => `/${skill}`).join(', ')}`}`, selected ? 'strong' : 'dim']];
    case 'heading':
      return ['  ', [row.text, 'strong']];
    case 'member': {
      const { control } = row;
      const wide = width >= WIDE - 1;
      return [pointer(selected), stateCell(state, control, wide), titleSpan(control.title, selected)];
    }
    case 'more':
      return [pointer(selected), [`    ${row.hidden} more`, ...(selected ? (['strong'] as const) : (['dim'] as const))]];
  }
}

/** The pick view: the routes that a question offers, ready ones first, then the ones that need setup. */
function pickBody(state: ScreenState, view: Extract<View, { name: 'pick' }>, height: number): Body {
  const rows = pickRows(state);
  const lines: Line[] = [];
  lines.push(['  ', [view.question.pick === 'one' ? 'Pick one.' : 'Pick at least one.', 'dim']], []);
  let cursorLine = 0;
  let heading = '';
  rows.forEach((row, index) => {
    const next = row.ready ? 'Ready to use' : 'Needs setup first';
    if (next !== heading) {
      heading = next;
      lines.push([], ['  ', [next, 'strong']]);
    }
    if (index === view.cursor) cursorLine = lines.length;
    const mark = view.question.pick === 'one' ? (row.picked ? '(x)' : '( )') : row.picked ? '[x]' : '[ ]';
    const missing = row.missing === undefined ? '' : `  ${row.missing}`;
    lines.push([pointer(index === view.cursor), [`${mark} ${row.title}`, ...(row.picked ? (['strong'] as const) : [])], ['  ' + missing, 'dim']]);
  });
  return listBody(lines, cursorLine, height, `${view.picked.length} picked`);
}

/** The description of a bundle, read like a page: what it does, when it helps, what it needs and what is still open. */
function bundleDetailsPage(page: Page, state: ScreenState, id: string): void {
  const bundle = boardOf(state).views.get(id);
  const about: About | undefined = aboutOfBundle(state, id);
  if (bundle === undefined || about === undefined) {
    page.text('This bundle is not in the list any more.', 2);
    return;
  }
  page.text(about.body, 2);
  for (const [label, text] of [
    ['When it helps', about.when],
    ['After it is on', about.after],
    ['You need', about.need],
  ] as const) {
    if (text === undefined) continue;
    page.blank();
    page.line('  ', [label, 'strong']);
    page.text(text, 4);
  }
  page.blank();
  page.line('  ', [bundle.state === 'on' ? 'Now' : 'State', 'strong']);
  page.text(`${BUNDLE_LOOKS[bundle.state].word}${bundle.notes.length === 0 ? '' : `; ${bundle.notes.join('; ')}`}`, 4);
  if (about.last !== '') {
    page.blank();
    page.text(about.last, 2, [], about.lastTone);
  }
}

function featuresBody(state: ScreenState, view: Extract<View, { name: 'list' }>, width: number, height: number): Body {
  const items = listItems(state, view);
  const wide = width >= WIDE - 1;
  if (items.length === 0) {
    const empty =
      view.scope.kind === 'search' && view.scope.query.trim() === ''
        ? 'Type a word: a name, a variable or what it does.'
        : view.scope.kind === 'search'
          ? 'Nothing matches. Try another word.'
          : 'Nothing here.';
    return listBody(wrap(empty, width - 2).map((text): Line => ['  ', [text, 'dim']]), 0, height, '');
  }
  const groupTitle = new Map(state.model.groups.map((group) => [group.id, group.title]));
  const { views, homes } = boardOf(state);
  const rows = items.map((item, index): Line => {
    const selected = index === view.cursor;
    if (item.kind === 'bundle') {
      const bundle = views.get(item.id);
      return bundle === undefined ? [] : [...bundleLine(state, bundle, selected, width), ['  bundle', 'dim']];
    }
    const { feature } = item;
    const [control] = controlsOf(feature);
    const row: Span[] = [pointer(selected), stateCell(state, control, wide)];
    const room = width - 2 - STATE_WIDTH - TITLE_WIDTH - 2;
    if (view.scope.kind === 'group' || room < 12) return [...row, titleSpan(feature.title, selected)];
    // In a search the column says where the feature lives: the bundle that lists it, or 'single feature'.
    const where = view.scope.kind === 'search' ? (homes.get(feature.id) ?? 'single feature') : (groupTitle.get(feature.group) ?? '');
    return [...row, titleSpan(padToWidth(feature.title, TITLE_WIDTH + 2), selected), [where, 'dim']];
  });
  return listBody(rows, view.cursor, height, `${view.cursor + 1} of ${items.length}`);
}

/** Two lines of description and one line about what matters next: what is missing, or what a change would do. */
function aboutLines(state: ScreenState, feature: FeatureView, width: number): Line[] {
  const summary = wrap(feature.summary, width - 2);
  const lines: Line[] = [0, 1].map((index) => (summary[index] === undefined ? [] : ['  ', summary[index]]));
  const change = state.pending.get(`feature:${feature.id}`);
  if (change !== undefined) {
    const { word } = lookOf({ view: feature, feature, isOption: false });
    lines.push(['  ', [`* ${word} → ${changeText(change)}`, 'accent'], `: ${kindsText(effectsOf(change))}`]);
  } else if (needsCheck(feature)) {
    const more = feature.missing.length > 1 ? ` (+${feature.missing.length - 1} more)` : '';
    lines.push(['  ', [`! ${feature.missing[0]}${more}`, 'warn']]);
  } else if (!feature.canToggle) {
    lines.push(['  ', ['Set by hand; Enter shows how.', 'dim']]);
  } else if (feature.state === 'on') {
    const off = effectsWhen(feature, 'off');
    const text = off.length === 0 ? `While it is on: ${kindsText(effectsWhen(feature, 'on'))}` : `Turning it off: ${kindsText(off)}`;
    lines.push(['  ', [text, 'dim']]);
  } else {
    lines.push(['  ', [`Turning it on: ${kindsText(effectsWhen(feature, 'on'))}`, 'dim']]);
  }
  return lines;
}

// ---- pages

function effectLines(page: Page, effects: readonly Effect[], indent: number): void {
  for (const effect of effects) {
    const text = effect.mode === undefined ? effect.text : `Mode ${effect.mode}: ${effect.text}`;
    const label: Line = [' '.repeat(indent), [EFFECT_TEXT[effect.kind], ...EFFECT_TONES[effect.kind]]];
    page.text(text, page.wide ? indent + 20 : indent + 2, label);
  }
}

/** Facts about a switch that its state word does not say. */
function switchFacts(page: Page, view: SwitchView, indent: number, field: (name: string) => Line): void {
  if (view.source !== 'default') page.text(SOURCE_TEXT[view.source], indent, field('Set in'));
  const { whenUnset } = view;
  page.text(whenUnset.state === 'depends' ? `depends. ${whenUnset.note}` : whenUnset.state, indent, field('Default'));
  if (view.note !== undefined) page.text(view.note, indent, field('Note'));
  if (!view.canToggle && view.howTo !== undefined) page.text(view.howTo, indent, field('By hand'));
  (view.modes ?? []).forEach((mode, index) => page.text(modeText(mode), indent, field(index === 0 ? 'Modes' : '')));
}

function detailsPage(page: Page, state: ScreenState, view: Extract<View, { name: 'details' }>): void {
  const feature = featureById(state.model, view.id);
  if (feature === undefined) {
    page.text('This feature is not in the list any more.', 2);
    return;
  }
  const [own, ...options] = controlsOf(feature);
  const indent = page.wide ? 17 : 11;
  const field = (name: string): Line => ['  ', [name, 'dim']];
  const heading = (text: string): void => {
    page.blank();
    page.line('  ', [text, 'strong']);
  };

  page.text(feature.summary, 2);
  page.blank();
  page.anchor();
  page.line(pointer(view.cursor === 0), [padToWidth('State', indent - 2), 'dim'], stateCell(state, own, page.wide));
  switchFacts(page, feature, indent, field);
  page.text(`A change works ${APPLIES_TEXT[feature.appliesAfter]}.`, indent, field('Works'));

  if (feature.missing.length > 0) {
    heading(feature.state === 'on' ? 'On, but these are missing or not checked' : 'Missing or not checked');
    for (const text of feature.missing) page.text(text, 4, ['  ', ['!', 'warn']]);
  }
  for (const when of ['on', 'off'] as const) {
    const effects = effectsWhen(feature, when);
    if (when === 'off' && effects.length === 0) continue;
    heading(when === 'on' ? 'When it is on' : 'When it is off');
    if (effects.length === 0) page.line('  No side effects.');
    effectLines(page, effects, 2);
  }
  if (options.length > 0) heading('Settings');
  options.forEach((option, index) => {
    const selected = view.cursor === index + 1;
    const left = page.wide ? STATE_WIDTH + 2 : SHORT_STATE_WIDTH + 2;
    page.anchor();
    page.line(pointer(selected), stateCell(state, option, page.wide), titleSpan(option.title, selected));
    if (option.summary !== '' && page.wide) page.text(option.summary, left, [], 'dim');
    if (option.view.note !== undefined) page.text(option.view.note, left);
    if (!option.view.canToggle && option.view.howTo !== undefined) page.text(option.view.howTo, left);
    if (option.view.effects.length > 0) page.text(kindsText(option.view.effects), left, [], 'dim');
  });
  const values = feature.settings.filter((setting) => setting.control === undefined);
  if (values.length > 0) heading('Values you set in settings.json or in the shell');
  for (const value of values) {
    page.text(value.name, page.wide ? indent : 13, ['  ', value.isSet ? '◆ set' : ['○ not set', 'dim']]);
  }
  page.blank();
  page.text(feature.searchNames.includes(feature.id) ? feature.searchNames.slice(0, 2).join(', ') : feature.id, indent, field('Name'));
  page.text(feature.docs, indent, field('Docs'));
}

/** What the bundle plans leave to the user: the conflicts after the save, what to do by hand, and what stays as it is. */
function planSections(page: Page, state: ScreenState): void {
  const warnings = conflictsAfter(state.model, state.catalog, pendingAsChanges(state));
  if (warnings.length > 0) {
    page.blank();
    page.line('  ', ['Get in each other\'s way', 'strong']);
    for (const warning of warnings) page.text(warning.text, 4, ['  ', ['!', 'warn']]);
  }
  const plans = [...state.plans.values()];
  const byHand = plans.flatMap((plan) => plan.byHand);
  if (byHand.length > 0) {
    page.blank();
    page.line('  ', ['Do this by hand', 'strong']);
    for (const item of byHand) page.text(`${item.title}: ${item.howTo}`, 4);
  }
  const left = plans.flatMap((plan) => plan.left);
  if (left.length > 0) {
    page.blank();
    page.line('  ', ['Left as they are', 'strong']);
    for (const item of left) page.text(`${item.title}: ${item.text}`, 4, [], 'dim');
  }
}

function confirmPage(page: Page, state: ScreenState): void {
  const changes = pendingChanges(state);
  page.text(kindsText(changes.flatMap(effectsOf)), 12, ['  ', ['Together', 'dim']]);
  for (const change of changes) {
    const { control } = change;
    const { word } = lookOf(control);
    const title = control.isOption ? `${control.feature.title}: ${control.title}` : control.title;
    page.blank();
    page.lines.push(bar(['  ', [title, 'strong']], [`${word} → `, [changeText(change), 'accent', 'strong']], page.width));
    if (change.force) page.text('Replaces a value the panel does not know. It cannot be brought back here.', 6, ['    ', ['!', 'warn']]);
    const effects = effectsOf(change);
    if (effects.length === 0) page.line('    no side effects');
    effectLines(page, effects, 4);
    for (const { text, metBy, warning } of openConditions(state, change)) {
      if (warning) page.text(text, 6, ['    ', ['!', 'warn']]);
      else if (metBy === undefined) page.text(`Still missing: ${text}`, 6, ['    ', ['!', 'warn']]);
      else page.text(`Needs ${metBy}: turned on in this save.`, 6, ['    ', ['✓', 'good']]);
    }
    const { whenUnset } = control.view;
    if (change.to === 'reset' && whenUnset.state === 'depends') page.text(`Default: ${whenUnset.note}`, 4, [], 'dim');
    if (control.view.note !== undefined) page.text(`Note: ${control.view.note}`, 4, [], 'dim');
    page.text(`Works ${APPLIES_TEXT[control.feature.appliesAfter]}.`, 4, [], 'dim');
  }
  planSections(page, state);
}

const RESULT_LOOKS: Record<ChangeResult['status'], { sign: string; word: string; tone: Tone }> = {
  changed: { sign: '✓', word: 'saved', tone: 'good' },
  unchanged: { sign: '=', word: 'no change', tone: 'dim' },
  refused: { sign: '!', word: 'refused', tone: 'warn' },
  failed: { sign: '✗', word: 'failed', tone: 'bad' },
  skipped: { sign: '-', word: 'skipped', tone: 'warn' },
};

function resultLabel(status: ChangeResult['status']): Line {
  const { sign, word, tone } = RESULT_LOOKS[status];
  return ['  ', [padToWidth(`${sign} ${word}`, 13), tone]];
}

function wentThrough(entry: Pick<LogEntry, 'status'>): boolean {
  return entry.status === 'changed' || entry.status === 'unchanged';
}

/** What happened to each change. The ones that did not go through come first. */
function resultLines(page: Page, entries: readonly LogEntry[]): void {
  for (const entry of [...entries.filter((item) => !wentThrough(item)), ...entries.filter(wentThrough)]) {
    page.text(`${entry.title} → ${entry.change}`, 15, resultLabel(entry.status), 'strong');
    if (entry.message !== '') page.text(entry.message, 15, [], ...(wentThrough(entry) ? (['dim'] as const) : []));
    for (const note of entry.notes) page.text(note, 17, [' '.repeat(15), ['!', 'warn']]);
  }
  for (const applies of ['restart', 'next-command'] as const) {
    const count = entries.filter((entry) => entry.status === 'changed' && entry.appliesAfter === applies).length;
    if (count === 0) continue;
    page.blank();
    page.text(`${plural(count, 'saved change')} will work ${APPLIES_TEXT[applies]}.`, 2);
  }
}

/** For example '2 saved, 1 refused'. */
function resultCount(entries: ReadonlyArray<Pick<LogEntry, 'status'>>): string {
  return (Object.keys(RESULT_LOOKS) as Array<ChangeResult['status']>)
    .map((status) => ({ status, count: entries.filter((entry) => entry.status === status).length }))
    .filter(({ count }) => count > 0)
    .map(({ status, count }) => `${count} ${RESULT_LOOKS[status].word}`)
    .join(', ');
}

/** The changes without a result are commands, which run one after another: the first of them is the one that runs now. */
function savingPage(page: Page, view: Extract<View, { name: 'saving' }>): void {
  let working = false;
  for (const change of view.changes) {
    const { control } = change;
    const result = view.results.find((candidate) =>
      'feature' in candidate.target ? `feature:${candidate.target.feature}` === control.key : `option:${candidate.target.option}` === control.key,
    );
    const label: Line =
      result !== undefined ? resultLabel(result.status) : ['  ', [padToWidth(working ? '· waiting' : '… working', 13), working ? 'dim' : 'accent']];
    if (result === undefined) working = true;
    page.text(`${control.title} → ${changeText(change)}`, 15, label);
  }
}

const FINDING_LOOKS: Record<Finding['status'], { sign: string; word: string; tone: Tone }> = {
  ok: { sign: '✓', word: 'ok', tone: 'good' },
  problem: { sign: '!', word: 'problem', tone: 'warn' },
  unknown: { sign: '?', word: 'unknown', tone: 'accent' },
};

function diagnosisPage(page: Page, view: Extract<View, { name: 'diagnosis' }>): void {
  if (view.failed) return page.text('The diagnosis ended with an error. Try it again, or run: omc doctor', 2);
  if (view.findings === undefined) return page.text('Checking…', 2);
  if (view.findings.length === 0) return page.text('Nothing to check.', 2);
  for (const finding of view.findings) {
    const { sign, word, tone } = FINDING_LOOKS[finding.status];
    page.text(finding.message, 13, ['  ', [`${sign} ${word}`, tone]]);
    if (finding.nextStep !== undefined) page.text(`Next: ${finding.nextStep}`, 13, [], 'strong');
  }
}

const KEYS: ReadonlyArray<readonly [key: string, text: string]> = [
  ['↑ ↓ or j k', 'move'],
  ['PgUp PgDn', 'move by a page; Home and End go to the ends'],
  ['Enter', 'open a group, a feature, or the choices of a switch'],
  ['Space', 'change a switch; again takes the change back'],
  ['Tab', 'next group; Shift+Tab goes to the previous one'],
  ['/', 'search titles, names, variables and descriptions'],
  ['d', 'diagnose the feature: why it does not work and what to do'],
  ['s', 'review the waiting changes and save them'],
  ['Esc', 'back'],
  ['q or Ctrl+C', 'quit; asks when changes are not saved'],
];

const LEGEND: ReadonlyArray<readonly [look: Look, text: string]> = [
  [LOOKS.on, 'on, and nothing it needs is known to be missing'],
  [LOOKS.check, 'on, but something is missing or could not be checked'],
  [LOOKS.off, 'off'],
  [LOOKS.depends, 'nothing is set, and the default depends on something else'],
  [LOOKS.custom, 'set to a value the panel does not know and does not show'],
  [{ sign: '*', word: 'turn on', short: 'on', tones: ['accent', 'strong'] }, 'waits for you to save it'],
];

function helpPage(page: Page): void {
  page.line('  ', ['Keys', 'strong']);
  for (const [key, text] of KEYS) page.text(text, 17, ['  ', [key, 'accent']]);
  page.blank();
  page.line('  ', ['States', 'strong']);
  for (const [look, text] of LEGEND) page.text(text, 17, ['  ', [`${look.sign} ${look.word}`, ...look.tones]]);
  page.blank();
  page.text('Nothing is saved until you confirm it. The confirmation lists every effect and everything still missing.', 2);
}

function menuPage(page: Page, view: Extract<View, { name: 'menu' }>): void {
  for (const text of view.text) page.text(text, 2);
  page.blank();
  view.options.forEach((option, index) => {
    const selected = index === view.cursor;
    page.anchor();
    page.text(option.label, 2, [pointer(selected)], ...(selected ? (['strong'] as const) : []));
  });
}

function readingBody(state: ScreenState, view: ReadingView, width: number, height: number): Body {
  const page = new Page(width);
  switch (view.name) {
    case 'details':
      detailsPage(page, state, view);
      break;
    case 'menu':
      menuPage(page, view);
      break;
    case 'confirm':
      confirmPage(page, state);
      break;
    case 'saving':
      savingPage(page, view);
      break;
    case 'results':
      resultLines(page, view.entries);
      planSections(page, state);
      break;
    case 'bundle-details':
      bundleDetailsPage(page, state, view.id);
      break;
    case 'diagnosis':
      diagnosisPage(page, view);
      break;
    case 'help':
      helpPage(page);
      break;
  }
  const { lines, anchors } = page;
  const maxScroll = Math.max(0, lines.length - height);
  const scroll = Math.min(view.scroll, maxScroll);
  const position = maxScroll === 0 ? '' : `lines ${scroll + 1}-${Math.min(scroll + height, lines.length)} of ${lines.length}`;
  return { lines: lines.slice(scroll, scroll + height), layout: { page: height, maxScroll, anchors }, position };
}

// ---- the frame

function titleOf(state: ScreenState, wide: boolean): Line {
  const { view, model } = state;
  const under = (parent: string, title: string): Line => [' ', [wide ? `${parent} › ` : '', 'dim'], [title, 'strong']];
  switch (view.name) {
    case 'groups':
      return [' ', ['OMC features', 'strong']];
    case 'bundle':
      return under('OMC features', boardOf(state).views.get(view.id)?.title ?? view.id);
    case 'bundle-details':
      return under('OMC features', boardOf(state).views.get(view.id)?.title ?? view.id);
    case 'pick':
      return under(boardOf(state).views.get(view.bundle)?.title ?? view.bundle, view.question.title);
    case 'list':
      return view.typing ? [' ', [scopeTitle(model, view.scope), 'strong'], ['_', 'accent']] : under('OMC features', scopeTitle(model, view.scope));
    case 'details': {
      const feature = featureById(model, view.id);
      return feature === undefined ? under('OMC features', view.id) : under(scopeTitle(model, { kind: 'group', id: feature.group }), feature.title);
    }
    case 'menu':
      return [' ', [view.title, 'strong']];
    case 'confirm':
      return [' ', [`Save ${plural(state.pending.size, 'change')}?`, 'strong']];
    case 'saving':
      return [' ', [`Saving: ${view.results.length} of ${view.changes.length} done`, 'strong']];
    case 'results':
      return [' ', [`Results: ${resultCount(view.entries)}`, 'strong']];
    case 'diagnosis':
      return under('Diagnosis', featureById(model, view.id)?.title ?? view.id);
    case 'help':
      return [' ', ['Help', 'strong']];
  }
}

type Hint = readonly [key: string, text: string];

const HELP_HINT: Hint = ['?', 'help'];
const TAB_HINT: Hint = ['Tab', 'next group'];

function hintsOf(state: ScreenState): Hint[] {
  const { view } = state;
  const save: Hint[] = state.pending.size === 0 ? [] : [['s', `save (${state.pending.size})`]];
  switch (view.name) {
    case 'groups':
      return [['Enter', 'open'], ['Space', 'change'], ...save, ['Tab', 'next area'], ['/', 'search'], ['q', 'quit'], HELP_HINT];
    case 'bundle':
      return [['Space', 'change'], ['a', 'whole bundle'], ...save, ['Enter', 'details'], ['Esc', 'back'], HELP_HINT];
    case 'bundle-details':
      return [['Esc', 'back'], ['q', 'quit'], HELP_HINT];
    case 'pick':
      return [['Space', 'pick'], ['Enter', 'go on'], ['/', 'filter'], ['Esc', 'back'], HELP_HINT];
    case 'list':
      if (view.typing) return [['Enter', 'done'], ['↑↓', 'move'], ['Esc', 'back']];
      return [['Space', 'change'], ...save, ['Enter', 'details'],['/', 'search'], ['Esc', 'back'], ...(view.scope.kind === 'group' ? [TAB_HINT] : []), HELP_HINT];
    case 'details':
      return [['Space', 'change'], ...save, ['Enter', 'choices'],['d', 'diagnose'], ['Esc', 'back'], HELP_HINT];
    case 'menu':
      return [['Enter', 'choose'], ['↑↓', 'move'], ['Esc', 'back']];
    case 'confirm':
      return [view.read ? ['y', 'save'] : ['PgDn', 'read on'], ['Esc', 'back'], HELP_HINT];
    case 'saving':
      return [['Ctrl+C', 'stop after this step']];
    case 'help':
      return [['Esc', 'back'], ['q', 'quit']];
    default:
      return [['Enter', 'back'], ['q', 'quit'], HELP_HINT];
  }
}

/** The keys of the view. The ones before the last are dropped when they do not fit. */
function footerOf(state: ScreenState, width: number): Line {
  const hints = hintsOf(state);
  const lineOf = (items: Hint[]): Line => items.flatMap(([key, text], index): Span[] => [index === 0 ? ' ' : '   ', [key, 'accent'], [` ${text}`, 'dim']]);
  while (hints.length > 1 && widthOf(lineOf(hints)) > width) hints.splice(-2, 1);
  return lineOf(hints);
}

function statusOf(state: ScreenState, layout: Omit<Layout, 'fits'>): Line {
  const { view, pending } = state;
  if (view.name === 'saving' && view.stopping) return [' ', ['Stopping after the current step.', 'warn']];
  if (state.message !== undefined) return [' ', [state.message, 'warn']];
  if (view.name === 'confirm') {
    const more = layout.maxScroll - view.scroll;
    return view.read ? [' Nothing is saved yet.'] : [' ', [`${plural(more, 'more line')} below; y saves at the end.`, 'warn']];
  }
  if (view.name === 'groups' || view.name === 'list' || view.name === 'details') {
    if (pending.size > 0) return [' ', [`* ${plural(pending.size, 'change')} waiting, not saved yet`, 'accent']];
  }
  return [];
}

function smallFrame(state: ScreenState, size: Size, width: number): Line[] {
  const { view, pending } = state;
  if (view.name === 'saving') return wrap(view.stopping ? 'Stopping after the current step.' : 'Saving…', width).map((text): Line => [text]);
  const texts =
    view.name === 'menu' && view.leaving
      ? [`${plural(pending.size, 'change')} not saved.`, 'y quits without saving, n stays.']
      : [
          `Please make the terminal larger: ${MIN_COLUMNS}x${MIN_ROWS} or more. It is ${size.columns}x${size.rows}.`,
          pending.size === 0 ? 'q quits.' : `${plural(pending.size, 'change')} not saved. q quits.`,
        ];
  return texts.flatMap((text) => wrap(text, width)).map((text): Line => [text]);
}

/** The lines of one frame, exactly `size.rows` of them, and what the state must know about it. */
export function render(state: ScreenState, size: Size, options: { color: boolean }): Frame {
  const width = Math.max(1, size.columns - 1);
  const paint = painter(options.color);
  const finish = (lines: Line[], layout: Layout): Frame => ({
    lines: Array.from({ length: size.rows }, (_, row) => paint(lines[row] ?? [], width)),
    layout,
  });
  if (size.columns < MIN_COLUMNS || size.rows < MIN_ROWS) {
    return finish(smallFrame(state, size, width), { fits: false, page: 1, maxScroll: 0, anchors: [] });
  }

  const { view, model } = state;
  const rule: Line = [[` ${'─'.repeat(width - 1)}`, 'dim']];
  const head: Line[] = size.rows >= RULE_ROWS ? [rule] : [];
  if (model.problem !== undefined) {
    const texts = wrap(`Read only. ${model.problem}`, width - 3).slice(0, size.rows >= RULE_ROWS ? 3 : 1);
    head.push(...texts.map((text, index): Line => [index === 0 ? ' ! ' : '   ', [text, 'warn']]));
  }
  let about: Line[] = [];
  if (view.name === 'list' && size.columns >= WIDE && size.rows >= ABOUT_ROWS) {
    const item = listItems(state, view)[view.cursor];
    about = [rule, ...(item?.kind !== 'feature' ? [[], [], []] : aboutLines(state, item.feature, width))];
  }
  // One line each for the title, the status and the keys.
  const height = size.rows - 3 - head.length - about.length;
  const body =
    view.name === 'groups'
      ? homeBody(state, view, width, height)
      : view.name === 'list'
        ? featuresBody(state, view, width, height)
        : view.name === 'bundle'
          ? bundleBody(state, view, width, height)
          : view.name === 'pick'
            ? pickBody(state, view, height)
            : readingBody(state, view, width, height);
  const lines = [
    bar(titleOf(state, size.columns >= WIDE), body.position === '' ? [] : [[body.position, 'dim']], width),
    ...head,
    ...Array.from({ length: height }, (_, row): Line => body.lines[row] ?? []),
    ...about,
    statusOf(state, body.layout),
    footerOf(state, width),
  ];
  return finish(lines, { fits: true, ...body.layout });
}

/** What the normal screen shows after the features screen is closed. Empty when nothing was tried. */
export function closingLines(state: ScreenState, options: { columns: number; color: boolean }): string[] {
  const { log, pending } = state;
  const page = new Page(Math.max(MIN_COLUMNS, Math.min(options.columns, 100)) - 1);
  if (log.length > 0) {
    page.line(`omc features: ${resultCount(log)}`);
    resultLines(page, log);
  }
  if (pending.size > 0) page.line(`omc features: ${plural(pending.size, 'change')} not saved.`);
  return page.lines.map((line) => painter(options.color)(line, page.width));
}

/** The list as plain text, for a terminal that cannot show the screen. */
export function plainLines(model: PanelModel): string[] {
  const lines = model.problem === undefined ? [] : [clean(model.problem), ''];
  for (const group of model.groups) {
    lines.push(group.title);
    for (const feature of featuresIn(model, { kind: 'group', id: group.id })) {
      const { word } = lookOf({ view: feature, feature, isOption: false });
      lines.push(`  ${clean(word).padEnd(STATE_WIDTH)}${clean(feature.title)} (${feature.id})`);
    }
  }
  return lines;
}
