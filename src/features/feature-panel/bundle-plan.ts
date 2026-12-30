/**
 * The state of a bundle and the enable and disable plans. Everything here is a pure function of the panel model and the catalog:
 * nothing is written. The screen and the `bundle` commands show the plan; the changes go to `applyChangesWith`, the one write path.
 */

import { createHash } from 'node:crypto';
import { switchesOf } from './needs.js';
import { REGISTRY } from './registry.js';
import type {
  BundleEntry,
  BundleMember,
  BundlePick,
  BundleView,
  Catalog,
  Change,
  Effect,
  FeatureEntry,
  FeatureView,
  Gap,
  OptionalTexts,
  PanelModel,
  PlannedChange,
  SwitchId,
  SwitchView,
} from './types.js';

/** Options of a plan. `picks` chooses routes of `one` and `any` (and of `uses` with several ids); `with` and `without` name parts and add-ons; `also` turns off what is kept. */
export interface PlanOptions {
  picks?: string[];
  with?: string[];
  without?: string[];
  also?: string[];
}

export type PlanRole = 'uses' | 'core' | 'route' | 'part' | 'addon' | 'option';

export interface PlanRow {
  id: SwitchId;
  title: string;
  role: PlanRole;
  from: string;
  to: 'on' | 'off' | 'reset';
  mode?: string;
  effects: Effect[];
  missing: string[];
  onBecause?: string;
  note?: string;
}

export interface PlanLeft {
  id: SwitchId;
  title: string;
  role: PlanRole;
  text: string;
}

export interface PlanQuestion {
  id: string;
  title: string;
  pick: 'one' | 'any';
  options: { feature: string; title: string; ready: boolean; missing: string[]; startsOff?: string }[];
}

export type ConsentKind = 'costs-money' | 'removes-protection';

export interface PlanConsent {
  kind: ConsentKind;
  items: { id: SwitchId; title: string; role: PlanRole; text: string }[];
}

export interface PlanWarning {
  a: string;
  b: string;
  titles: [string, string];
  /** The whole sentence: `<title a> and <title b>: <text>`. */
  text: string;
}

export interface BundlePlan {
  bundle: string;
  to: 'on' | 'off';
  status: 'ready' | 'nothing' | 'needs-pick' | 'invalid';
  problem?: string;
  rows: PlanRow[];
  changes: Change[];
  left: PlanLeft[];
  byHand: { id: SwitchId; title: string; howTo: string }[];
  questions: PlanQuestion[];
  consent: PlanConsent[];
  warnings: PlanWarning[];
  /** The first 12 hex characters of a SHA-256 of the plan without texts and revisions. */
  code: string;
}

const SESSION_OLD_NOTE = 'This session still holds an earlier value; start a new session. If your shell sets it, change it there.';
const SECOND_SOURCE_OFF_NOTE = 'Reset would leave it on through another place, so it is set off.';
const READER_DEPENDS_OFF_NOTE = 'Without OMC_NOTIFY=0 the config file may still send notices, so it is set off.';
const STRICT_RERUN_NOTE = 'Saving security off lifts this limit unless a config file keeps it on; run this command again to see what is left.';
const CUSTOM_TEXT = 'holds a value the panel does not know';
const ON_BY_DEFAULT = 'on by default';
const NOT_REMEMBERED = 'does not remember that you turned it off';
const LIST_NOTE = 'a list does not remember who turned it off';
const SET_BY_YOU_NOTE = 'on, set by you -> on by default';
const DEPENDS_NOTE = 'back to its default';
/** The row of a switch that the user set off by hand, which the bundle turns on. */
const OFF_BY_YOU_NOTE = 'off, set by you; the bundle turns it on';

function offByYouNoteOf(view: SwitchView): string | undefined {
  return view.offByUser ? OFF_BY_YOU_NOTE : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Lookups

function viewOf(model: PanelModel, id: string): FeatureView {
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) throw new Error(`unknown feature: ${id}`);
  return view;
}

interface OptionLookup {
  id: SwitchId;
  title: string;
  owner: string;
  view: SwitchView;
}

function optionOf(model: PanelModel, name: string): OptionLookup {
  for (const feature of model.features) {
    for (const setting of feature.settings) {
      if (setting.kind === 'option' && setting.name === name && setting.control !== undefined) {
        return { id: `option:${name}`, title: setting.title ?? name, owner: feature.id, view: setting.control };
      }
    }
  }
  throw new Error(`unknown setting: ${name}`);
}

function entryOf(id: string): FeatureEntry | undefined {
  return REGISTRY.features.find((candidate) => candidate.id === id);
}

function bundleOf(catalog: Catalog, id: string): BundleEntry {
  const bundle = catalog.bundles.find((candidate) => candidate.id === id);
  if (bundle === undefined) throw new Error(`unknown bundle: ${id}`);
  return bundle;
}

/** The title of a switch id: a feature's title, or an option's title. */
function titleOfId(model: PanelModel, id: SwitchId): string {
  if (id.startsWith('option:')) return optionOf(model, id.slice('option:'.length)).title;
  return viewOf(model, id).title;
}

