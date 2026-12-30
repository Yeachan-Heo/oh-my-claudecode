/**
 * The saved state of a bundle: its places, values and notes, and the view that the list, the screen and the JSON show.
 * Everything here is a pure function of the panel model and the catalog: nothing is written.
 */

import { REGISTRY } from './registry.js';
import type {
  BundleEntry,
  BundleMember,
  BundlePick,
  BundleView,
  Catalog,
  FeatureEntry,
  FeatureView,
  OptionalTexts,
  PanelModel,
  SwitchId,
  SwitchView,
} from './types.js';

export const SESSION_OLD_NOTE = 'This session still holds an earlier value; start a new session. If your shell sets it, change it there.';

// ---------------------------------------------------------------------------------------------------------------------------------
// Lookups

export function viewOf(model: PanelModel, id: string): FeatureView {
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) throw new Error(`unknown feature: ${id}`);
  return view;
}

export interface OptionLookup {
  id: SwitchId;
  title: string;
  owner: string;
  view: SwitchView;
}

export function optionOf(model: PanelModel, name: string): OptionLookup {
  for (const feature of model.features) {
    for (const setting of feature.settings) {
      if (setting.kind === 'option' && setting.name === name && setting.control !== undefined) {
        return { id: `option:${name}`, title: setting.title ?? name, owner: feature.id, view: setting.control };
      }
    }
  }
  throw new Error(`unknown setting: ${name}`);
}

export function entryOf(id: string): FeatureEntry | undefined {
  return REGISTRY.features.find((candidate) => candidate.id === id);
}

function bundleOf(catalog: Catalog, id: string): BundleEntry {
  const bundle = catalog.bundles.find((candidate) => candidate.id === id);
  if (bundle === undefined) throw new Error(`unknown bundle: ${id}`);
  return bundle;
}

/** The title of a switch id: a feature's title, or an option's title. */
export function titleOfId(model: PanelModel, id: SwitchId): string {
  if (id.startsWith('option:')) return optionOf(model, id.slice('option:'.length)).title;
  return viewOf(model, id).title;
}

