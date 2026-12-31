/**
 * The lines of the screen's lists and which of them take the cursor. Every function is a pure function of the screen state: the
 * bundle numbers and states come from `bundleView`, the feature states from the model with the waiting changes applied. Nothing
 * here counts a state a second time, and nothing here changes the state.
 */

import { bundleView } from '../../features/feature-panel/bundle-plan-state.js';
import { planBundle, type PlanLeft, type PlanQuestion, type PlanRow } from '../../features/feature-panel/bundle-plan.js';
import type {
  BundleChoice,
  BundleEntry,
  BundleMember,
  BundleView,
  Catalog,
  Effect,
  EffectKind,
  FeatureView,
  GroupId,
  OptionalTexts,
  PanelModel,
  StandaloneEntry,
} from '../../features/feature-panel/types.js';
import { EFFECT_ORDER } from '../../features/feature-panel/types.js';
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
  modelNow,
  needsCheck,
  plural,
  searchFeatures,
  stateWord,
  type Control,
  type PendingChange,
  type ScreenState,
} from './state.js';

/** The bundle and feature numbers of one state, computed once per waiting-change set. */
export interface Board {
  now: PanelModel;
  catalog: Catalog;
  views: Map<string, BundleView>;
  /** The title of the first bundle that lists a switch as a member: the home of a feature in search. */
  homes: Map<string, string>;
  bundles: Map<string, BundleEntry>;
}

const boards = new WeakMap<PanelModel, Board>();

export function boardOf(state: ScreenState): Board {
  const now = modelNow(state);
  const cached = boards.get(now);
  if (cached !== undefined && cached.catalog === state.catalog) return cached;
  const { catalog } = state;
  const views = new Map(catalog.bundles.map((bundle) => [bundle.id, bundleView(now, catalog, bundle.id)] as const));
  const homes = new Map<string, string>();
  for (const bundle of catalog.bundles) {
    for (const id of membersOf(bundle)) if (!homes.has(id)) homes.set(id, bundle.title);
  }
  const board: Board = { now, catalog, views, homes, bundles: new Map(catalog.bundles.map((bundle) => [bundle.id, bundle])) };
  boards.set(now, board);
  return board;
}

const NOTHING_WAITS: ScreenState['pending'] = new Map();

/** A bundle as it stands in the files, without the waiting changes. */
export function savedViewOf(state: ScreenState, id: string): BundleView | undefined {
  return boardOf({ ...state, pending: NOTHING_WAITS }).views.get(id);
}

/** Every switch id that a bundle names: core, routes and parts, add-ons and the `uses` lists. */
export function membersOf(bundle: BundleEntry): string[] {
  return [
    ...bundle.core.map((member) => member.feature),
    ...bundle.choices.flatMap((choice) => choice.of.map((member) => member.feature)),
    ...bundle.addons.map((member) => member.feature),
    ...bundle.uses.flatMap((use) => use.anyOf),
  ];
}

