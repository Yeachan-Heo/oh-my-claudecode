/**
 * Bundle views of the `omc features` screen: the looks and counters of a bundle, its line in the home list, its rows and
 * its detail page.
 */

import type { BundleView } from '../../features/feature-panel/types.js';
import { padToWidth, stringWidth, truncateToWidth } from '../../utils/string-width.js';
import {
  effectLines,
  isWide,
  pointer,
  stateCell,
  titleSpan,
  STATE_WIDTH,
  SHORT_STATE_WIDTH,
  NOTE_WIDTH,
  TITLE_WIDTH,
  type Body,
  type Line,
  type Look,
  type Page,
  type Span,
} from './layout.js';
import {
  boardOf,
  bundleRowsOf,
  isSelectableBundle,
  LACKS,
  lacksOf,
  outlineOf,
  placeOf,
  savedViewOf,
  selectableAt,
  waitingOf,
  type BundleRow,
} from './rows.js';
import { featureById, gapText, type ScreenState, type View } from './state.js';

/** The state words of a bundle. A bundle that needs setup is on; a feature that needs a check may work all the same. */
export const BUNDLE_LOOKS: Record<BundleView['state'], Look> = {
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
export function bundleAction(state: ScreenState, view: BundleView): string {
  if (waitingOf(state, view.id) !== undefined) return 'undo';
  if (view.state === 'hand') return 'show the steps';
  return view.state === 'on' || view.state === 'setup' ? 'change' : 'turn on';
}

/**
 * One line of a bundle in the home list: sign, title, state, counter. The counter goes first when the line gets short, then the
 * state word. `side`: the description stands next to the list, which leaves no room for the counter.
 */
export function bundleLine(state: ScreenState, view: BundleView, selected: boolean, width: number, side: boolean): Line {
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
export function foundBundleLine(state: ScreenState, view: BundleView, selected: boolean, width: number): Line {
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

/** The bundle view: a line for the about row, the headings, each switch of the bundle and each `more`. */
export function bundleBody(state: ScreenState, view: Extract<View, { name: 'bundle' }>, width: number, height: number): Body {
  const rows = bundleRowsOf(state, view.id, view.expanded);
  const at = selectableAt(rows, view.cursor, isSelectableBundle);
  const lines = rows.map((row, index): Line => bundleRowLine(state, row, index === at, width));
  return {
    lines: lines.slice(view.top, view.top + height),
    layout: { page: height, maxScroll: Math.max(0, lines.length - height), anchors: [] },
    position: '',
  };
}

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

/** The whole description of a bundle: how it stands, what it is for, what turning it on does, and how to make it smaller. */
export function bundleDetailsPage(page: Page, state: ScreenState, id: string): void {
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

/** The state of a bundle in words, for example '◑ partly 1 of 2 · 0 of 9 add-ons'. The counter goes when the words need more than `room`. */
export function bundleState(state: ScreenState, view: BundleView, room: number): Line {
  const { sign, word, tones } = bundleLook(state, view);
  const saved = savedOf(state, view);
  const byHand = saved.byHand > 0 && saved.state === 'on' ? `, ${saved.byHand} by hand, not checked` : '';
  const counter = counterText(saved);
  const shapes = [`${byHand}${counter === '' ? '' : ` · ${counter}`}`, byHand, ''];
  const rest = shapes.find((text) => stringWidth(`${sign} ${word}${text}`) <= room) ?? '';
  return [[`${sign} ${word}`, ...tones], [rest, 'dim']];
}
