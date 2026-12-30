/**
 * Draws the `omc features` screen: a state and a size give the lines of one frame. Nothing here writes to the terminal.
 *
 * Every state has a sign and a word, so it reads the same without colour. A frame leaves the last column free: a character there
 * makes some terminals wrap the line or lose the character.
 */

import { Chalk } from 'chalk';
import { conflictsAfter } from '../../features/feature-panel/bundle-plan-assembly.js';
import type { BundleView, ChangeResult, Effect, EffectKind, FeatureView, Finding, PanelModel, SwitchView } from '../../features/feature-panel/types.js';
import { padToWidth, sliceByWidth, stringWidth, stripAnsi, truncateToWidth } from '../../utils/string-width.js';
import {
  aboutOf,
  boardOf,
  bundleRowsOf,
  bundlesStopped,
  conflictsOf,
  homeRows,
  isSelectableBundle,
  isSelectableHome,
  kindsText,
  LACKS,
  lacksOf,
  outlineOf,
  pickRows,
  placeOf,
  placeTexts,
  savedViewOf,
  selectableAt,
  standaloneOf,
  waitingOf,
  type About,
  type BundleRow,
  type HomeRow,
} from './rows.js';
import {
  changeText,
  controlsOf,
  EFFECT_TEXT,
  effectsOf,
  effectsWhen,
  featureById,
  featuresIn,
  gapText,
  listItems,
  modeText,
  needsCheck,
  openConditions,
  leftLine,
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
/** Below this many rows the rule under the title is dropped. */
const RULE_ROWS = 14;
/** From this size on the description stands to the right of a list of LIST_COLUMNS columns. */
const SIDE_COLUMNS = 110;
const SIDE_ROWS = 20;
const LIST_COLUMNS = 60;
/** Under the list the description has six lines, three in a low terminal, and none below that. */
const ABOUT_HEIGHTS = [
  { rows: 24, lines: 6 },
  { rows: 16, lines: 3 },
] as const;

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

/** The line in at most `width` columns. A cut line always ends with `…`, also when the cut falls between two spans. */
function cut(line: Line, width: number): Line {
  if (stringWidth(line.map(textOf).join('').trimEnd()) <= width) return line;
  const spans: Span[] = [];
  let left = width - 1;
  for (const span of line) {
    const full = textOf(span);
    const text = truncateToWidth(full, left, '');
    const tones = typeof span === 'string' ? [] : (span.slice(1) as Tone[]);
    left -= stringWidth(text);
    spans.push([text === full ? text : `${text}…`, ...tones]);
    if (text !== full) break;
  }
  return spans;
}

/** The line cut or filled to exactly `width` columns. */
function fit(line: Line, width: number): Line {
  const short = cut(line, width);
  return [...short, ' '.repeat(Math.max(0, width - widthOf(short)))];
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
    for (const span of cut(line, width)) {
      // Only blanks can still be too long here.
      const text = truncateToWidth(textOf(span), left, '');
      left -= stringWidth(text);
      const spanTones = typeof span === 'string' ? [] : (span.slice(1) as Tone[]);
      out += spanTones.reduce((painted, tone) => tones[tone](painted), text);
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
  return [...fit(left, Math.max(0, width - rightWidth - 2)), '  ', ...right];
}

/** The first `count` lines of a wrapped text. The last one ends with `…` when something is left out. */
function clip(wrapped: string[], count: number, width: number): string[] {
  if (wrapped.length <= count) return wrapped;
  if (count <= 0) return [];
  return [...wrapped.slice(0, count - 1), truncateToWidth(wrapped.slice(count - 1).join(' '), width, '…')];
}

/** The body of a view starts one column in, so it stands two columns narrower than the terminal. */
function isWide(width: number): boolean {
  return width >= WIDE - 2;
}

/** The lines of a view that scrolls. */
class Page {
  readonly lines: Line[] = [];
  readonly anchors: number[] = [];

  constructor(readonly width: number) {}

  get wide(): boolean {
    return isWide(this.width);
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
/** The fewest columns that the place of a feature in a search needs; the title gives way to it. */
const WHERE_WIDTH = 12;
const NAME_WIDTH = 27;

/** The state words of a bundle. A bundle that needs setup is on; a feature that needs a check may work all the same. */
const BUNDLE_LOOKS: Record<BundleView['state'], Look> = {
  on: { sign: '●', word: 'on', short: 'on', tones: ['good'] },
  setup: { sign: '!', word: 'needs setup', short: 'setup', tones: ['warn'] },
  partly: { sign: '◑', word: 'partly', short: 'partly', tones: ['accent'] },
  off: { sign: '○', word: 'off', short: 'off', tones: ['dim'] },
  hand: { sign: '□', word: 'by hand', short: 'by hand', tones: ['dim'] },
};

/** The bundle as the files hold it: the state and the numbers that the row and the header show. */
function savedOf(state: ScreenState, view: BundleView): BundleView {
  return savedViewOf(state, view.id) ?? view;
}

/** Whether two views of a bundle count the same: the parts that are on, and the add-ons that are on. */
function sameCounts(a: BundleView, b: BundleView): boolean {
  return a.places.on === b.places.on && a.counter?.on === b.counter?.on;
}

/**
 * How a bundle looks: its state and its numbers as the files hold them. A waiting change, or a change made by hand, that moves the state
 * or a number is marked with `*`: a state that is not saved yet is never shown as one that is.
 */
function bundleLook(state: ScreenState, view: BundleView): Look {
  const waiting = waitingOf(state, view.id);
  const saved = savedOf(state, view);
  if (waiting === undefined && saved.state === view.state && sameCounts(saved, view)) {
    const look = BUNDLE_LOOKS[saved.state];
    return saved.state === 'partly' ? { ...look, word: `partly ${saved.places.on} of ${saved.places.total}` } : look;
  }
  const works = (value: BundleView['state']): boolean => value === 'on' || value === 'setup';
  const word =
    view.state === 'off' && saved.state !== 'off' ? 'turn off' : !works(saved.state) && (works(view.state) || waiting === 'on') ? 'turn on' : 'edited';
  return { sign: '*', word, short: word, tones: ['accent', 'strong'] };
}

/** For example '2 of 4 parts'. Empty when a bundle has nothing that can be left out. */
function counterText({ counter }: BundleView): string {
  return counter === undefined ? '' : `${counter.on} of ${counter.total} ${counter.kind}`;
}

const BUNDLE_TITLE_WIDTH = 41;
const BUNDLE_STATE_WIDTH = 14;
const COUNTER_WIDTH = 15;

/** What Space does on a bundle, for the keys at the bottom. */
function bundleAction(state: ScreenState, view: BundleView): string {
  if (waitingOf(state, view.id) !== undefined) return 'undo';
  if (view.state === 'hand') return 'show the steps';
  return view.state === 'on' || view.state === 'setup' ? 'change' : 'turn on';
}

/**
 * One line of a bundle in the home list: sign, title, state, counter. The counter goes first when the line gets short, then the
 * state word. `side`: the description stands next to the list, which leaves no room for the counter.
 */
function bundleLine(state: ScreenState, view: BundleView, selected: boolean, width: number, side: boolean): Line {
  const look = bundleLook(state, view);
  const room = width - 6;
  const withCounter = width >= 76;
  const withState = side || width >= 61;
  const rest = BUNDLE_STATE_WIDTH + COUNTER_WIDTH;
  const titleWidth = withCounter ? Math.max(BUNDLE_TITLE_WIDTH, room - rest - 2) : withState ? BUNDLE_TITLE_WIDTH : room;
  const stateWidth = Math.min(BUNDLE_STATE_WIDTH, room - titleWidth);
  return [
    pointer(selected),
    '  ',
    [`${look.sign} `, ...look.tones],
    titleSpan(padToWidth(truncateToWidth(view.title, titleWidth - 1, '…'), titleWidth), selected),
    ...(withState ? [[padToWidth(stateWidth < BUNDLE_STATE_WIDTH ? look.short : look.word, stateWidth), ...look.tones] as const] : []),
    ...(withCounter ? [[counterText(savedOf(state, view)).padStart(COUNTER_WIDTH), 'dim'] as const] : []),
  ];
}

/**
 * A bundle among the results of a search, in a list of `width` columns: the state, the title, then the word `bundle` when the title
 * and the word both fit beside the state. The title takes what is left, so the word never runs past the edge of the list.
 */
function foundBundleLine(state: ScreenState, view: BundleView, selected: boolean, width: number): Line {
  const { sign, short, tones } = bundleLook(state, view);
  const stateWidth = isWide(width) ? STATE_WIDTH : SHORT_STATE_WIDTH;
  const left = Math.max(0, width - 2 - stateWidth);
  const word = 'bundle';
  const withWord = left >= 12 + 2 + word.length;
  const titleWidth = withWord ? Math.min(TITLE_WIDTH + 2, left - 2 - word.length) : left;
  return [
    pointer(selected),
    [padToWidth(truncateToWidth(`${sign} ${short}`, stateWidth - 1, '…'), stateWidth), ...tones],
    titleSpan(padToWidth(truncateToWidth(view.title, titleWidth - 1, '…'), titleWidth), selected),
    ...(withWord ? [[`  ${word}`, 'dim'] as const] : []),
  ];
}

/** The home list: the two shortcuts, the starter section, then each area with its bundles. `top` is the first row on the screen. */
function homeBody(state: ScreenState, view: Extract<View, { name: 'groups' }>, width: number, height: number, side: boolean): Body {
  const rows = homeRows(state);
  const at = selectableAt(rows, view.cursor, isSelectableHome);
  const lines = rows.map((row, index): Line => homeLine(state, row, index === at, width, side));
  const { groups } = state.model;
  const area = rows.slice(0, at + 1).findLast((row) => row.kind === 'area');
  const position =
    area?.kind === 'area'
      ? `area ${groups.findIndex((group) => group.id === area.id) + 1} of ${groups.length}`
      : `${plural(state.catalog.bundles.length, 'bundle')}, ${plural(groups.length, 'area')}`;
  return { lines: lines.slice(view.top, view.top + height), layout: { page: height, maxScroll: Math.max(0, lines.length - height), anchors: [] }, position };
}

function homeLine(state: ScreenState, row: HomeRow, selected: boolean, width: number, side: boolean): Line {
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
      const count = isWide(width) ? `${String(row.on).padStart(3)} of ${String(row.total).padEnd(2)} on  ›` : `${String(row.on).padStart(3)}/${row.total}`;
      return bar([pointer(selected), [row.title, 'strong', ...(selected ? (['accent'] as const) : [])]], [[count, ...(row.on === 0 ? (['dim'] as const) : [])]], side ? width - 1 : width);
    }
    case 'bundle':
      return bundleLine(state, row.bundle, selected, width, side);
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

/** A note next to a title needs this many columns to say anything. */
const NOTE_WIDTH = 28;

function skillsText(skills: readonly string[]): string {
  return skills.map((skill) => `/${skill}`).join(', ');
}

function bundleRowLine(state: ScreenState, row: BundleRow, selected: boolean, width: number): Line {
  const wide = isWide(width);
  const left = wide ? STATE_WIDTH : SHORT_STATE_WIDTH;
  switch (row.kind) {
    case 'about':
      return [
        pointer(selected),
        titleSpan('About this bundle', selected),
        ...(row.skills.length === 0 || !wide ? [] : [[`   Used with: ${skillsText(row.skills)}`, 'dim'] as const]),
      ];
    case 'heading': {
      // Without room for the whole heading its explanation goes, not the end of a word.
      const text = stringWidth(row.text) <= width - 2 ? row.text : row.text.replace(/\. .*$/, '');
      return ['  ', [text, 'strong']];
    }
    case 'member': {
      const { control, note } = row;
      // An option that switches its feature stands for the feature here.
      const { title } = control.feature;
      const room = width - 2 - left - TITLE_WIDTH - 2;
      const line: Span[] = [pointer(selected), stateCell(state, control, wide)];
      if (note === undefined || room < NOTE_WIDTH) return [...line, titleSpan(title, selected)];
      return [...line, titleSpan(padToWidth(title, TITLE_WIDTH + 2), selected), [note.replace(LACKS, ''), 'dim']];
    }
    case 'more':
      return [pointer(selected), ' '.repeat(left), [`${row.hidden} more`, ...(selected ? (['strong'] as const) : (['dim'] as const))]];
  }
}

/** The pick view: the routes that a question offers, ready ones first, then the ones that need setup. */
function pickBody(state: ScreenState, view: Extract<View, { name: 'pick' }>, width: number, height: number): Body {
  const rows = pickRows(state);
  const { pick, options } = view.question;
  const intro = `${pick === 'one' ? 'Pick one.' : 'Pick at least one.'} Space picks, Enter goes on.`;
  const lines: Line[] = wrap(intro, width - 2).map((text): Line => ['  ', [text, 'dim']]);
  if (view.typing || view.query !== '') lines.push(['  ', ['Filter: ', 'dim'], [view.query, 'strong'], [view.typing ? '_' : '', 'accent']]);
  if (rows.length === 0) lines.push([], ['  ', ['Nothing matches. / changes the filter.', 'dim']]);
  const titleWidth = Math.max(...options.map((option) => stringWidth(option.title))) + 2;
  let cursorLine = 0;
  let heading = '';
  rows.forEach((row, index) => {
    const next = row.ready ? 'Ready to use' : 'Needs setup first';
    if (next !== heading) {
      heading = next;
      lines.push([], ['  ', [next, 'strong']]);
    }
    const selected = index === view.cursor;
    if (selected) cursorLine = lines.length;
    const mark = pick === 'one' ? (row.picked ? '(x)' : '( )') : row.picked ? '[x]' : '[ ]';
    const room = width - 6 - titleWidth;
    lines.push([
      pointer(selected),
      [`${mark} `, ...(row.picked ? (['good', 'strong'] as const) : [])],
      titleSpan(padToWidth(row.title, titleWidth), selected || row.picked),
      ...(row.missing === undefined || room < NOTE_WIDTH ? [] : [[row.missing, 'dim'] as const]),
    ]);
  });
  return listBody(lines, cursorLine, height, `${view.picked.length} picked`);
}

function featuresBody(state: ScreenState, view: Extract<View, { name: 'list' }>, width: number, height: number): Body {
  const items = listItems(state, view);
  const wide = isWide(width);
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
      return bundle === undefined ? [] : foundBundleLine(state, bundle, selected, width);
    }
    const { feature } = item;
    const [control] = controlsOf(feature);
    const row: Span[] = [pointer(selected), stateCell(state, control, wide)];
    // The title gives way before the column that says where the feature lives: the title shortens down to make room for it.
    const titleWidth = Math.min(TITLE_WIDTH, width - 2 - STATE_WIDTH - 2 - WHERE_WIDTH);
    const room = width - 2 - STATE_WIDTH - titleWidth - 2;
    if (view.scope.kind === 'group' || room < WHERE_WIDTH) return [...row, titleSpan(feature.title, selected)];
    // In a search the column says where the feature lives: the bundle that lists it, or 'single feature'.
    const where = view.scope.kind === 'search' ? (homes.get(feature.id) ?? 'single feature') : (groupTitle.get(feature.group) ?? '');
    return [...row, titleSpan(padToWidth(truncateToWidth(feature.title, titleWidth, '…'), titleWidth + 2), selected), [truncateToWidth(where, room, '…'), 'dim']];
  });
  return listBody(rows, view.cursor, height, `${view.cursor + 1} of ${items.length}`);
}

// ---- the description of the row under the cursor

type AboutPart = 'lead' | 'reason' | 'body' | 'when' | 'example' | 'after' | 'need' | 'note' | 'home' | 'last';

/** Side by side: each part has a heading of its own, except the ones that say what they are. */
const PART_LABELS: Partial<Record<AboutPart, string>> = {
  body: 'What it does',
  when: 'When it helps',
  example: 'For example',
  after: 'After it is on',
  need: 'You need',
  home: 'In the bundle',
};
const PARTS: readonly AboutPart[] = ['lead', 'reason', 'body', 'when', 'example', 'after', 'need', 'home', 'note', 'last'];
/** These go as a whole when there is no room. The others get shorter, one line at a time. */
const DROPPED: readonly AboutPart[] = ['after', 'example', 'when', 'home'];

/**
 * How a description gets shorter until it fits, step by step: each part shrinks to the number of lines given here before the next
 * step starts. What it does keeps its first lines, and the last line stays: it says what a change does or what is missing.
 */
const SHRINK: ReadonlyArray<readonly [part: AboutPart | 'air', lines: number]> = [
  ['after', 0],
  ['example', 0],
  ['when', 0],
  ['home', 0],
  ['need', 1],
  ['air', 0],
  ['note', 1],
  ['body', 2],
  ['last', 1],
  ['reason', 1],
  ['lead', 1],
  ['note', 0],
  ['need', 0],
  ['body', 1],
  ['reason', 0],
  ['lead', 0],
];

function lastTones(about: About): Tone[] {
  if (about.last.startsWith('*')) return ['accent'];
  return [about.lastTone];
}

/** Draws the description with as much of each part as fits into `height` lines. `draw` gets the lines each part may take. */
function shrunk(about: About, width: number, height: number, draw: (part: (name: AboutPart) => string[], air: boolean) => Line[], labelled: boolean): Line[] {
  const texts = new Map(
    PARTS.map((name) => {
      const label = labelled && name !== 'body' ? PART_LABELS[name] : undefined;
      const text = about[name] ?? '';
      const wrapped: string[] = text === '' ? [] : wrap(label === undefined ? text : `${label}: ${text}`, width);
      return [name, wrapped] as const;
    }),
  );
  const sizes = new Map<AboutPart | 'air', number>([['air', 1], ...PARTS.map((name) => [name, texts.get(name)?.length ?? 0] as const)]);
  const part = (name: AboutPart): string[] => clip(texts.get(name) ?? [], sizes.get(name) ?? 0, width);
  const drawn = (): Line[] => draw(part, sizes.get('air') === 1);
  let lines = drawn();
  for (const [name, least] of SHRINK) {
    while (lines.length > height && (sizes.get(name) ?? 0) > least) {
      sizes.set(name, DROPPED.includes(name as AboutPart) ? 0 : (sizes.get(name) ?? 0) - 1);
      lines = drawn();
    }
  }
  return lines.slice(0, height);
}

/** The description under a list: `height` lines without blank ones. */
function aboutBelow(about: About, width: number, height: number): Line[] {
  const draw = (part: (name: AboutPart) => string[]): Line[] =>
    PARTS.flatMap((name) =>
      part(name).map((text, index): Line => {
        const label = name === 'body' || index > 0 ? undefined : PART_LABELS[name];
        if (label !== undefined && text.startsWith(`${label}:`)) return ['  ', [`${label}:`, 'dim'], text.slice(label.length + 1)];
        return ['  ', name === 'last' ? [text, ...lastTones(about)] : name === 'note' ? [text, 'warn'] : text];
      }),
    );
  return shrunk(about, width - 2, height, draw, true);
}

/** The description next to a list: the title, then each part under its heading. */
function aboutBeside(about: About, width: number, height: number): Line[] {
  const draw = (part: (name: AboutPart) => string[], air: boolean): Line[] => {
    const lines: Line[] = wrap(about.title, width).map((text): Line => [[text, 'strong', 'accent']]);
    const group = (...added: Line[][]): void => {
      const block = added.flat();
      if (block.length > 0) lines.push(...(air ? [[]] : []), ...block);
    };
    const plain = (name: AboutPart, ...tones: Tone[]): Line[] => part(name).map((text): Line => [[text, ...tones]]);
    group(plain('lead'), plain('reason'));
    for (const name of ['body', 'when', 'example', 'after', 'need', 'home'] as const) {
      const text = plain(name);
      if (text.length > 0) group([[[PART_LABELS[name] ?? '', 'strong']]], text);
    }
    group(
      plain('note', 'warn'),
      plain('last', ...lastTones(about)),
      about.enter === undefined ? [] : [[['Enter', 'accent'], [`: ${about.enter}`, 'dim']]],
    );
    return lines;
  };
  return shrunk(about, width, height, draw, false);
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

/** What a feature is for and what its bundle says about it. Without a written description the summary stands in. */
function featureStory(page: Page, state: ScreenState, feature: FeatureView, heading: (text: string) => void): void {
  const { catalog } = state;
  const guide = catalog.guides.features[feature.id];
  const section = (title: string, ...texts: Array<string | undefined>): void => {
    const shown = texts.filter((text): text is string => text !== undefined);
    if (shown.length === 0) return;
    heading(title);
    for (const text of shown) page.text(text, 2);
  };
  section('What it does', guide?.does ?? feature.summary);
  section('When it helps', guide?.when);
  section('For example', guide?.example);
  section('After it is on', guide?.after);
  section('Goes together with', ...(guide?.with ?? []).map((other) => `${featureById(state.model, other.feature)?.title ?? other.feature}: ${other.why}`));
  const place = placeOf(catalog, feature.id);
  if (place !== undefined) {
    const { lead, reason } = placeTexts(place);
    section(`In the bundle: ${place.bundle.title}`, ...(lead === undefined && reason === undefined ? ['One of the choices of this bundle.'] : [lead, reason]));
    return;
  }
  section('In no bundle', standaloneOf(catalog, feature.id)?.reason);
}

/** The whole description of a bundle: how it stands, what it is for, what turning it on does, and how to make it smaller. */
function bundleDetailsPage(page: Page, state: ScreenState, id: string): void {
  const { views, bundles, catalog } = boardOf(state);
  const bundle = bundles.get(id);
  const view = views.get(id);
  if (bundle === undefined || view === undefined) {
    page.text('This bundle is not in the list any more.', 2);
    return;
  }
  const guide = catalog.guides.bundles[id];
  const outline = outlineOf(state, id);
  const heading = (text: string): void => {
    page.blank();
    page.line('  ', [text, 'strong']);
  };
  const section = (title: string, text: string | undefined): void => {
    if (text === undefined) return;
    heading(title);
    page.text(text, 2);
  };
  const items = (title: string, list: ReadonlyArray<readonly [name: string, text: string]>): void => {
    if (list.length === 0) return;
    heading(title);
    for (const [name, text] of list) page.text(`${name}: ${text}`, 4, ['  ', ['-', 'dim']]);
  };

  page.line('  ', [padToWidth('State', 15), 'dim'], ...bundleState(state, view, page.width - 17));
  for (const note of view.notes) page.text(note, 4, ['  ', ['!', 'warn']]);
  const lacks = lacksOf(state, id);
  if (lacks.length > 0) heading('Still missing');
  for (const text of lacks) page.text(text, 4, ['  ', ['!', 'warn']]);
  if (outline.byHand.length > 0) heading('Do this by hand');
  outline.byHand.forEach(({ title, howTo }, index) => page.text(`${title}: ${howTo}`, 5, ['  ', [`${index + 1}.`, 'accent']]));

  section('What it does', guide?.does ?? view.summary);
  section('When it helps', guide?.when);
  section('After it is on', guide?.after);
  section('You need', guide?.youNeed);
  section('Used with', bundle.skills.length === 0 ? undefined : skillsText(bundle.skills));

  if (outline.rows.length > 0 || outline.questions.length > 0) heading(view.state === 'off' ? 'Turning it on' : 'Turning on the rest');
  for (const { title, options, pick } of outline.questions) {
    page.text(`You pick ${pick === 'one' ? 'one' : 'at least one'} of ${options.length}: ${title}. The effects depend on what you pick.`, 4, ['  ', ['?', 'accent']]);
  }
  for (const row of outline.rows) {
    page.text(row.mode === undefined ? row.title : `${row.title} (${row.mode})`, 4, ['  ', ['+', 'accent']]);
    if (row.effects.length === 0) page.line('    no side effects');
    effectLines(page, row.effects, 4);
    if (row.onBecause !== undefined) page.text(`Starts on: ${row.onBecause}`, 4);
    const gaps = featureById(state.model, row.id)?.gaps.filter((gap) => row.missing.includes(gap.text)) ?? [];
    for (const gap of gaps) page.text(gapText(state.model, gap), 6, ['    ', ['!', 'warn']]);
  }

  const optional = outline.rows.flatMap((row) => {
    const place = row.role === 'part' || row.role === 'addon' ? placeOf(catalog, row.id) : undefined;
    return place?.member.without === undefined ? [] : [[row.title, place.member.without] as const];
  });
  items('To make it smaller, leave out what you can do without', optional);
  if (optional.length > 0) page.text('Turn the bundle on, then press Space on each one you do not want, before you save.', 2, [], 'dim');
  items('Stays off, and why', outline.left.map((item) => [item.title, item.text] as const));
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

  page.anchor();
  page.line(pointer(view.cursor === 0), [padToWidth('State', indent - 2), 'dim'], stateCell(state, own, page.wide));
  switchFacts(page, feature, indent, field);
  page.text(`A change works ${APPLIES_TEXT[feature.appliesAfter]}.`, indent, field('Works'));

  if (feature.missing.length > 0) {
    heading(feature.state === 'on' ? 'On, but these are missing or not checked' : 'Missing or not checked');
    for (const gap of feature.gaps) page.text(gapText(state.model, gap), 4, ['  ', ['!', 'warn']]);
  }
  const conflicts = conflictsOf(state, feature.id);
  if (conflicts.length > 0) {
    page.blank();
    for (const conflict of conflicts) page.text(`Gets in the way of ${conflict.title}: ${conflict.text}`, 4, ['  ', ['!', 'warn']]);
  }
  for (const when of ['on', 'off'] as const) {
    const effects = effectsWhen(feature, when);
    if (when === 'off' && effects.length === 0) continue;
    heading(when === 'on' ? 'When it is on' : 'When it is off');
    if (effects.length === 0) page.line('  No side effects.');
    effectLines(page, effects, 2);
  }
  featureStory(page, state, feature, heading);
  if (options.length > 0) heading('Settings');
  options.forEach((option, index) => {
    const selected = view.cursor === index + 1;
    const left = page.wide ? STATE_WIDTH + 2 : SHORT_STATE_WIDTH + 2;
    page.anchor();
    page.line(pointer(selected), stateCell(state, option, page.wide), titleSpan(option.title, selected));
    const about = ('option' in option.target ? state.catalog.guides.options[option.target.option] : undefined) ?? option.summary;
    if (about !== '') page.text(about, left, [], 'dim');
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

/** The kinds of effect that open the confirmation, the ones that need an answer of their own first. */
const FIRST_EFFECTS: ReadonlyArray<readonly [kind: EffectKind, title: string]> = [
  ['costs-money', 'Costs money'],
  ['removes-protection', 'Removes protection'],
  ['sends-data', 'Sends data'],
  ['runs-program', 'Runs a program'],
];

function titleOfChange({ control }: PendingChange): string {
  return control.isOption ? `${control.feature.title}: ${control.title}` : control.title;
}

/** Money and protection each get a block with every reason; the other two only name their features. */
function effectBlocks(page: Page, changes: readonly PendingChange[]): void {
  for (const [kind, title] of FIRST_EFFECTS) {
    const hits = changes.flatMap((change) => {
      const texts = effectsOf(change).flatMap((effect) => (effect.kind === kind ? [effect.text] : []));
      return texts.length === 0 ? [] : [{ name: titleOfChange(change), text: texts.join(' ') }];
    });
    if (hits.length === 0) continue;
    page.blank();
    if (kind === 'costs-money' || kind === 'removes-protection') {
      page.line('  ', [`! ${title}`, 'warn', 'strong']);
      for (const { name, text } of hits) page.text(`${name}: ${text}`, 4);
    } else {
      page.line('  ', [title, 'strong']);
      page.text(hits.map(({ name }) => name).join(', '), 4);
    }
  }
}

function conflictSection(page: Page, state: ScreenState): void {
  const warnings = conflictsAfter(state.model, state.catalog, pendingAsChanges(state));
  if (warnings.length === 0) return;
  page.blank();
  page.line('  ', ["Get in each other's way", 'strong']);
  for (const warning of warnings) page.text(warning.text, 4, ['  ', ['!', 'warn']]);
}

/**
 * What the bundle plans leave to the user: what to do by hand, and what stays as it is. `changed` holds the switches of this save.
 * `removed`: also names what a plan turned on and the user took out again.
 */
function planSections(page: Page, state: ScreenState, changed: ReadonlySet<string>, removed: boolean): void {
  const isChanged = (id: string): boolean => changed.has(id.startsWith('option:') ? id : `feature:${id}`);
  // A plan whose bundle has no waiting change left, and that this save does not touch, says nothing about this save.
  const plans = [...state.plans].flatMap(([bundle, plan]) => (waitingOf(state, bundle) !== undefined || plan.rows.some((row) => isChanged(row.id)) ? [plan] : []));
  const section = (title: string, texts: string[], ...tones: Tone[]): void => {
    if (texts.length === 0) return;
    page.blank();
    page.line('  ', [title, 'strong']);
    for (const text of new Set(texts)) page.text(text, 4, ['  ', ['-', 'dim']], ...tones);
  };
  section('Do this by hand', plans.flatMap((plan) => plan.byHand.map((item) => `${item.title}: ${item.howTo}`)));
  section(
    'Left as they are',
    plans.flatMap((plan) => [
      ...(removed ? plan.rows.filter((row) => !isChanged(row.id)).map((row) => `${row.title}: you left it out`) : []),
      ...plan.left.filter((item) => !isChanged(item.id)).map((item) => leftLine(state.model, item, plan.to)),
    ]),
    'dim',
  );
}

function confirmPage(page: Page, state: ScreenState): void {
  const changes = pendingChanges(state);
  effectBlocks(page, changes);
  conflictSection(page, state);
  page.blank();
  page.line('  ', [changes.length === 1 ? 'The change' : 'The changes', 'strong']);
  changes.forEach((change, index) => {
    const { control } = change;
    const { word } = lookOf(control);
    if (index > 0) page.blank();
    page.lines.push(bar(['  ', [titleOfChange(change), 'strong']], [`${word} → `, [changeText(change), 'accent', 'strong']], page.width));
    if (change.force) page.text('Replaces a value the panel does not know. It cannot be brought back here.', 6, ['    ', ['!', 'warn']]);
    for (const title of bundlesStopped(state, change)) page.text(`${title} stops working`, 6, ['    ', ['!', 'warn']]);
    const effects = effectsOf(change);
    if (effects.length === 0) page.line('    no side effects');
    effectLines(page, effects, 4);
    const because = change.to === 'on' && !control.isOption ? placeOf(state.catalog, control.feature.id)?.member.onBecause : undefined;
    if (change.bundle !== undefined && because !== undefined) page.text(`Starts on: ${because}`, 4);
    for (const { text, metBy, warning } of openConditions(state, change)) {
      if (warning) page.text(text, 6, ['    ', ['!', 'warn']]);
      else if (metBy === undefined) page.text(`Still missing: ${text}`, 6, ['    ', ['!', 'warn']]);
      else page.text(`Needs ${metBy}: turned on in this save.`, 6, ['    ', ['✓', 'good']]);
    }
    const { whenUnset } = control.view;
    if (change.to === 'reset' && whenUnset.state === 'depends') page.text(`Default: ${whenUnset.note}`, 4, [], 'dim');
    if (control.view.note !== undefined) page.text(`Note: ${control.view.note}`, 4, [], 'dim');
    const row = state.plans.get(change.bundle ?? '')?.rows.find((candidate) => control.key === candidate.id || control.key === `feature:${candidate.id}`);
    if (row?.note !== undefined) page.text(`Note: ${row.note}`, 4, [], 'dim');
    page.text(`Works ${APPLIES_TEXT[control.feature.appliesAfter]}.`, 4, [], 'dim');
  });
  planSections(page, state, new Set(state.pending.keys()), true);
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
  ['Enter', 'open a bundle, an area, a feature, or the choices of a switch'],
  ['Space', 'turn a bundle or a feature on or off; again takes the change back'],
  ['a', 'inside a bundle: change the whole bundle'],
  ['Tab', 'next area; Shift+Tab goes to the previous one'],
  ['/', 'search titles, names, variables and descriptions'],
  ['d', 'diagnose the feature: why it does not work and what to do'],
  ['s', 'review the waiting changes and save them'],
  ['Esc', 'back'],
  ['q or Ctrl+C', 'quit; asks when changes are not saved'],
];

const LEGEND: ReadonlyArray<readonly [look: Look, text: string]> = [
  [LOOKS.on, 'on, and nothing it needs is known to be missing'],
  [BUNDLE_LOOKS.partly, 'a bundle with some of the parts it needs; it does not work without the rest'],
  [BUNDLE_LOOKS.setup, 'a bundle that is on but lacks a key, a program or a setting'],
  [LOOKS.check, 'a feature that is on, but something is missing or could not be checked'],
  [LOOKS.off, 'off'],
  [BUNDLE_LOOKS.hand, 'turned on outside the panel; the panel does not see the state'],
  [LOOKS.depends, 'nothing is set, and the default depends on something else'],
  [LOOKS.custom, 'set to a value the panel does not know and does not show'],
  [{ sign: '*', word: 'turn on', short: 'on', tones: ['accent', 'strong'] }, 'waits for you to save it'],
];

function helpPage(page: Page): void {
  page.line('  ', ['Bundles', 'strong']);
  page.text('A bundle turns on the features that do one job together. Inside it you see each of them, and Space leaves out the ones you do not need.', 2);
  page.blank();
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
    page.text(option.label, 2, [pointer(selected)], ...(selected ? (['accent', 'strong'] as const) : []));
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
      planSections(page, { ...state, plans: view.plans }, new Set(view.entries.map((entry) => entry.key)), false);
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

/** A title under its parent. A parent that does not fit is shortened to its first words, then left out: the title itself is never cut for it. */
function under(parent: string, title: string, room: number): Line {
  const short = parent.replace(/ and .*$/, '');
  const shown = [parent, short].find((text) => stringWidth(` ${text} › ${title}`) <= room);
  return [' ', [shown === undefined ? '' : `${shown} › `, 'dim'], [title, 'strong']];
}

/** The state of a bundle in words, for example '◑ partly 1 of 2 · 0 of 9 add-ons'. The counter goes when the words need more than `room`. */
function bundleState(state: ScreenState, view: BundleView, room: number): Line {
  const { sign, word, tones } = bundleLook(state, view);
  const saved = savedOf(state, view);
  const byHand = saved.byHand > 0 && saved.state === 'on' ? `, ${saved.byHand} by hand, not checked` : '';
  const counter = counterText(saved);
  const shapes = [`${byHand}${counter === '' ? '' : ` · ${counter}`}`, byHand, ''];
  const rest = shapes.find((text) => stringWidth(`${sign} ${word}${text}`) <= room) ?? '';
  return [[`${sign} ${word}`, ...tones], [rest, 'dim']];
}

/** The first line of the frame: where the user is on the left, and `position` or the state of the bundle on the right. */
function titleLine(state: ScreenState, position: string, width: number): Line {
  const { view } = state;
  const bundle = view.name === 'bundle' ? boardOf(state).views.get(view.id) : undefined;
  const right: Line = bundle !== undefined ? bundleState(state, bundle, width - stringWidth(bundle.title) - 3) : position === '' ? [] : [[position, 'dim']];
  const rightWidth = widthOf(right);
  return bar(titleOf(state, rightWidth === 0 ? width : width - rightWidth - 2), right, width);
}

function titleOf(state: ScreenState, room: number): Line {
  const { view, model } = state;
  const groupTitle = (id: string | undefined): string => model.groups.find((group) => group.id === id)?.title ?? 'OMC features';
  switch (view.name) {
    case 'groups': {
      const rows = homeRows(state);
      const area = rows.slice(0, selectableAt(rows, view.cursor, isSelectableHome) + 1).findLast((row) => row.kind === 'area');
      return area?.kind === 'area' ? under('OMC features', area.title, room) : [' ', ['OMC features', 'strong']];
    }
    case 'bundle':
    case 'bundle-details': {
      const bundle = boardOf(state).views.get(view.id);
      return under(groupTitle(bundle?.group), bundle?.title ?? view.id, room);
    }
    case 'pick':
      return under(boardOf(state).views.get(view.bundle)?.title ?? view.bundle, view.question.title, room);
    case 'list':
      return view.typing ? [' ', [scopeTitle(model, view.scope), 'strong'], ['_', 'accent']] : under('OMC features', scopeTitle(model, view.scope), room);
    case 'details': {
      const feature = featureById(model, view.id);
      if (feature === undefined) return under('OMC features', view.id, room);
      return under(placeOf(state.catalog, feature.id)?.bundle.title ?? groupTitle(feature.group), feature.title, room);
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
      return under('Diagnosis', featureById(model, view.id)?.title ?? view.id, room);
    case 'help':
      return [' ', ['Help', 'strong']];
  }
}

type Hint = readonly [key: string, text: string];

const HELP_HINT: Hint = ['?', 'help'];
const TAB_HINT: Hint = ['Tab', 'next area'];

function hintsOf(state: ScreenState): Hint[] {
  const { view } = state;
  const save: Hint[] = state.pending.size === 0 ? [] : [['s', `save (${state.pending.size})`]];
  switch (view.name) {
    case 'groups': {
      const rows = homeRows(state);
      const row = rows[selectableAt(rows, view.cursor, isSelectableHome)];
      const space: Hint[] = row?.kind === 'bundle' ? [['Space', bundleAction(state, row.bundle)]] : [];
      return [['Enter', 'open'], ...space, ...save, ['/', 'search'], TAB_HINT, ['q', 'quit'], HELP_HINT];
    }
    case 'bundle': {
      const rows = bundleRowsOf(state, view.id, view.expanded);
      const kind = rows[selectableAt(rows, view.cursor, isSelectableBundle)]?.kind;
      const space: Hint[] = kind === 'member' ? [['Space', 'change']] : kind === 'more' ? [['Space', 'show all']] : [];
      return [
        ...space,
        ['a', waitingOf(state, view.id) === undefined ? 'whole bundle' : 'undo the bundle'],
        ...save,
        ['Enter', 'details'],
        ['/', 'search'],
        ['Esc', 'back'],
        HELP_HINT,
      ];
    }
    case 'bundle-details':
      return [...save, ['Esc', 'back'], ['q', 'quit'], HELP_HINT];
    case 'pick':
      if (view.typing) return [['Enter', 'done'], ['Esc', 'done']];
      return [['Space', 'pick'], ['Enter', 'go on'], ['/', 'filter'], ['Esc', 'back'], HELP_HINT];
    case 'list':
      if (view.typing) return [['Enter', 'done'], ['↑↓', 'move'], ['Esc', 'back']];
      return [['Space', 'change'], ...save, ['Enter', 'details'], ['/', 'search'], ['Esc', 'back'], ...(view.scope.kind === 'group' ? [TAB_HINT] : []), HELP_HINT];
    case 'details':
      return [['Space', 'change'], ...save, ['Enter', 'choices'], ['d', 'diagnose'], ['Esc', 'back'], HELP_HINT];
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

/** These go first when the keys do not fit. The ones that act on the row, and Esc, stay the longest. */
const SPARE_KEYS: readonly string[] = ['/', 'Tab', 'd', '?', 'q', 'a'];

/** The keys of the view, as many as fit. */
function footerOf(state: ScreenState, width: number): Line {
  let hints = hintsOf(state);
  let gap = '   ';
  const lineOf = (items: Hint[]): Line => items.flatMap(([key, text], index): Span[] => [index === 0 ? ' ' : gap, [key, 'accent'], [` ${text}`, 'dim']]);
  while (hints.length > 1 && widthOf(lineOf(hints)) > width) {
    const spare = SPARE_KEYS.find((key) => hints.some(([shown]) => shown === key));
    if (spare !== undefined) hints = hints.filter(([key]) => key !== spare);
    else if (gap !== '  ') gap = '  ';
    else hints = hints.filter((_, index) => index !== hints.length - 2);
  }
  return lineOf(hints);
}

function statusOf(state: ScreenState, layout: Omit<Layout, 'fits'>): Line {
  const { view, pending } = state;
  if (view.name === 'saving' && view.stopping) return [' ', ['Stopping after the current step.', 'warn']];
  if (view.name === 'confirm') {
    const more = layout.maxScroll - view.scroll;
    return view.read ? [' Nothing is saved yet.'] : [' ', [`${plural(more, 'more line')} below; y saves at the end.`, 'warn']];
  }
  if (view.name !== 'menu' && view.name !== 'saving' && view.name !== 'results') {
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
  const isList = view.name === 'groups' || view.name === 'list' || view.name === 'bundle' || view.name === 'pick';
  const side = isList && size.columns >= SIDE_COLUMNS && size.rows >= SIDE_ROWS;
  const aboutHeight = isList && !side && size.columns >= WIDE ? (ABOUT_HEIGHTS.find(({ rows }) => size.rows >= rows)?.lines ?? 0) : 0;
  const about = side || aboutHeight > 0 ? aboutOf(state) : undefined;
  // The body stands one column in from the left edge.
  const inner = (side ? LIST_COLUMNS - 1 : width) - 1;
  const described = aboutHeight === 0 || about === undefined ? [] : aboutBelow(about, inner, aboutHeight);
  const below: Line[] = aboutHeight === 0 ? [] : [rule, ...Array.from({ length: aboutHeight }, (_, row): Line => [' ', ...(described[row] ?? [])])];
  // A message can be longer than a line; the rest of it takes lines from the list.
  const message = state.message === undefined || view.name === 'saving' ? [] : wrap(state.message, width - 1);
  const status = message.length === 0 ? undefined : clip(message, size.rows >= RULE_ROWS ? 3 : 1, width - 1).map((text): Line => [' ', [text, 'warn']]);
  // One line each for the title and the keys, and at least one for the status.
  const height = size.rows - 2 - (status?.length ?? 1) - head.length - below.length;
  const bodyOf = (): Body => {
    switch (view.name) {
      case 'groups':
        return homeBody(state, view, inner, height, side);
      case 'list':
        return featuresBody(state, view, inner, height);
      case 'bundle':
        return bundleBody(state, view, inner, height);
      case 'pick':
        return pickBody(state, view, inner, height);
      default:
        return readingBody(state, view, inner, height);
    }
  };
  const body = bodyOf();
  const beside = side && about !== undefined ? aboutBeside(about, width - LIST_COLUMNS - 1, height) : [];
  const rows = Array.from({ length: height }, (_, row): Line => {
    const line: Line = [' ', ...(body.lines[row] ?? [])];
    return side ? [...fit(line, LIST_COLUMNS - 1), ['│ ', 'dim'], ...(beside[row] ?? [])] : line;
  });
  const lines = [titleLine(state, body.position, width), ...head, ...rows, ...below, ...(status ?? [statusOf(state, body.layout)]), footerOf(state, width)];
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