/** `A, B or C`, or the first three and `and N more`. */
function listTitles(titles: string[]): string {
  const first = titles.slice(0, 3);
  const more = titles.length - first.length;
  if (more > 0) return `${first.join(', ')} and ${more} more`;
  if (first.length <= 1) return first.join('');
  return `${first.slice(0, -1).join(', ')} or ${first[first.length - 1]}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Members and their values

/** One feature of a bundle, with the place it sits in. `mode` is the mode the bundle turns on: its own, or for `uses` its home's. */
interface Member {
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

function optionsOf(m: Member): NonNullable<BundleMember['options']> {
  return m.spec?.options ?? [];
}

/** A manual feature with options: its state is the state of its options, and the panel cannot switch it. */
function manualWithOptions(m: Member): boolean {
  return entryOf(m.feature)?.switch.kind === 'manual' && optionsOf(m).length > 0;
}

/**
 * The NOTIFY reader never answers: with the variable unset, the config file may still send. So a notify that is on or depends is written
 * off; a reset would leave it sending.
 */
function readerCannotTell(model: PanelModel, m: Member): boolean {
  const { state } = viewOf(model, m.feature);
  return entryOf(m.feature)?.reader === 'NOTIFY' && (state === 'on' || state === 'depends');
}

/** A manual feature with options is never `hand` by its own switch: its options are the switches. */
function offeredByHandOf(model: PanelModel, m: Member): boolean {
  return !manualWithOptions(m) && viewOf(model, m.feature).offeredByHand;
}

/** `on`, `off` or `custom` of a member. `depends` counts as off. A manual feature with options is on when all of them are. */
function memberState(model: PanelModel, m: Member): 'on' | 'off' | 'custom' {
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
function homeModeOf(catalog: Catalog, feature: string): string | undefined {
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

function allMembersOf(b: BundleEntry): Member[] {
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

function viewOfBundle(model: PanelModel, catalog: Catalog, b: BundleEntry): BundleView {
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

// ---------------------------------------------------------------------------------------------------------------------------------
// Rows, drafts and effects

function fromOf(view: SwitchView): string {
  return view.mode === undefined ? view.state : `${view.state}, ${view.mode}`;
}

/** The effects a change shows: those of the state it leads to. A reset leads to the default, which may be either state. */
function effectsFor(view: SwitchView, to: 'on' | 'off' | 'reset', mode?: string): Effect[] {
  const defaultState = view.whenUnset.state;
  const states: Array<'on' | 'off'> = to === 'reset' ? (defaultState === 'depends' ? ['on', 'off'] : [defaultState]) : [to];
  return view.effects.filter((effect) => states.includes(effect.when) && (effect.mode === undefined || mode === undefined || effect.mode === mode));
}

/**
 * The consent a change needs. `on`: costs money and removes protection. `off`: removes protection. `reset`: removes protection from
 * the off effects, when the default is not on. Sends data, blocks and the rest need no consent.
 */
function consentFor(view: SwitchView, to: 'on' | 'off' | 'reset', mode?: string): Array<{ kind: ConsentKind; text: string }> {
  const effects = effectsFor(view, to, mode);
  let kinds: ConsentKind[];
  let relevant: Effect[] = effects;
  if (to === 'on') kinds = ['costs-money', 'removes-protection'];
  else if (to === 'off') kinds = ['removes-protection'];
  else {
    kinds = view.whenUnset.state === 'on' ? [] : ['removes-protection'];
    relevant = effects.filter((effect) => effect.when === 'off');
  }
  return kinds.flatMap((kind) => {
    const texts = relevant.filter((effect) => effect.kind === kind).map((effect) => effect.text);
    return texts.length === 0 ? [] : [{ kind, text: texts.join(' ') }];
  });
}

interface Draft {
  id: SwitchId;
  title: string;
  role: PlanRole;
  category: number;
  order: number;
  change: Change;
  row: PlanRow;
  /** The gaps of the feature before the change; `assemble` keeps the ones that remain after the changes. */
  gaps: Gap[];
  consent: Array<{ kind: ConsentKind; text: string }>;
}

function draftOf(input: {
  target: Change['target'];
  id: SwitchId;
  title: string;
  role: PlanRole;
  category: number;
  order: number;
  view: SwitchView;
  to: 'on' | 'off' | 'reset';
  mode?: string;
  gaps: Gap[];
  onBecause?: string;
  note?: string;
}): Draft {
  const { view, to, mode } = input;
  const notes = [input.note, view.oldInSession === true ? SESSION_OLD_NOTE : undefined].filter((text): text is string => text !== undefined);
  const row: PlanRow = {
    id: input.id,
    title: input.title,
    role: input.role,
    from: fromOf(view),
    to,
    effects: effectsFor(view, to, mode),
    missing: input.gaps.map((gap) => gap.text),
    ...(mode === undefined ? {} : { mode }),
    ...(input.onBecause === undefined ? {} : { onBecause: input.onBecause }),
    ...(notes.length === 0 ? {} : { note: notes.join(' ') }),
  };
  const change: Change = { target: input.target, to, expected: view.revision, ...(mode === undefined ? {} : { mode }) };
  return {
    id: input.id,
    title: input.title,
    role: input.role,
    category: input.category,
    order: input.order,
    change,
    row,
    gaps: input.gaps,
    consent: consentFor(view, to, mode),
  };
}

const CATEGORY = { uses: 1, core: 2, route: 3, part: 4, addon: 5 } as const;

/** The draft of a member: a change of its feature. */
function memberDraft(model: PanelModel, m: Member, to: 'on' | 'off' | 'reset', order: number, note?: string): Draft {
  const view = viewOf(model, m.feature);
  const listNote = to === 'on' && entryOf(m.feature)?.switch.kind === 'list' && view.state === 'off' ? LIST_NOTE : undefined;
  return draftOf({
    target: { feature: m.feature },
    id: m.feature,
    title: view.title,
    role: m.role,
    category: CATEGORY[m.role],
    order,
    view,
    to,
    mode: to === 'on' ? m.mode : undefined,
    gaps: view.gaps,
    onBecause: m.spec?.onBecause,
    note: [note, listNote].filter((text): text is string => text !== undefined).join(' ') || undefined,
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Validation

function problemOf(b: BundleEntry, to: 'on' | 'off', options: PlanOptions): string | undefined {
  const routeIds = new Set(b.choices.filter((choice) => choice.pick !== 'all').flatMap((choice) => choice.of.map((item) => item.feature)));
  const usesIds = new Set(b.uses.flatMap((use) => use.anyOf));
  const partIds = new Set(b.choices.filter((choice) => choice.pick === 'all').flatMap((choice) => choice.of.map((item) => item.feature)));
  const addonIds = new Set(b.addons.map((item) => item.feature));
  const coreIds = new Set(b.core.map((item) => item.feature));
  for (const id of options.also ?? []) {
    if (!routeIds.has(id) && !partIds.has(id) && !addonIds.has(id) && !coreIds.has(id)) return `${id} is not a feature of this bundle.`;
  }
  // Only `also` is read when turning off: the other options describe what gets on.
  if (to === 'off') return undefined;
  for (const id of options.picks ?? []) {
    if (routeIds.has(id) || usesIds.has(id)) continue;
    if (routeIds.size + usesIds.size === 0) return 'Use --with or --without; this bundle has no routes.';
    if (partIds.has(id) || addonIds.has(id)) return `${id} is a part or add-on, not a route: use --with or --without.`;
    return `${id} is not a route of this bundle.`;
  }
  for (const id of [...(options.with ?? []), ...(options.without ?? [])]) {
    if (!partIds.has(id) && !addonIds.has(id)) return `${id} is not a part or add-on of this bundle.`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Turning on

interface PlanByHand {
  id: SwitchId;
  title: string;
  howTo: string;
}

interface Unit {
  member: Member;
  positional: boolean;
  category: number;
  order: number;
  drafts: Draft[];
  left: PlanLeft[];
  byHand: PlanByHand[];
  removed: boolean;
}

function newUnit(m: Member, positional: boolean, order: number): Unit {
  return { member: m, positional, category: CATEGORY[m.role], order, drafts: [], left: [], byHand: [], removed: false };
}

function leftOf(model: PanelModel, m: Member, text: string): PlanLeft {
  return { id: m.feature, title: viewOf(model, m.feature).title, role: m.role, text };
}

function isCustom(model: PanelModel, m: Member): boolean {
  return memberState(model, m) === 'custom' || viewOf(model, m.feature).storedCustom === true;
}

/** The options of a member that is turned on: each one that is off becomes a change; a blocked one gives the member its `howTo`. */
function optionPieces(
  model: PanelModel,
  m: Member,
  order: number,
): { drafts: Draft[]; left: PlanLeft[]; blockedBy?: string } {
  const drafts: Draft[] = [];
  const left: PlanLeft[] = [];
  let blockedBy: string | undefined;
  for (const option of optionsOf(m)) {
    const found = optionOf(model, option.name);
    const view = found.view;
    const leftOption = (text: string): void => {
      left.push({ id: found.id, title: found.title, role: 'option', text });
    };
    if (view.state === 'custom' || view.storedCustom === true) {
      leftOption(CUSTOM_TEXT);
      continue;
    }
    if (view.state === 'on') {
      if (option.mode !== undefined && (view.mode ?? 'on') !== option.mode) leftOption(`on, ${view.mode ?? 'on'}; the bundle uses ${option.mode}`);
      continue;
    }
    if (!view.canToggle) {
      blockedBy ??= view.howTo ?? '';
      continue;
    }
    if (view.held !== undefined) {
      blockedBy ??= view.held;
      continue;
    }
    // An option the user turned off is turned on again by the bundle: the row says so, since nothing else would.
    drafts.push(
      withNote(
        draftOf({
          target: { option: option.name },
          id: found.id,
          title: found.title,
          role: 'option',
          category: CATEGORY[m.role],
          order,
          view,
          to: 'on',
          mode: option.mode,
          gaps: [],
        }),
        offByYouNoteOf(view),
      ),
    );
  }
  return blockedBy === undefined ? { drafts, left } : { drafts, left, blockedBy };
}

/** Turning on a member that is not a part or an add-on: it comes on even with gaps; the gaps stay on its row. */
function freeUnit(model: PanelModel, m: Member, order: number): Unit {
  const unit = newUnit(m, false, order);
  const view = viewOf(model, m.feature);
  if (isCustom(model, m)) {
    unit.left.push(leftOf(model, m, CUSTOM_TEXT));
    return unit;
  }
  // On in another mode than the bundle uses: it stays as it is, and the row says so, as positionUnit does.
  if (memberState(model, m) === 'on' && m.mode !== undefined && (view.mode ?? 'on') !== m.mode) {
    unit.left.push(leftOf(model, m, `on, ${view.mode ?? 'on'}; the bundle uses ${m.mode}`));
  }
  if (memberState(model, m) !== 'on' && !manualWithOptions(m)) {
    // Without its own switch a member's options decide it; they are processed below.
    if (!view.canToggle && optionsOf(m).length === 0) unit.byHand.push({ id: m.feature, title: view.title, howTo: view.howTo ?? '' });
    else if (view.held !== undefined) {
      unit.byHand.push({ id: m.feature, title: view.title, howTo: view.held });
      return unit;
    } else if (view.canToggle) return withOptions(model, unit, m, order, memberDraft(model, m, 'on', order, offByYouNoteOf(view)));
  }
  return withOptions(model, unit, m, order);
}

/** A part or an add-on: it comes on only when the rules below let it. Its gaps of `switch` kind are checked later. */
function positionUnit(model: PanelModel, m: Member, withs: ReadonlySet<string>, withouts: ReadonlySet<string>, order: number): Unit {
  const unit = newUnit(m, true, order);
  const view = viewOf(model, m.feature);
  const state = memberState(model, m);
  if (isCustom(model, m)) {
    unit.left.push(leftOf(model, m, CUSTOM_TEXT));
    return unit;
  }
  if (state === 'on' && m.mode !== undefined && (view.mode ?? 'on') !== m.mode) {
    unit.left.push(leftOf(model, m, `on, ${view.mode ?? 'on'}; the bundle uses ${m.mode}`));
    return unit;
  }
  if (state === 'on') return withOptions(model, unit, m, order);
  if (withouts.has(m.feature)) {
    unit.left.push(leftOf(model, m, 'you left it out'));
    return unit;
  }
  if (m.spec?.startsOff !== undefined && !withs.has(m.feature)) {
    unit.left.push(leftOf(model, m, m.spec.startsOff));
    return unit;
  }
  // A switch the panel cannot change is `byHand`; a feature with options is decided by its options alone.
  if (!view.canToggle) {
    if (optionsOf(m).length === 0) {
      unit.byHand.push({ id: m.feature, title: view.title, howTo: view.howTo ?? '' });
      return unit;
    }
    return withOptions(model, unit, m, order);
  }
  if (view.held !== undefined) {
    unit.byHand.push({ id: m.feature, title: view.title, howTo: view.held });
    return unit;
  }
  if (view.offByUser && !withs.has(m.feature)) {
    unit.left.push(leftOf(model, m, 'off, set by you'));
    return unit;
  }
  const missing = view.gaps.filter((gap) => gap.kind === 'missing').map((gap) => gap.text);
  if (missing.length > 0) {
    unit.left.push(leftOf(model, m, `left off: ${missing.join(' ')}`));
    return unit;
  }
  return withOptions(model, unit, m, order, memberDraft(model, m, 'on', order, offByYouNoteOf(view)));
}

/** Adds the options of a member to its unit, then the member's own draft when it has one. A blocked option sends the member to `byHand`. */
function withOptions(model: PanelModel, unit: Unit, m: Member, order: number, memberChange?: Draft): Unit {
  const pieces = optionPieces(model, m, order);
  unit.drafts.push(...pieces.drafts);
  unit.left.push(...pieces.left);
  if (pieces.blockedBy !== undefined) {
    unit.byHand.push({ id: m.feature, title: viewOf(model, m.feature).title, howTo: pieces.blockedBy });
    return unit;
  }
  if (memberChange !== undefined) unit.drafts.push(memberChange);
  return unit;
}

function onAfterSet(model: PanelModel, units: Unit[]): Set<SwitchId> {
  const planned = new Set<SwitchId>();
  for (const unit of units) {
    if (unit.removed) continue;
    for (const draft of unit.drafts) if (draft.change.to === 'on') planned.add(draft.id);
  }
  return planned;
}

function isOnNow(model: PanelModel, id: SwitchId): boolean {
  if (id.startsWith('option:')) return optionOf(model, id.slice('option:'.length)).view.state === 'on';
  return viewOf(model, id).state === 'on';
}

/** The switches that a feature needs, from the registry. An option has no needs of its own. */
function needsOf(id: SwitchId): Set<SwitchId> {
  const needs = new Set<SwitchId>();
  if (id.startsWith('option:')) return needs;
  for (const need of entryOf(id)?.needs ?? []) for (const switchId of switchesOf(need, REGISTRY)) needs.add(switchId);
  return needs;
}

/** The switches that a draft's need depends on: a feature turned on by another change is needed by it. */
function neededBy(drafts: Draft[]): Set<SwitchId> {
  const needed = new Set<SwitchId>();
  for (const draft of drafts) for (const id of needsOf(draft.id)) needed.add(id);
  return needed;
}

/**
 * The order of the changes: a change that another change of the plan needs comes first; the rest keep the order of their categories
 * and of the data. A change waits only for the changes it needs. A loop of needs has no first change, so the first one waiting goes.
 */
function sortDrafts(drafts: Draft[]): Draft[] {
  const needed = neededBy(drafts);
  const rank = (draft: Draft): number => (needed.has(draft.id) ? 0 : draft.category);
  const waiting = [...drafts].sort((a, b) => rank(a) - rank(b) || a.order - b.order);
  const needs = new Map<Draft, Set<SwitchId>>(drafts.map((draft) => [draft, needsOf(draft.id)]));
  const sorted: Draft[] = [];
  while (waiting.length > 0) {
    const ready = waiting.findIndex((draft) => !waiting.some((other) => other !== draft && needs.get(draft)?.has(other.id) === true));
    sorted.push(...waiting.splice(ready < 0 ? 0 : ready, 1));
  }
  return sorted;
}

function askable(model: PanelModel, m: Member): boolean {
  return viewOf(model, m.feature).canToggle && !offeredByHandOf(model, m);
}

function planOn(model: PanelModel, catalog: Catalog, b: BundleEntry, options: PlanOptions): BundlePlan {
  const picks = options.picks ?? [];
  const withs = new Set(options.with ?? []);
  const withouts = new Set(options.without ?? []);
  const questions: PlanQuestion[] = [];
  const units: Unit[] = [];
  const byHand: PlanByHand[] = [];
  let order = 0;

  for (const item of b.core) units.push(freeUnit(model, { role: 'core', feature: item.feature, spec: item, mode: item.mode }, order++));

  for (const choice of b.choices) {
    const members: Member[] = choice.of.map((item): Member => ({
      role: choice.pick === 'all' ? 'part' : 'route',
      feature: item.feature,
      spec: item,
      mode: item.mode,
    }));
    if (choice.pick === 'all') continue;
    // A route the panel cannot switch goes to `byHand` on every plan, whether or not it was picked.
    for (const m of members) {
      if (offeredByHandOf(model, m)) byHand.push({ id: m.feature, title: viewOf(model, m.feature).title, howTo: viewOf(model, m.feature).howTo ?? '' });
    }
    const onRoutes = members.filter((m) => memberState(model, m) === 'on');
    // A pick of a route the panel cannot switch still answers the question; that route stays in `byHand`.
    const pickedAny = members.filter((m) => picks.includes(m.feature));
    const pickedHere = pickedAny.filter((m) => !offeredByHandOf(model, m));
    const offerable = members.filter((m) => askable(model, m));
    if (choice.pick === 'one') {
      if (pickedAny.length > 1) return invalidPlan(b.id, 'on', 'Pick one of these.');
      const other = pickedAny.find((m) => !onRoutes.includes(m));
      if (onRoutes.length > 0 && other !== undefined) {
        return invalidPlan(b.id, 'on', `Turn off ${viewOf(model, onRoutes[0].feature).title} first; only one of these can be on.`);
      }
      if (onRoutes.length === 0 && pickedHere.length === 1) units.push(freeUnit(model, pickedHere[0], order++));
      else if (onRoutes.length === 0 && pickedAny.length === 0 && offerable.length > 0) {
        questions.push(questionOf(model, choice.id, choice.title, 'one', offerable, choice.of));
      }
    } else {
      for (const m of pickedHere) units.push(freeUnit(model, m, order++));
      if (onRoutes.length === 0 && pickedAny.length === 0 && offerable.length > 0) {
        questions.push(questionOf(model, choice.id, choice.title, 'any', offerable, choice.of));
      }
    }
  }

  b.uses.forEach((use, index) => {
    const members: Member[] = use.anyOf.map((feature): Member => ({ role: 'uses', feature, mode: homeModeOf(catalog, feature) }));
    if (members.length === 1) {
      units.push(freeUnit(model, members[0], order++));
      return;
    }
    const pickedAny = members.filter((m) => picks.includes(m.feature));
    for (const m of pickedAny) units.push(freeUnit(model, m, order++));
    const onAny = members.some((m) => memberState(model, m) === 'on');
    const offerable = members.filter((m) => askable(model, m));
    if (!onAny && pickedAny.length === 0 && offerable.length > 0) {
      questions.push(questionOf(model, `uses-${index + 1}`, 'Needs one of', 'any', offerable, []));
    }
  });

  for (const item of b.choices.filter((choice) => choice.pick === 'all').flatMap((choice) => choice.of)) {
    units.push(positionUnit(model, { role: 'part', feature: item.feature, spec: item, mode: item.mode }, withs, withouts, order++));
  }
  for (const item of b.addons) {
    units.push(positionUnit(model, { role: 'addon', feature: item.feature, spec: item, mode: item.mode }, withs, withouts, order++));
  }

  // A part or an add-on whose `switch` need cannot be met once the changes are made is removed; the rest are checked
  // again, since each one removed can be the only switch another one needs.
  let changed = true;
  while (changed) {
    changed = false;
    const planned = onAfterSet(model, units);
    for (const unit of units) {
      if (!unit.positional || unit.removed || unit.drafts.length === 0) continue;
      const gap = viewOf(model, unit.member.feature).gaps.find(
        (candidate) => candidate.kind === 'switch' && !(candidate.anyOf ?? []).some((id) => isOnNow(model, id) || planned.has(id)),
      );
      if (gap === undefined) continue;
      unit.removed = true;
      unit.drafts = [];
      unit.byHand = [];
      unit.left = [leftOf(model, unit.member, `left off: turn on ${listTitles((gap.anyOf ?? []).map((id) => titleOfId(model, id)))} first`)];
      changed = true;
    }
  }

  const live = units.filter((unit) => !unit.removed);
  const left = units.flatMap((unit) => unit.left);
  const handAll = [...byHand, ...units.flatMap((unit) => unit.byHand)];
  const drafts = dedupe(sortDrafts(live.flatMap((unit) => unit.drafts)));
  const pending = questions.length > 0;
  const finalDrafts = pending ? [] : drafts;
  return assemble({
    model,
    catalog,
    bundle: b.id,
    to: 'on',
    status: pending ? 'needs-pick' : finalDrafts.length > 0 ? 'ready' : 'nothing',
    drafts: finalDrafts,
    left,
    byHand: handAll,
    questions,
  });
}

function questionOf(
  model: PanelModel,
  id: string,
  title: string,
  pick: 'one' | 'any',
  offerable: Member[],
  items: Array<BundleMember & OptionalTexts>,
): PlanQuestion {
  return {
    id,
    title,
    pick,
    options: offerable.map((m) => {
      const view = viewOf(model, m.feature);
      const item = items.find((candidate) => candidate.feature === m.feature);
      return {
        feature: m.feature,
        title: view.title,
        ready: view.missing.length === 0,
        missing: view.missing,
        ...(item?.startsOff === undefined ? {} : { startsOff: item.startsOff }),
      };
    }),
  };
}

function dedupe(drafts: Draft[]): Draft[] {
  const seen = new Set<SwitchId>();
  return drafts.filter((draft) => {
    if (seen.has(draft.id)) return false;
    seen.add(draft.id);
    return true;
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Turning off

/** The option lines of a member: each option that stays on, with the command that turns it off. */
function optionLeft(model: PanelModel, m: Member): PlanLeft[] {
  return optionsOf(m).flatMap((option) => {
    const found = optionOf(model, option.name);
    if (found.view.state !== 'on') return [];
    return [
      {
        id: found.id,
        title: found.title,
        role: 'option' as const,
        text: `this option stays on; turn it off with: omc features unset ${found.owner} ${option.name}`,
      },
    ];
  });
}

function planOff(model: PanelModel, catalog: Catalog, b: BundleEntry, options: PlanOptions): BundlePlan {
  const also = new Set(options.also ?? []);
  const members = allMembersOf(b);
  const left: PlanLeft[] = [];
  const byHand: PlanByHand[] = [];
  const pending: Member[] = [];

  for (const m of members) {
    // One option can belong to several members of a bundle; it is listed once.
    for (const item of optionLeft(model, m)) if (!left.some((other) => other.id === item.id)) left.push(item);
    const view = viewOf(model, m.feature);
    const state = memberState(model, m);
    if (state === 'off' && !readerCannotTell(model, m)) continue;
    if (state === 'custom' || view.storedCustom === true) {
      left.push(leftOf(model, m, CUSTOM_TEXT));
      continue;
    }
    // A switch the panel cannot change, with options: no row for the member; its options are listed above.
    if (!view.canToggle && optionsOf(m).length > 0) continue;
    if (!view.canToggle) {
      byHand.push({ id: m.feature, title: view.title, howTo: `Undo by hand: ${view.howTo ?? ''}` });
      continue;
    }
    if (view.held !== undefined) {
      // With `also` naming security, the write turns off strict that settings.json sets: only a limit a config file keeps on is then left.
      const again = view.forcedByStrict === true && view.source === 'settings' && also.has('security') ? ` ${STRICT_RERUN_NOTE}` : '';
      byHand.push({ id: m.feature, title: view.title, howTo: `${view.held}${again}` });
      continue;
    }
    // Another place keeps it on after a reset, and `off` does not turn it off either: only the place named in the note can.
    const second = view.secondSource;
    if (second?.offWorks === false && view.whenUnset.state !== 'on') {
      byHand.push({ id: m.feature, title: view.title, howTo: `${second.note} Then turn off this bundle again.` });
      continue;
    }
    if (view.whenUnset.state === 'on' && view.source === 'default') {
      left.push(leftOf(model, m, ON_BY_DEFAULT));
      continue;
    }
    pending.push(m);
  }

  // Turning off removes protection and the default is not on: kept unless `also` names it.
  const staticKeep = new Map<string, string>();
  for (const m of pending) {
    const view = viewOf(model, m.feature);
    if (!also.has(m.feature) && view.whenUnset.state !== 'on' && view.effects.some((e) => e.when === 'off' && e.kind === 'removes-protection')) {
      staticKeep.set(m.feature, 'kept: turning it off removes protection');
    }
  }

  // A feature that stays on keeps the switches it needs; a bundle with state on, partly or setup keeps its uses. Repeated until nothing new is kept.
  const bundleStates = catalog.bundles
    .filter((other) => other.id !== b.id)
    .map((other) => ({ title: other.title, state: viewOfBundle(model, catalog, other).state, uses: other.uses.flatMap((use) => use.anyOf) }))
    .filter((other) => other.state === 'on' || other.state === 'partly' || other.state === 'setup');
  const pendingIds = new Set(pending.map((m) => m.feature));
  // A kept switch stays on, so the features that need it keep it in turn. Each switch keeps the first reason found for it.
  const kept = new Map<string, string>();
  let grew = true;
  while (grew) {
    grew = false;
    const found = new Map<string, string>();
    for (const feature of model.features) {
      // Stays on: on and not being turned off, or kept by an earlier round.
      const stays = feature.state === 'on' && (!pendingIds.has(feature.id) || kept.has(feature.id));
      if (!stays || also.has(feature.id)) continue;
      for (const need of entryOf(feature.id)?.needs ?? []) {
        // A possibility of a feature that stays on keeps it, even when another possibility works too.
        for (const id of switchesOf(need, REGISTRY)) {
          if (!pendingIds.has(id) || kept.has(id) || also.has(id) || found.has(id)) continue;
          found.set(id, `${feature.title} uses it`);
        }
      }
    }
    for (const other of bundleStates) {
      for (const id of other.uses) {
        if (!pendingIds.has(id) || kept.has(id) || also.has(id) || found.has(id)) continue;
        found.set(id, `${other.title} uses it`);
      }
    }
    for (const [id, text] of found) {
      kept.set(id, text);
      grew = true;
    }
  }

  const drafts: Draft[] = [];
  let order = 0;
  for (const m of pending) {
    const view = viewOf(model, m.feature);
    const reason = kept.get(m.feature) ?? staticKeep.get(m.feature);
    if (reason !== undefined) {
      left.push(leftOf(model, m, reason));
      continue;
    }
    // A reset that leaves the feature on through another place is replaced by `off`, which turns it off; a default that is on still resets.
    const viaOff = view.secondSource !== undefined && view.whenUnset.state !== 'on';
    const readerDepends = readerCannotTell(model, m);
    if (view.canReset && !viaOff && !readerDepends) {
      const note = view.whenUnset.state === 'on' ? SET_BY_YOU_NOTE : view.whenUnset.state === 'depends' ? DEPENDS_NOTE : undefined;
      drafts.push(withNote(memberDraft(model, m, 'reset', order++), note));
      continue;
    }
    const offNote = readerDepends ? READER_DEPENDS_OFF_NOTE : viaOff ? SECOND_SOURCE_OFF_NOTE : NOT_REMEMBERED;
    drafts.push(withNote(memberDraft(model, m, 'off', order++), offNote));
  }

  return assemble({
    model,
    catalog,
    bundle: b.id,
    to: 'off',
    status: drafts.length > 0 ? 'ready' : 'nothing',
    drafts: sortDrafts(dedupe(drafts)),
    left,
    byHand,
    questions: [],
  });
}

/** A draft whose row carries one more note: the default it goes back to. */
function withNote(draft: Draft, note: string | undefined): Draft {
  if (note === undefined) return draft;
  const row = { ...draft.row, note: draft.row.note === undefined ? note : `${draft.row.note} ${note}` };
  return { ...draft, row };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Warnings and plans

/** The pairs of the catalog that would both be on after the changes, when one of them is turned on by a change. */
export function conflictsAfter(model: PanelModel, catalog: Catalog, changes: readonly Change[]): PlanWarning[] {
  const featureChange = new Map<string, Change>();
  for (const change of changes) if ('feature' in change.target) featureChange.set(change.target.feature, change);
  const before = (id: string): boolean => viewOf(model, id).state === 'on';
  const after = (id: string): boolean => {
    const change = featureChange.get(id);
    if (change === undefined) return before(id);
    if (change.to === 'on') return true;
    if (change.to === 'off') return false;
    return viewOf(model, id).whenUnset.state === 'on';
  };
  const known = (id: string): boolean => model.features.some((feature) => feature.id === id);
  return catalog.conflicts.flatMap((pair) => {
    if (!known(pair.a) || !known(pair.b)) return [];
    const bothOn = after(pair.a) && after(pair.b);
    const turnedOn = (after(pair.a) && !before(pair.a)) || (after(pair.b) && !before(pair.b));
    if (!bothOn || !turnedOn) return [];
    const titles: [string, string] = [viewOf(model, pair.a).title, viewOf(model, pair.b).title];
    return [{ a: pair.a, b: pair.b, titles, text: `${titles[0]} and ${titles[1]}: ${pair.text}` }];
  });
}

function codeOf(plan: Omit<BundlePlan, 'code'>): string {
  const json = JSON.stringify({
    bundle: plan.bundle,
    to: plan.to,
    rows: plan.rows.map((row) => [row.id, row.to, row.mode ?? null, row.from]),
    left: plan.left.map((item) => item.id),
    consent: plan.consent.map((group) => [group.kind, group.items.map((item) => item.id)]),
    warnings: plan.warnings.map((warning) => [warning.a, warning.b]),
  });
  return createHash('sha256').update(json).digest('hex').slice(0, 12);
}

function assemble(input: {
  model: PanelModel;
  catalog: Catalog;
  bundle: string;
  to: 'on' | 'off';
  status: BundlePlan['status'];
  drafts: Draft[];
  left: PlanLeft[];
  byHand: PlanByHand[];
  questions: PlanQuestion[];
}): BundlePlan {
  const { drafts } = input;
  // A switch gap is met when a change turns its switch on, or when the switch is on and no change turns it off.
  const changed = new Map<SwitchId, 'on' | 'off'>();
  for (const draft of drafts) changed.set(draft.id, draft.change.to === 'on' ? 'on' : 'off');
  const metByPlan = (id: SwitchId): boolean => changed.get(id) === 'on' || (changed.get(id) === undefined && isOnNow(input.model, id));
  // A turned-on feature's gaps are read with the values the whole plan gives, so a `when` on a value the plan sets is seen before the write.
  const planned: PlannedChange[] = drafts.map((draft) => ({
    id: draft.id,
    to: draft.change.to,
    ...(draft.change.mode === undefined ? {} : { mode: draft.change.mode }),
  }));
  const gapsOfDraft = (draft: Draft): Gap[] => {
    const { target } = draft.change;
    if (draft.change.to !== 'on' || !('feature' in target) || input.model.gapsAfter === undefined) return draft.gaps;
    return input.model.gapsAfter(target.feature, planned);
  };
  const rows = drafts.map((draft) => ({
    ...draft.row,
    missing: gapsOfDraft(draft)
      .filter((gap) => !(gap.kind === 'switch' && (gap.anyOf ?? []).some(metByPlan)))
      .map((gap) => gap.text),
  }));
  const consent: PlanConsent[] = (['costs-money', 'removes-protection'] as const).flatMap((kind) => {
    const items = drafts.flatMap((draft) => {
      const hit = draft.consent.find((entry) => entry.kind === kind);
      return hit === undefined ? [] : [{ id: draft.id, title: draft.title, role: draft.role, text: hit.text }];
    });
    return items.length === 0 ? [] : [{ kind, items }];
  });
  const changes = drafts.map((draft) => draft.change);
  const warnings = conflictsAfter(input.model, input.catalog, changes);
  const plan: Omit<BundlePlan, 'code'> = {
    bundle: input.bundle,
    to: input.to,
    status: input.status,
    rows,
    changes,
    left: input.left,
    byHand: input.byHand,
    questions: input.questions,
    consent,
    warnings,
  };
  return { ...plan, code: codeOf(plan) };
}

function invalidPlan(bundle: string, to: 'on' | 'off', problem: string): BundlePlan {
  const plan: Omit<BundlePlan, 'code'> = {
    bundle,
    to,
    status: 'invalid',
    problem,
    rows: [],
    changes: [],
    left: [],
    byHand: [],
    questions: [],
    consent: [],
    warnings: [],
  };
  return { ...plan, code: codeOf(plan) };
}

/**
 * The plan of turning a bundle on or off. Nothing is written: `changes` go to `applyChangesWith` as one batch, so each one compares
 * with the same starting value. `needs-pick` means a route must be chosen first; `invalid` names the problem in `problem`.
 */
export function planBundle(model: PanelModel, catalog: Catalog, id: string, to: 'on' | 'off', options: PlanOptions = {}): BundlePlan {
  const b = catalog.bundles.find((candidate) => candidate.id === id);
  if (b === undefined) return invalidPlan(id, to, `unknown bundle: ${id}; list them with: omc features bundle list`);
  const problem = problemOf(b, to, options);
  if (problem !== undefined) return invalidPlan(id, to, problem);
  return to === 'on' ? planOn(model, catalog, b, options) : planOff(model, catalog, b, options);
}