/** The control of a switch id: a feature, or `option:<name>` for a setting. */
export function controlOfSwitch(model: PanelModel, id: string): Control | undefined {
  if (id.startsWith('option:')) {
    const name = id.slice('option:'.length);
    for (const feature of model.features) {
      const found = controlsOf(feature).find((control) => control.isOption && 'option' in control.target && control.target.option === name);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const feature = featureById(model, id);
  return feature === undefined ? undefined : controlsOf(feature)[0];
}

export type MemberRole = 'core' | 'route' | 'part' | 'addon' | 'uses';

/** A feature in its bundle: the texts the bundle gives it and the part it plays there. */
export interface Placed {
  bundle: BundleEntry;
  role: Exclude<MemberRole, 'uses'>;
  member: BundleMember & OptionalTexts;
}

function placesIn(bundle: BundleEntry): Placed[] {
  return [
    ...bundle.core.map((member): Placed => ({ bundle, role: 'core', member })),
    ...bundle.choices.flatMap((choice) => choice.of.map((member): Placed => ({ bundle, role: choice.pick === 'all' ? 'part' : 'route', member }))),
    ...bundle.addons.map((member): Placed => ({ bundle, role: 'addon', member })),
  ];
}

/** Where a feature has its home: every feature is listed by one bundle, or stands alone. */
export function placeOf(catalog: Catalog, id: string): Placed | undefined {
  for (const bundle of catalog.bundles) {
    const place = placesIn(bundle).find(({ member }) => member.feature === id);
    if (place !== undefined) return place;
  }
  return undefined;
}

export function standaloneOf(catalog: Catalog, id: string): StandaloneEntry | undefined {
  return catalog.standalone.find((entry) => entry.feature === id);
}

/** The switch of a member. A feature that the panel cannot switch itself, but that has options here, is switched by them. */
function memberControl(model: PanelModel, member: BundleMember): Control | undefined {
  const own = controlOfSwitch(model, member.feature);
  if (own === undefined || own.view.canToggle || member.options === undefined) return own;
  const options = member.options.flatMap(({ name }) => controlOfSwitch(model, `option:${name}`) ?? []);
  return options.find((option) => option.view.state !== 'on') ?? options[0] ?? own;
}

/** Opens the note of a feature that lacks something. */
export const LACKS = 'Needs first: ';

/** What a member's sign and word do not say: another mode, a value from elsewhere, or what it lacks. */
function memberNote(model: PanelModel, control: Control, member: BundleMember | undefined): string | undefined {
  const { view, feature } = control;
  if (view.state === 'custom' || view.storedCustom === true) return 'Holds a value the panel does not know.';
  const wanted = control.isOption ? member?.options?.find(({ name }) => control.key === `option:${name}`)?.mode : member?.mode;
  const mode = view.mode ?? 'on';
  if (view.state === 'on' && wanted !== undefined && mode !== wanted) return `On, ${mode}; the bundle uses ${wanted}.`;
  if (view.held !== undefined) return view.held;
  if (view.oldInSession === true) return 'This session still holds an earlier value; start a new session.';
  if (!view.canToggle) return 'Set by hand; Enter shows how.';
  // The gaps of the model with the waiting changes: a need that a waiting switch meets is no gap (withPending takes it out).
  const gap = feature.gaps[0];
  return gap === undefined ? undefined : `${LACKS}${gapText(model, gap)}`;
}

/** Who turned a bundle's switches on or off while they wait: all on, all off, or both. */
export function waitingOf(state: ScreenState, id: string): 'on' | 'off' | 'edited' | undefined {
  const mine = [...state.pending.values()].filter((change: PendingChange) => change.bundle === id);
  if (mine.length === 0) return undefined;
  const ons = mine.filter((change) => change.to === 'on').length;
  if (ons === mine.length) return 'on';
  return ons === 0 ? 'off' : 'edited';
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Home: the starter section and the areas

export type HomeRow =
  | { kind: 'gap' }
  | { kind: 'scope'; scope: 'on' | 'check'; title: string; count: number }
  | { kind: 'starter'; title: string }
  | { kind: 'area'; id: GroupId; title: string; on: number; total: number }
  | { kind: 'bundle'; place: 'starter' | 'area'; bundle: BundleView; waiting?: 'on' | 'off' | 'edited' };

export function isSelectableHome(row: HomeRow): boolean {
  return row.kind === 'scope' || row.kind === 'area' || row.kind === 'bundle';
}

export function homeRows(state: ScreenState): HomeRow[] {
  const { now, catalog, views } = boardOf(state);
  const rows: HomeRow[] = [];
  // The two counters count the saved features, as the lists they open do; waiting changes show in the lists with their marks.
  rows.push({ kind: 'scope', scope: 'on', title: 'On now', count: featuresIn(state.model, { kind: 'on' }).length });
  rows.push({
    kind: 'scope',
    scope: 'check',
    title: 'On, but check the setup',
    count: featuresIn(state.model, { kind: 'check' }).length,
  });
  rows.push({ kind: 'starter', title: 'Good to start with' });
  const starters = catalog.bundles
    .filter((bundle) => bundle.starter !== undefined)
    .sort((a, b) => (a.starter ?? 0) - (b.starter ?? 0));
  for (const bundle of starters) {
    rows.push({ kind: 'bundle', place: 'starter', bundle: views.get(bundle.id) as BundleView, waiting: waitingOf(state, bundle.id) });
  }
  for (const group of now.groups) {
    rows.push({ kind: 'gap' });
    // The counter of an area counts the saved features, as the list that it opens does.
    const features = featuresIn(state.model, { kind: 'group', id: group.id });
    rows.push({
      kind: 'area',
      id: group.id,
      title: group.title,
      on: features.filter((feature) => feature.state === 'on').length,
      total: features.length,
    });
    for (const bundle of catalog.bundles.filter((candidate) => candidate.group === group.id)) {
      rows.push({ kind: 'bundle', place: 'area', bundle: views.get(bundle.id) as BundleView, waiting: waitingOf(state, bundle.id) });
    }
  }
  return rows;
}

/** The row index of the nth row that takes the cursor, or -1. */
export function selectableAt<T extends { kind: string }>(rows: readonly T[], cursor: number, selectable: (row: T) => boolean): number {
  let seen = -1;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (row === undefined || !selectable(row)) continue;
    seen += 1;
    if (seen === cursor) return index;
  }
  return -1;
}

export function selectableCount<T>(rows: readonly T[], selectable: (row: T) => boolean): number {
  return rows.filter(selectable).length;
}

/** Index of the row that a cursor shows at the top of its section: the header, when the cursor is the first row under it. */
function sectionTop(rows: readonly { kind: string }[], at: number): number {
  for (let index = at - 1; index >= 0; index--) {
    const row = rows[index];
    if (row === undefined) break;
    if (row.kind === 'starter' || row.kind === 'area' || row.kind === 'heading') return index;
    if (row.kind !== 'gap' && row.kind !== 'scope') break;
  }
  return at;
}

/** Keeps the row of the cursor on the screen, and its section header too when the cursor is the first row under it. */
function followTop(rows: readonly { kind: string }[], at: number, top: number, height: number): number {
  if (at < 0) return top;
  const header = sectionTop(rows, at);
  let target = top;
  if (at < top) target = header;
  else if (at >= top + height) target = Math.max(0, at - height + 1);
  if (header < target && at - header < height) target = header;
  return Math.max(0, Math.min(target, at));
}

/** The first visible row of the home list after the cursor moved. `top` changes only when the cursor would leave the screen. */
export function homeTop(rows: readonly HomeRow[], cursor: number, top: number, height: number): number {
  return followTop(rows, selectableAt(rows, cursor, isSelectableHome), top, height);
}

/** The row index where each section starts, for Tab: its first bundle, or its own row when the area has no bundles. */
export function sectionStarts(rows: readonly HomeRow[]): number[] {
  const starts: number[] = [];
  rows.forEach((row, index) => {
    if (row.kind === 'starter') starts.push(index + 1);
    if (row.kind === 'area') {
      const next = rows[index + 1];
      starts.push(next !== undefined && next.kind === 'bundle' ? index + 1 : index);
    }
  });
  return starts;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Bundle: the rows inside one bundle

export type BundleRow =
  | { kind: 'about'; skills: string[] }
  | { kind: 'heading'; text: string }
  | { kind: 'member'; control: Control; role: MemberRole; choice?: string; note?: string }
  | { kind: 'more'; choice: string; hidden: number };

export function isSelectableBundle(row: BundleRow): boolean {
  return row.kind !== 'heading';
}

/** Routes and needs show at least this many lines, every one that is on in the files, and every one with a change waiting. The rest is behind `more`. */
const VISIBLE_ROUTES = 3;

/** Which models a bundle's lists read: the order and the number of visible rows come from the saved files, the states and notes from the model with the waiting changes. */
interface Lists {
  now: PanelModel;
  saved: PanelModel;
  pending: ScreenState['pending'];
}

/** The sort of a route: the ones that are on first, then the ones that are ready, then the ones that need setup. */
function routeRank(control: Control | undefined): number {
  if (control === undefined) return 3;
  return control.view.state === 'on' ? 0 : control.feature.missing.length === 0 && control.view.canToggle ? 1 : 2;
}

function memberRow(model: PanelModel, member: BundleMember, role: MemberRole, choice?: string): Array<Extract<BundleRow, { kind: 'member' }>> {
  const control = memberControl(model, member);
  if (control === undefined) return [];
  const note = memberNote(model, control, member);
  return [{ kind: 'member', control, role, ...(choice === undefined ? {} : { choice }), ...(note === undefined ? {} : { note }) }];
}

/** Routes, or the features of a need, in the order of the saved files: the first few, and `more` for the rest. A route with a change waiting is always shown, in its place. */
function limitedRows(lists: Lists, members: readonly BundleMember[], role: 'route' | 'uses', choice: string, expanded: readonly string[]): BundleRow[] {
  const { now, saved, pending } = lists;
  const ranked = members
    .map((member) => ({ member, saved: memberControl(saved, member), now: memberControl(now, member) }))
    .sort((a, b) => routeRank(a.saved) - routeRank(b.saved));
  const onInFiles = ranked.filter(({ saved: control }) => control?.view.state === 'on').length;
  const shown = expanded.includes(choice) ? ranked.length : Math.max(VISIBLE_ROUTES, onInFiles);
  const rows: BundleRow[] = [];
  let hidden = 0;
  ranked.forEach(({ member, saved: savedControl, now: nowControl }, position) => {
    const waiting = [savedControl, nowControl].some((control) => control !== undefined && pending.has(control.key));
    if (position < shown || waiting) rows.push(...memberRow(now, member, role, choice));
    else hidden += 1;
  });
  if (hidden > 0) rows.push({ kind: 'more', choice, hidden });
  return rows;
}

function choiceRows(lists: Lists, choice: BundleChoice, expanded: readonly string[]): BundleRow[] {
  if (choice.pick === 'all') {
    return [
      { kind: 'heading', text: `Parts: ${choice.title}. Each one works without the others.` },
      ...choice.of.flatMap((member) => memberRow(lists.now, member, 'part', choice.id)),
    ];
  }
  const heading = choice.pick === 'one' ? `Pick one: ${choice.title}` : `Pick at least one: ${choice.title}`;
  return [{ kind: 'heading', text: heading }, ...limitedRows(lists, choice.of, 'route', choice.id, expanded)];
}

/** The rows of a bundle, in the order of the screen: about, core, choices, uses, add-ons. */
export function bundleRowsOf(state: ScreenState, id: string, expanded: readonly string[]): BundleRow[] {
  const board = boardOf(state);
  const bundle = board.bundles.get(id);
  if (bundle === undefined) return [];
  const { now } = board;
  const lists: Lists = { now, saved: state.model, pending: state.pending };
  const rows: BundleRow[] = [{ kind: 'about', skills: bundle.skills }];
  if (bundle.core.length > 0) {
    rows.push({ kind: 'heading', text: 'Core' });
    rows.push(...bundle.core.flatMap((member) => memberRow(now, member, 'core')));
  }
  for (const choice of bundle.choices) rows.push(...choiceRows(lists, choice, expanded));
  bundle.uses.forEach((use, index) => {
    rows.push({ kind: 'heading', text: use.anyOf.length > 1 ? 'Also needs (one of)' : 'Also needs' });
    rows.push(...limitedRows(lists, use.anyOf.map((feature) => ({ feature })), 'uses', `uses-${index + 1}`, expanded));
  });
  if (bundle.addons.length > 0) {
    rows.push({ kind: 'heading', text: 'Add-ons' });
    rows.push(...bundle.addons.flatMap((member) => memberRow(now, member, 'addon')));
  }
  return rows;
}

/** The rows of the bundle that the screen shows: `bundleRowsOf` for the bundle open in the state. */
export function bundleRows(state: ScreenState): BundleRow[] {
  const { view } = state;
  if (view.name !== 'bundle') return [];
  return bundleRowsOf(state, view.id, view.expanded);
}

/** The keys of the lists in a bundle that show `more`: a route list or a `uses` list, named the way `more` names them. */
export function limitedKeysOf(bundle: BundleEntry): string[] {
  return [...bundle.choices.filter((choice) => choice.pick !== 'all').map((choice) => choice.id), ...bundle.uses.map((_, index) => `uses-${index + 1}`)];
}

/** A row's identity inside its bundle view: the same row keeps its key while the rows around it change. */
export function rowKey(row: BundleRow): string {
  switch (row.kind) {
    case 'about':
      return 'about';
    case 'heading':
      return `heading:${row.text}`;
    case 'member':
      return row.control.key;
    case 'more':
      return `more:${row.choice}`;
  }
}

export function bundleTop(rows: readonly BundleRow[], cursor: number, top: number, height: number): number {
  return followTop(rows, selectableAt(rows, cursor, isSelectableBundle), top, height);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Pick: the routes of one question

export interface PickRow {
  feature: string;
  title: string;
  ready: boolean;
  missing?: string;
  picked: boolean;
}

export function pickRows(state: ScreenState): PickRow[] {
  const { view } = state;
  if (view.name !== 'pick') return [];
  const words = view.query.toLowerCase().split(/\s+/).filter((word) => word !== '');
  const rows = view.question.options
    .filter((option) => words.every((word) => option.title.toLowerCase().includes(word) || option.feature.includes(word)))
    .map((option): PickRow => ({
      feature: option.feature,
      title: option.title,
      ready: option.ready,
      ...(option.missing[0] === undefined ? {} : { missing: option.missing[0] }),
      picked: view.picked.includes(option.feature),
    }));
  return [...rows.filter((row) => row.ready), ...rows.filter((row) => !row.ready)];
}

export function pickQuestion(state: ScreenState): PlanQuestion | undefined {
  return state.view.name === 'pick' ? state.view.question : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Search: bundles first, then features; each one once

export type SearchRow = { kind: 'bundle'; bundle: BundleView } | { kind: 'feature'; feature: FeatureView; home: string };

function bundleMatches(board: Board, query: string): BundleView[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== '');
  if (words.length === 0) return [];
  const scored = [...board.views.values()].map((view) => {
    const bundle = board.bundles.get(view.id);
    const guide = board.catalog.guides.bundles[view.id];
    const texts: Array<[string, number]> = [
      [view.title, 0],
      [view.id, 2],
      [view.summary, 3],
      [[guide?.does, guide?.when, guide?.after].filter((text) => text !== undefined).join(' '), 4],
    ];
    if (bundle === undefined) return { view, score: Number.POSITIVE_INFINITY };
    const rank = (word: string): number => {
      const hit = texts.find(([text]) => text.toLowerCase().includes(word));
      if (hit === undefined) return Number.POSITIVE_INFINITY;
      return texts[0]?.[0].toLowerCase().startsWith(word) ? 0 : hit[1];
    };
    return { view, score: words.reduce((sum, word) => sum + rank(word), 0) };
  });
  return scored
    .filter((match) => Number.isFinite(match.score))
    .sort((a, b) => a.score - b.score)
    .map((match) => match.view);
}

export function searchRows(state: ScreenState): SearchRow[] {
  const { view } = state;
  if (view.name !== 'list' || view.scope.kind !== 'search') return [];
  const query = view.scope.query;
  const board = boardOf(state);
  const bundles: SearchRow[] = bundleMatches(board, query).map((bundle) => ({ kind: 'bundle', bundle }));
  const features: SearchRow[] = searchFeatures(board.now.features, query, (id) => {
    const guide = board.catalog.guides.features[id];
    return guide === undefined ? '' : [guide.does, guide.when, guide.after].join(' ');
  }).map((feature) => ({ kind: 'feature', feature, home: board.homes.get(feature.id) ?? 'single feature' }));
  return [...bundles, ...features];
}

// ---------------------------------------------------------------------------------------------------------------------------------
// What a bundle does when it is turned on, and what it still lacks

/** For example 'costs money · sends data', the most serious kinds first. */
export function kindsText(effects: ReadonlyArray<Pick<Effect, 'kind'>>): string {
  const kinds = EFFECT_ORDER.filter((kind) => effects.some((effect) => effect.kind === kind));
  return kinds.length === 0 ? 'no side effects' : kinds.map((kind) => EFFECT_TEXT[kind]).join(' · ');
}

/** The plan of turning a bundle on, read from the saved state. Routes are the user's choice, so they are told apart from the rest. */
export interface Outline {
  rows: PlanRow[];
  left: PlanLeft[];
  byHand: Array<{ id: string; title: string; howTo: string }>;
  questions: PlanQuestion[];
}

export function outlineOf(state: ScreenState, id: string): Outline {
  const { model, catalog } = state;
  const asked = planBundle(model, catalog, id, 'on');
  const { questions } = asked;
  // A plan with an open question lists no changes. The first route stands in for the answer, and is left out of the result.
  const picks = questions.flatMap(({ options }) => options.slice(0, 1).map(({ feature }) => feature));
  const plan = picks.length === 0 ? asked : planBundle(model, catalog, id, 'on', { picks });
  return { rows: plan.rows.filter((row) => !picks.includes(row.id)), left: plan.left, byHand: plan.byHand, questions };
}

/** The effect kinds of turning a bundle on. The ones that only some routes have are named apart: they depend on the pick. */
function turningOnText(state: ScreenState, { rows, questions }: Outline): string {
  const sure: Array<Pick<Effect, 'kind'>> = rows.flatMap((row) => row.effects);
  const maybe: Array<Pick<Effect, 'kind'>> = [];
  for (const { options } of questions) {
    const kindsOf = options.map(({ feature }): Set<EffectKind> => {
      const view = featureById(state.model, feature);
      return new Set(view === undefined ? [] : effectsWhen(view, 'on').map(({ kind }) => kind));
    });
    for (const kind of EFFECT_ORDER) {
      if (kindsOf.every((kinds) => kinds.has(kind))) sure.push({ kind });
      else if (kindsOf.some((kinds) => kinds.has(kind))) maybe.push({ kind });
    }
  }
  const extra = maybe.filter(({ kind }) => !sure.some((effect) => effect.kind === kind));
  return `Turning it on: ${kindsText(sure)}${extra.length === 0 ? '' : `; your pick may add: ${kindsText(extra)}`}`;
}

/** Why a bundle does not work yet: first the required places where nothing is on, then what the switches that are on lack. */
export function lacksOf(state: ScreenState, id: string): string[] {
  const { now, bundles, views } = boardOf(state);
  const bundle = bundles.get(id);
  const view = views.get(id);
  if (bundle === undefined || (view?.state !== 'partly' && view?.state !== 'setup')) return [];
  const controls = (members: readonly BundleMember[]): Control[] => members.flatMap((member) => memberControl(now, member) ?? []);
  const isOn = ({ view: { state: value } }: Control): boolean => value === 'on';
  const titles = (list: readonly Control[]): string => `${list.slice(0, 3).map(({ feature }) => feature.title).join(', ')}${list.length > 3 ? ` and ${list.length - 3} more` : ''}`;
  const lacks = (control: Control): string[] => {
    if (control.view.state === 'custom') return [`${control.feature.title} holds a value the panel does not know.`];
    if (!isOn(control)) return [];
    return control.feature.gaps
      .filter((gap) => gap.kind !== 'unchecked')
      .map((gap) => `${control.feature.title}: ${gapText(now, gap)}`);
  };
  const off: string[] = [];
  const open: string[] = [];
  for (const control of controls(bundle.core)) {
    if (control.view.state !== 'on' && control.view.state !== 'custom' && !control.feature.offeredByHand) off.push(`${control.feature.title} is not on.`);
    open.push(...lacks(control));
  }
  const groups = [
    ...bundle.choices.map((choice) => ({ all: choice.pick === 'all', none: `Nothing is on under "${choice.title}".`, members: controls(choice.of) })),
    ...bundle.uses.map((use) => {
      const members = controls(use.anyOf.map((feature) => ({ feature })));
      return { all: false, none: `${members.length === 1 ? 'Not on' : 'None is on'}: ${titles(members)}.`, members };
    }),
  ];
  for (const { all, none, members } of groups) {
    if (!members.some((control) => control.view.state === 'on' || control.view.state === 'custom' || control.feature.offeredByHand)) off.push(none);
    // One route that works is enough; a part is not replaced by another part.
    const works = members.some((control) => isOn(control) && lacks(control).length === 0);
    if (all || !works) open.push(...members.flatMap(lacks));
  }
  return [...off, ...open];
}

/** The bundles that work now and stop when this change is saved. A bundle that is turned off as a whole is not one of them. */
export function bundlesStopped(state: ScreenState, change: PendingChange): string[] {
  const { control, to } = change;
  if (control.isOption || to === 'on' || (to === 'reset' && control.view.whenUnset.state === 'on')) return [];
  const { catalog, views } = boardOf(state);
  const { id } = control.feature;
  return catalog.bundles.flatMap((bundle) => {
    const wholeBundle = change.bundle === bundle.id && state.plans.get(bundle.id)?.to === 'off';
    const required = [...bundle.core, ...bundle.choices.flatMap((choice) => (choice.pick === 'all' ? [] : choice.of))].some(({ feature }) => feature === id);
    if (wholeBundle || (!required && !bundle.uses.some(({ anyOf }) => anyOf.includes(id)))) return [];
    const after = views.get(bundle.id)?.state;
    const stops = savedViewOf(state, bundle.id)?.state === 'on' && (after === 'partly' || after === 'off');
    return stops ? [bundle.title] : [];
  });
}

/** The features that are on and get in the way of this one, each with the sentence that says how. */
export function conflictsOf(state: ScreenState, id: string): Array<{ title: string; text: string }> {
  const { now, catalog } = boardOf(state);
  return catalog.conflicts.flatMap(({ a, b, text }) => {
    if (a !== id && b !== id) return [];
    const other = featureById(now, a === id ? b : a);
    return other?.state === 'on' ? [{ title: other.title, text }] : [];
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// About: the text of the row under the cursor

export interface About {
  title: string;
  /** 'Core: ...' or 'Without it: ...'. */
  lead?: string;
  /** 'Starts on: ...' or 'Starts off: ...': why the bundle turns it on, or does not. */
  reason?: string;
  /** What it does: the guide text, or the summary when there is no guide. */
  body: string;
  when?: string;
  example?: string;
  after?: string;
  /** The `youNeed` of a bundle. */
  need?: string;
  /** What stands in the way of the switch: a need that is not met, another mode, a value from elsewhere. */
  note?: string;
  /** The bundle that lists the feature, in lists that are not a bundle. */
  home?: string;
  /** What Enter shows. */
  enter?: string;
  /** What is missing, or the effects of the next change. */
  last: string;
  lastTone: 'dim' | 'warn';
}

/** The line that matters next for a switch: the change that waits, what is missing, or what a change would do. */
function nextOf(state: ScreenState, control: Control): Pick<About, 'last' | 'lastTone'> {
  const { view, feature } = control;
  const change = state.pending.get(control.key);
  if (change !== undefined) {
    const { view: saved } = controlOfSwitch(state.model, control.isOption ? control.key : feature.id) ?? control;
    const stopped = bundlesStopped(state, change).map((title) => `${title} stops working`);
    const does = stopped.length === 0 ? kindsText(effectsOf(change)) : stopped.join(', ');
    return { last: `* ${stateWord(saved)} → ${changeText(change)}: ${does}`, lastTone: 'dim' };
  }
  if (!control.isOption && needsCheck(feature)) {
    const [first, ...others] = feature.gaps.map((gap) => gapText(state.model, gap));
    return { last: `! ${first}${others.length > 0 ? ` (+${others.length} more)` : ''}`, lastTone: 'warn' };
  }
  if (!view.canToggle) return { last: 'Set by hand; Enter shows how.', lastTone: 'dim' };
  if (view.state !== 'on') return { last: `Turning it on: ${kindsText(effectsWhen(view, 'on'))}`, lastTone: 'dim' };
  const off = effectsWhen(view, 'off');
  return { last: off.length === 0 ? `While it is on: ${kindsText(effectsWhen(view, 'on'))}` : `Turning it off: ${kindsText(off)}`, lastTone: 'dim' };
}

function aboutControl(state: ScreenState, control: Control, texts: Pick<About, 'lead' | 'reason' | 'note' | 'home'> = {}): About {
  const { feature } = control;
  const guide = state.catalog.guides.features[feature.id];
  const next = nextOf(state, control);
  return {
    title: feature.title,
    ...texts,
    body: guide?.does ?? feature.summary,
    ...(guide?.when === undefined ? {} : { when: guide.when }),
    ...(guide?.example === undefined ? {} : { example: guide.example }),
    ...(guide?.after === undefined ? {} : { after: guide.after }),
    enter: 'all of it',
    ...next,
    // The last line already says the missing need, or says the same thing: then the note goes. Any other note stays.
    ...(texts.note !== undefined && (texts.note === next.last || (texts.note.startsWith(LACKS) && next.last.startsWith('!'))) ? { note: undefined } : {}),
  };
}

/** What a bundle says about one of its members: what is lost without it, and why it comes on with the bundle or stays off. */
export function placeTexts({ role, member }: Placed): Pick<About, 'lead' | 'reason'> {
  const reason = member.startsOff !== undefined ? `Starts off: ${member.startsOff}` : member.onBecause !== undefined ? `Starts on: ${member.onBecause}` : undefined;
  const lead = role === 'core' ? 'Core: the bundle does not work without it.' : member.without === undefined ? undefined : `Without it: ${member.without}`;
  return { ...(lead === undefined ? {} : { lead }), ...(reason === undefined ? {} : { reason }) };
}

function bundleNext(state: ScreenState, id: string, view: BundleView): Pick<About, 'last' | 'lastTone'> {
  const mine = [...state.pending.values()].filter((change) => change.bundle === id);
  if (mine.length > 0) return { last: `* ${plural(mine.length, 'change')} not saved yet: ${kindsText(mine.flatMap(effectsOf))}`, lastTone: 'dim' };
  const problems = [...view.notes, ...lacksOf(state, id)];
  if (problems[0] !== undefined) return { last: `! ${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ''}`, lastTone: 'warn' };
  if (view.state === 'hand') return { last: 'Set by hand; Space shows the steps.', lastTone: 'dim' };
  if (view.state !== 'on') return { last: turningOnText(state, outlineOf(state, id)), lastTone: 'dim' };
  const { now, bundles } = boardOf(state);
  const bundle = bundles.get(id);
  const on = (bundle === undefined ? [] : membersOf(bundle)).flatMap((member) => featureById(now, member) ?? []).filter((feature) => feature.state === 'on');
  return { last: `While it is on: ${kindsText(on.flatMap((feature) => effectsWhen(feature, 'on')))}`, lastTone: 'dim' };
}

/** The description of a bundle: what it does, when it helps, what it needs, and what is still open. */
export function aboutOfBundle(state: ScreenState, id: string): About | undefined {
  const board = boardOf(state);
  const view = board.views.get(id);
  if (view === undefined) return undefined;
  const guide = board.catalog.guides.bundles[id];
  return {
    title: view.title,
    body: guide?.does ?? view.summary,
    ...(guide?.when === undefined ? {} : { when: guide.when }),
    ...(guide?.after === undefined ? {} : { after: guide.after }),
    ...(guide?.youNeed === undefined ? {} : { need: guide.youNeed }),
    enter: 'what is in it',
    ...bundleNext(state, id, view),
  };
}

/** The text for the row under the cursor, or undefined for a row that has none. */
export function aboutOf(state: ScreenState): About | undefined {
  const { view, catalog } = state;
  switch (view.name) {
    case 'groups': {
      const rows = homeRows(state);
      const row = rows[selectableAt(rows, view.cursor, isSelectableHome)];
      if (row?.kind === 'bundle') return aboutOfBundle(state, row.bundle.id);
      const plain = (title: string, body: string): About => ({ title, body, enter: 'the list', last: '', lastTone: 'dim' });
      if (row?.kind === 'area') return plain(row.title, 'Every feature of this area, one by one, also the ones that are in no bundle.');
      if (row?.kind !== 'scope') return undefined;
      return plain(
        row.title,
        row.scope === 'on'
          ? 'Every feature that is on, from all areas.'
          : 'Features that are on but lack something, or need a check that the panel cannot do itself. Each one says what to do.',
      );
    }
    case 'bundle': {
      const rows = bundleRows(state);
      const row = rows[selectableAt(rows, view.cursor, isSelectableBundle)];
      if (row?.kind === 'about') {
        const about = aboutOfBundle(state, view.id);
        return about === undefined ? undefined : { ...about, enter: 'all of it' };
      }
      if (row?.kind === 'more') {
        return { title: `${row.hidden} more`, body: 'Space shows the rest of this list.', last: '', lastTone: 'dim' };
      }
      if (row?.kind !== 'member') return undefined;
      const { control, note } = row;
      const place = placeOf(catalog, control.feature.id);
      const texts =
        row.role !== 'uses' && place !== undefined ? placeTexts(place) : { lead: `Needed here${place === undefined ? '' : `; it belongs to: ${place.bundle.title}`}.` };
      return aboutControl(state, control, { ...texts, ...(note === undefined ? {} : { note }) });
    }
    case 'list': {
      const item = listItems(state, view)[view.cursor];
      if (item === undefined) return undefined;
      if (item.kind === 'bundle') return aboutOfBundle(state, item.id);
      // The feature as it reads with the waiting changes: a need that a waiting switch meets is no gap.
      const now = featureById(boardOf(state).now, item.feature.id);
      const [control] = now === undefined ? [] : controlsOf(now);
      if (control === undefined) return undefined;
      const place = placeOf(catalog, item.feature.id);
      const note = memberNote(boardOf(state).now, control, place?.member);
      return aboutControl(state, control, { ...(place === undefined ? {} : { home: place.bundle.title }), ...(note === undefined ? {} : { note }) });
    }
    case 'pick': {
      const row = pickRows(state)[view.cursor];
      const control = row === undefined ? undefined : controlOfSwitch(boardOf(state).now, row.feature);
      if (row === undefined || control === undefined) return undefined;
      const startsOff = view.question.options.find(({ feature }) => feature === row.feature)?.startsOff;
      const texts = { ...(startsOff === undefined ? {} : { reason: startsOff }), ...(row.missing === undefined ? {} : { note: `${LACKS}${row.missing}` }) };
      // Enter goes on with the question here, so it opens no description.
      return { ...aboutControl(state, control, texts), enter: undefined };
    }
    default:
      return undefined;
  }
}
