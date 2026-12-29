/**
 * The lines of the screen's lists and which of them take the cursor. Every function is a pure function of the screen state: the
 * bundle numbers and states come from `bundleView`, the feature states from the model with the waiting changes applied. Nothing
 * here counts a state a second time, and nothing here changes the state.
 */

import { bundleView } from '../../features/feature-panel/bundle-plan.js';
import type {
  BundleChoice,
  BundleEntry,
  BundleView,
  Catalog,
  FeatureView,
  GroupId,
  PanelModel,
  PlanQuestion,
} from '../../features/feature-panel/types.js';
import {
  controlsOf,
  EFFECT_TEXT,
  featureById,
  featuresIn,
  modelNow,
  needsCheck,
  searchFeatures,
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
  rows.push({ kind: 'scope', scope: 'on', title: 'On now', count: now.features.filter((f) => f.state === 'on').length });
  rows.push({
    kind: 'scope',
    scope: 'check',
    title: 'On, but check the setup',
    count: now.features.filter(needsCheck).length,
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
    const features = now.features.filter((feature) => feature.group === group.id);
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
  | { kind: 'member'; control: Control; role: 'core' | 'route' | 'part' | 'addon' | 'uses'; choice?: string }
  | { kind: 'more'; choice: string; hidden: number };

export function isSelectableBundle(row: BundleRow): boolean {
  return row.kind !== 'heading';
}

/** Routes and needs show at least this many lines, and every one that is on. The rest is behind `more`. */
const VISIBLE_ROUTES = 3;

function routeOrder(a: Control, b: Control): number {
  const rank = (control: Control): number => (control.view.state === 'on' ? 0 : control.feature.missing.length === 0 && control.view.canToggle ? 1 : 2);
  return rank(a) - rank(b);
}

function memberRows(
  model: PanelModel,
  ids: readonly string[],
  role: 'route' | 'uses',
  limited: { choice: string; expanded: readonly string[] } | undefined,
): BundleRow[] {
  const controls = ids.flatMap((id) => controlOfSwitch(model, id) ?? []).sort(routeOrder);
  const choice = limited?.choice;
  const shown = limited === undefined || limited.expanded.includes(limited.choice) ? controls.length : Math.max(VISIBLE_ROUTES, controls.filter((c) => c.view.state === 'on').length);
  const rows: BundleRow[] = controls.slice(0, shown).map((control) => ({ kind: 'member', control, role, ...(choice === undefined ? {} : { choice }) }));
  if (choice !== undefined && controls.length > shown) rows.push({ kind: 'more', choice, hidden: controls.length - shown });
  return rows;
}

function choiceRows(model: PanelModel, choice: BundleChoice, expanded: readonly string[]): BundleRow[] {
  if (choice.pick === 'all') {
    const rows: BundleRow[] = [{ kind: 'heading', text: `Parts: ${choice.title}. Each one works without the others.` }];
    for (const member of choice.of) {
      const control = controlOfSwitch(model, member.feature);
      if (control !== undefined) rows.push({ kind: 'member', control, role: 'part', choice: choice.id });
    }
    return rows;
  }
  const heading = choice.pick === 'one' ? `Pick one: ${choice.title}` : `Pick at least one: ${choice.title}`;
  return [
    { kind: 'heading', text: heading },
    ...memberRows(
      model,
      choice.of.map((member) => member.feature),
      'route',
      { choice: choice.id, expanded },
    ),
  ];
}

/** The rows of a bundle, in the order of the screen: about, core, choices, uses, add-ons. */
export function bundleRowsOf(state: ScreenState, id: string, expanded: readonly string[]): BundleRow[] {
  const board = boardOf(state);
  const bundle = board.bundles.get(id);
  if (bundle === undefined) return [];
  const { now } = board;
  const rows: BundleRow[] = [{ kind: 'about', skills: bundle.skills }];
  if (bundle.core.length > 0) {
    rows.push({ kind: 'heading', text: 'Core' });
    for (const member of bundle.core) {
      const control = controlOfSwitch(now, member.feature);
      if (control !== undefined) rows.push({ kind: 'member', control, role: 'core' });
    }
  }
  for (const choice of bundle.choices) rows.push(...choiceRows(now, choice, expanded));
  bundle.uses.forEach((use, index) => {
    rows.push({ kind: 'heading', text: use.anyOf.length > 1 ? 'Also needs (one of)' : 'Also needs' });
    rows.push(...memberRows(now, use.anyOf, 'uses', { choice: `uses-${index + 1}`, expanded }));
  });
  if (bundle.addons.length > 0) {
    rows.push({ kind: 'heading', text: 'Add-ons' });
    for (const member of bundle.addons) {
      const control = controlOfSwitch(now, member.feature);
      if (control !== undefined) rows.push({ kind: 'member', control, role: 'addon' });
    }
  }
  return rows;
}

/** The rows of the bundle that the screen shows: `bundleRowsOf` for the bundle open in the state. */
export function bundleRows(state: ScreenState): BundleRow[] {
  const { view } = state;
  if (view.name !== 'bundle') return [];
  return bundleRowsOf(state, view.id, view.expanded);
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
// About: the text of the row under the cursor

export interface About {
  /** 'Core: ...' or 'Without it: ...'. */
  lead?: string;
  /** What it does: the guide text, or the summary when there is no guide. */
  body: string;
  when?: string;
  example?: string;
  after?: string;
  /** The `youNeed` of a bundle. */
  need?: string;
  /** What is missing, or the effects of the next change. */
  last: string;
  lastTone: 'dim' | 'warn';
}

function effectsText(features: readonly FeatureView[]): string {
  const kinds = new Set<string>();
  for (const feature of features) for (const effect of feature.effects) if (effect.when === 'on') kinds.add(EFFECT_TEXT[effect.kind]);
  return kinds.size === 0 ? 'no side effects' : [...kinds].join(' · ');
}

function aboutFeatureText(state: ScreenState, feature: FeatureView, lead?: string): About {
  const { catalog } = state;
  const guide = catalog.guides.features[feature.id];
  const change = state.pending.get(`feature:${feature.id}`);
  const missing = feature.missing[0];
  const last =
    missing !== undefined && feature.state === 'on'
      ? { text: `! ${missing}`, tone: 'warn' as const }
      : { text: change !== undefined ? `* ${change.to}` : `Turning it on: ${effectsText([feature])}`, tone: 'dim' as const };
  return {
    ...(lead === undefined ? {} : { lead }),
    body: guide?.does ?? feature.summary,
    ...(guide?.when === undefined ? {} : { when: guide.when }),
    ...(guide?.example === undefined ? {} : { example: guide.example }),
    ...(guide?.after === undefined ? {} : { after: guide.after }),
    last: last.text,
    lastTone: last.tone,
  };
}

/** The description of a bundle: what it does, when it helps, what it needs, and what is still open. */
export function aboutOfBundle(state: ScreenState, id: string): About | undefined {
  const board = boardOf(state);
  const bundle = board.bundles.get(id);
  const view = board.views.get(id);
  if (bundle === undefined || view === undefined) return undefined;
  const guide = board.catalog.guides.bundles[id];
  const members = membersOf(bundle).flatMap((switchId) => controlOfSwitch(board.now, switchId)?.feature ?? []);
  const notes = view.notes[0];
  return {
    body: guide?.does ?? view.summary,
    ...(guide?.when === undefined ? {} : { when: guide.when }),
    ...(guide?.after === undefined ? {} : { after: guide.after }),
    ...(guide?.youNeed === undefined ? {} : { need: guide.youNeed }),
    last: notes ?? (view.state === 'on' ? '' : `Turning it on: ${effectsText(members)}`),
    lastTone: notes === undefined ? 'dim' : 'warn',
  };
}

/** The text for the row under the cursor, or undefined for a row that has none. */
export function aboutOf(state: ScreenState): About | undefined {
  const { view } = state;
  switch (view.name) {
    case 'groups': {
      const rows = homeRows(state);
      const row = rows[selectableAt(rows, view.cursor, isSelectableHome)];
      return row?.kind === 'bundle' ? aboutOfBundle(state, row.bundle.id) : undefined;
    }
    case 'bundle': {
      const rows = bundleRows(state);
      const row = rows[selectableAt(rows, view.cursor, isSelectableBundle)];
      if (row?.kind === 'about') return aboutOfBundle(state, view.id);
      if (row?.kind !== 'member') return undefined;
      const bundle = boardOf(state).bundles.get(view.id);
      const entry = bundle === undefined ? undefined : [...bundle.core, ...bundle.choices.flatMap((c) => c.of), ...bundle.addons].find((m) => m.feature === row.control.feature.id);
      const lead = entry?.without === undefined ? undefined : `Without it: ${entry.without}`;
      return aboutFeatureText(state, row.control.feature, lead);
    }
    case 'list': {
      if (view.scope.kind === 'search') {
        const rows = searchRows(state);
        const row = rows[view.cursor];
        if (row?.kind === 'bundle') return aboutOfBundle(state, row.bundle.id);
        return row === undefined ? undefined : aboutFeatureText(state, row.feature);
      }
      const feature = featuresIn(boardOf(state).now, view.scope)[view.cursor];
      return feature === undefined ? undefined : aboutFeatureText(state, feature);
    }
    case 'pick': {
      const row = pickRows(state)[view.cursor];
      const feature = row === undefined ? undefined : boardOf(state).now.features.find((f) => f.id === row.feature);
      return feature === undefined ? undefined : aboutFeatureText(state, feature);
    }
    default:
      return undefined;
  }
}