/** `A, B or C`, or the first three and `and N more`. */
export function listTitles(titles: string[]): string {
  const first = titles.slice(0, 3);
  const more = titles.length - first.length;
  if (more > 0) return `${first.join(', ')} and ${more} more`;
  if (first.length <= 1) return first.join('');
  return `${first.slice(0, -1).join(', ')} or ${first[first.length - 1]}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Members and their values

/** One feature of a bundle, with the place it sits in. `mode` is the mode the bundle turns on: its own, or for `uses` its home's. */
export interface Member {
  role: 'core' | 'route' | 'part' | 'addon' | 'uses';
  feature: string;
  spec?: BundleMember & OptionalTexts;
  mode?: string;
}

type Value = 'ok' | 'hand' | 'custom' | 'off';

interface Place {
  kind: 'core' | 'choice' | 'uses';
  pick: BundlePick;
  members: Member[];
  value: Value;
}

export function optionsOf(m: Member): NonNullable<BundleMember['options']> {
  return m.spec?.options ?? [];
}

/** A manual feature with options: its state is the state of its options, and the panel cannot switch it. */
export function manualWithOptions(m: Member): boolean {
  return entryOf(m.feature)?.switch.kind === 'manual' && optionsOf(m).length > 0;
}

/**
 * The NOTIFY reader never answers: with the variable unset, the config file may still send. So a notify that is on or depends is written
 * off; a reset would leave it sending.
 */
export function readerCannotTell(model: PanelModel, m: Member): boolean {
  const { state } = viewOf(model, m.feature);
  return entryOf(m.feature)?.reader === 'NOTIFY' && (state === 'on' || state === 'depends');
}

/** A manual feature with options is never `hand` by its own switch: its options are the switches. */
export function offeredByHandOf(model: PanelModel, m: Member): boolean {
  return !manualWithOptions(m) && viewOf(model, m.feature).offeredByHand;
}

/** `on`, `off` or `custom` of a member. `depends` counts as off. A manual feature with options is on when all of them are. */
export function memberState(model: PanelModel, m: Member): 'on' | 'off' | 'custom' {
  if (manualWithOptions(m)) {
    const states = optionsOf(m).map((option) => optionOf(model, option.name).view.state);
    if (states.includes('custom')) return 'custom';
    return states.every((state) => state === 'on') ? 'on' : 'off';
  }
  const view = viewOf(model, m.feature);
  if (view.state === 'custom') return 'custom';
  return view.state === 'on' ? 'on' : 'off';
}

function coreValue(model: PanelModel, m: Member): Value {
  const state = memberState(model, m);
  if (state === 'on') return 'ok';
  if (offeredByHandOf(model, m)) return 'hand';
  return state === 'custom' ? 'custom' : 'off';
}

function groupValue(model: PanelModel, members: Member[], pick: BundlePick): Value {
  const states = members.map((m) => memberState(model, m));
  const hands = members.map((m) => offeredByHandOf(model, m));
  if (states.includes('on')) return 'ok';
  if (pick === 'all' ? hands.every(Boolean) : hands.some(Boolean)) return 'hand';
  if (states.includes('custom')) return 'custom';
  return 'off';
}

/** The mode a `uses` feature gets: the mode of its place in the bundle that owns it. */
export function homeModeOf(catalog: Catalog, feature: string): string | undefined {
  for (const bundle of catalog.bundles) {
    const home = [...bundle.core, ...bundle.choices.flatMap((choice) => choice.of), ...bundle.addons].find((m) => m.feature === feature);
    if (home !== undefined) return home.mode;
  }
  return undefined;
}

function placesOf(model: PanelModel, catalog: Catalog, b: BundleEntry): Place[] {
  const places: Place[] = [];
  for (const item of b.core) {
    const m: Member = { role: 'core', feature: item.feature, spec: item, mode: item.mode };
    places.push({ kind: 'core', pick: 'any', members: [m], value: coreValue(model, m) });
  }
  for (const choice of b.choices) {
    const members: Member[] = choice.of.map((item): Member => ({
      role: choice.pick === 'all' ? 'part' : 'route',
      feature: item.feature,
      spec: item,
      mode: item.mode,
    }));
    places.push({ kind: 'choice', pick: choice.pick, members, value: groupValue(model, members, choice.pick) });
  }
  for (const use of b.uses) {
    const members: Member[] = use.anyOf.map((feature): Member => ({ role: 'uses', feature, mode: homeModeOf(catalog, feature) }));
    places.push({ kind: 'uses', pick: 'any', members, value: groupValue(model, members, 'any') });
  }
  return places;
}

/** A member with a gap that stops it from working: `missing` or `switch`. `unchecked` blocks nothing. */
function blocking(model: PanelModel, m: Member): boolean {
  return viewOf(model, m.feature).gaps.some((gap) => gap.kind !== 'unchecked');
}

function setupGap(model: PanelModel, places: Place[]): boolean {
  return places.some((place) => {
    const on = place.members.filter((m) => memberState(model, m) === 'on');
    if (place.kind === 'core' || place.pick === 'all') return on.some((m) => blocking(model, m));
    if (place.pick === 'one' && on.length > 1) return true;
    return on.length > 0 && on.every((m) => blocking(model, m));
  });
}

function stateOf(model: PanelModel, places: Place[]): BundleView['state'] {
  const core = places.filter((place) => place.kind !== 'uses');
  if (core.length > 0 && core.every((place) => place.value === 'hand')) return 'hand';
  if (!core.some((place) => place.value === 'ok' || place.value === 'custom')) return 'off';
  if (places.some((place) => place.value === 'off')) return 'partly';
  if (places.some((place) => place.value === 'custom') || setupGap(model, places)) return 'setup';
  return 'on';
}

function counterOf(model: PanelModel, b: BundleEntry): BundleView['counter'] {
  const parts = b.choices.filter((choice) => choice.pick === 'all').flatMap((choice) => choice.of);
  if (parts.length > 0) {
    const all: Member[] = [
      ...parts.map((item): Member => ({ role: 'part', feature: item.feature, spec: item })),
      ...b.addons.map((item): Member => ({ role: 'addon', feature: item.feature, spec: item })),
    ];
    return { kind: 'parts', on: all.filter((m) => memberState(model, m) === 'on').length, total: all.length };
  }
  if (b.addons.length > 0) {
    const addons: Member[] = b.addons.map((item): Member => ({ role: 'addon', feature: item.feature, spec: item }));
    return { kind: 'add-ons', on: addons.filter((m) => memberState(model, m) === 'on').length, total: addons.length };
  }
  return undefined;
}

export function allMembersOf(b: BundleEntry): Member[] {
  return [
    ...b.core.map((item): Member => ({ role: 'core', feature: item.feature, spec: item, mode: item.mode })),
    ...b.choices.flatMap((choice) =>
      choice.of.map((item): Member => ({ role: choice.pick === 'all' ? 'part' : 'route', feature: item.feature, spec: item, mode: item.mode })),
    ),
    ...b.addons.map((item): Member => ({ role: 'addon', feature: item.feature, spec: item, mode: item.mode })),
  ];
}

function notesOf(model: PanelModel, b: BundleEntry): string[] {
  const notes: string[] = [];
  const members = allMembersOf(b);
  for (const m of members) {
    if (memberState(model, m) !== 'on') continue;
    const view = viewOf(model, m.feature);
    const current = view.mode ?? 'on';
    const wanted = m.mode ?? 'on';
    if (current !== wanted) notes.push(`${view.title}: on, ${current}; the bundle uses ${wanted}`);
  }
  for (const choice of b.choices) {
    if (choice.pick !== 'one') continue;
    const on = choice.of.filter((item) => memberState(model, { role: 'route', feature: item.feature }) === 'on');
    if (on.length > 1) notes.push('Only one of these can be on.');
  }
  const old = members.some((m) => viewOf(model, m.feature).oldInSession === true || optionsOf(m).some((option) => optionOf(model, option.name).view.oldInSession === true));
  if (old) notes.push(SESSION_OLD_NOTE);
  return notes;
}

/** The bundle as the list, the screen and the JSON show it. */
export function bundleView(model: PanelModel, catalog: Catalog, id: string): BundleView {
  return viewOfBundle(model, catalog, bundleOf(catalog, id));
}

export function viewOfBundle(model: PanelModel, catalog: Catalog, b: BundleEntry): BundleView {
  const places = placesOf(model, catalog, b);
  const counter = counterOf(model, b);
  return {
    id: b.id,
    group: b.group,
    ...(b.starter === undefined ? {} : { starter: b.starter }),
    title: b.title,
    summary: b.summary,
    state: stateOf(model, places),
    places: { on: places.filter((place) => place.value === 'ok').length, total: places.length },
    ...(counter === undefined ? {} : { counter }),
    byHand: places.filter((place) => place.value === 'hand').length,
    notes: notesOf(model, b),
  };
}

export function isOnNow(model: PanelModel, id: SwitchId): boolean {
  if (id.startsWith('option:')) return optionOf(model, id.slice('option:'.length)).view.state === 'on';
  return viewOf(model, id).state === 'on';
}
