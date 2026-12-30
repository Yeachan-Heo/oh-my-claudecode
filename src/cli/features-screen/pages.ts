/**
 * The reading pages of the `omc features` screen: details, confirmation, results, saving, diagnosis, help, menu and the
 * bundle detail page switch that gives the lines of a reading view.
 */

import { conflictsAfter } from '../../features/feature-panel/bundle-plan-assembly.js';
import type { ChangeResult, EffectKind, FeatureView, Finding, SwitchView } from '../../features/feature-panel/types.js';
import { padToWidth } from '../../utils/string-width.js';
import { BUNDLE_LOOKS, bundleDetailsPage } from './bundle.js';
import {
  APPLIES_TEXT,
  bar,
  effectLines,
  lookOf,
  LOOKS,
  Page,
  pointer,
  stateCell,
  STATE_WIDTH,
  SHORT_STATE_WIDTH,
  titleSpan,
  type Body,
  type Line,
  type Look,
  type Tone,
} from './layout.js';
import {
  bundlesStopped,
  conflictsOf,
  kindsText,
  placeOf,
  placeTexts,
  standaloneOf,
  waitingOf,
} from './rows.js';
import {
  changeText,
  controlsOf,
  effectsOf,
  effectsWhen,
  featureById,
  gapText,
  leftLine,
  modeText,
  openConditions,
  pendingAsChanges,
  pendingChanges,
  plural,
  SOURCE_TEXT,
  type LogEntry,
  type PendingChange,
  type ReadingView,
  type ScreenState,
  type View,
} from './state.js';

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
export function resultLines(page: Page, entries: readonly LogEntry[]): void {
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
export function resultCount(entries: ReadonlyArray<Pick<LogEntry, 'status'>>): string {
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

export function readingBody(state: ScreenState, view: ReadingView, width: number, height: number): Body {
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
