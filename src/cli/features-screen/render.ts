/**
 * Draws the `omc features` screen: a state and a size give the lines of one frame. Nothing here writes to the terminal.
 *
 * Every state has a sign and a word, so it reads the same without colour. A frame leaves the last column free: a character there
 * makes some terminals wrap the line or lose the character.
 */

import type { PanelModel } from '../../features/feature-panel/types.js';
import { padToWidth, stringWidth, truncateToWidth } from '../../utils/string-width.js';
import {
  aboutOf,
  boardOf,
  bundleRowsOf,
  homeRows,
  isSelectableBundle,
  isSelectableHome,
  pickRows,
  placeOf,
  selectableAt,
  waitingOf,
  type HomeRow,
} from './rows.js';
import {
  controlsOf,
  featureById,
  featuresIn,
  listItems,
  plural,
  type Layout,
  type Scope,
  type ScreenState,
  type View,
} from './state.js';
import {
  bundleAction,
  bundleBody,
  bundleLine,
  bundleState,
  foundBundleLine,
} from './bundle.js';
import {
  WIDE,
  aboutBelow,
  aboutBeside,
  bar,
  clean,
  clip,
  fit,
  isWide,
  lookOf,
  LOOKS,
  painter,
  pointer,
  stateCell,
  titleSpan,
  widthOf,
  wrap,
  Page,
  STATE_WIDTH,
  TITLE_WIDTH,
  NOTE_WIDTH,
  type Body,
  type Line,
  type Span,
  type Tone,
} from './layout.js';
import { readingBody, resultCount, resultLines } from './pages.js';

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

// ---- lists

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

/** The fewest columns that the place of a feature in a search needs; the title gives way to it. */
const WHERE_WIDTH = 12;
const NAME_WIDTH = 27;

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

// ---- the frame

/** A title under its parent. A parent that does not fit is shortened to its first words, then left out: the title itself is never cut for it. */
function under(parent: string, title: string, room: number): Line {
  const short = parent.replace(/ and .*$/, '');
  const shown = [parent, short].find((text) => stringWidth(` ${text} › ${title}`) <= room);
  return [' ', [shown === undefined ? '' : `${shown} › `, 'dim'], [title, 'strong']];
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
