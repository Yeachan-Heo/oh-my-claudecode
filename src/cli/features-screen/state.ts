/**
 * The state of the `omc features` screen and how each event changes it. Everything here is pure: `update` takes a state and an
 * event and returns the next state, plus a command when the terminal has something to do (save, diagnose, quit).
 *
 * Changes only collect in `pending`. They leave the screen in one `save` command, and that command comes from one place: the
 * `y` key of the confirmation, once its last line has been on the screen.
 */

import { conflictsAfter } from '../../features/feature-panel/bundle-plan-assembly.js';
import {
  planBundle,
  type BundlePlan,
  type ConsentKind,
  type PlanConsent,
  type PlanLeft,
  type PlanQuestion,
} from '../../features/feature-panel/bundle-plan.js';
import type {
  BundleEntry,
  Catalog,
  Change,
  ChangeResult,
  Effect,
  EffectKind,
  FeatureView,
  Finding,
  Gap,
  GroupId,
  Mode,
  PanelModel,
  PlannedChange,
  Source,
  Switch,
  SwitchView,
} from '../../features/feature-panel/types.js';
import { REGISTRY } from '../../features/feature-panel/registry.js';
import {
  boardOf,
  bundleRowsOf,
  bundleTop,
  controlOfSwitch,
  homeRows,
  homeTop,
  isSelectableBundle,
  isSelectableHome,
  limitedKeysOf,
  pickRows,
  rowKey,
  savedViewOf,
  searchRows,
  sectionStarts,
  selectableAt,
  selectableCount,
  waitingOf,
  type BundleRow,
  type SearchRow,
} from './rows.js';

/** A switch the screen can change: a feature, or an option that belongs to one. */
export interface Control {
  key: string;
  target: Change['target'];
  title: string;
  summary: string;
  view: SwitchView;
  /** The feature itself, or the feature the option belongs to. */
  feature: FeatureView;
  isOption: boolean;
}

export interface PendingChange {
  control: Control;
  to: Change['to'];
  mode?: string;
  /** The user agreed to replace a value the panel does not know. */
  force: boolean;
  /** The bundle whose plan added this change. Space on the bundle takes it back; changes made by hand have none. */
  bundle?: string;
  /** The change made by hand that this bundle change took the place of: taking the bundle back puts it back. */
  replaced?: PendingChange;
}

/** The answers that a bundle plan has had so far. `to` is the direction; `leave` drops the part or add-on from the plan. */
export interface Answers {
  to: 'on' | 'off';
  picks: string[];
  without: string[];
  consent: Partial<Record<ConsentKind, 'leave' | 'allow'>>;
}

/** One change after a save, as the results and the summary after the screen show it. */
export interface LogEntry {
  key: string;
  title: string;
  /** What the change was, e.g. 'on' or 'default (off)'. */
  change: string;
  status: ChangeResult['status'];
  message: string;
  /** What still keeps a saved change from working. */
  notes: string[];
  appliesAfter: FeatureView['appliesAfter'];
}

export type Scope = { kind: 'group'; id: GroupId } | { kind: 'on' } | { kind: 'check' } | { kind: 'search'; query: string };

type MenuAction =
  | { kind: 'close' }
  | { kind: 'choose'; control: Control; to: Change['to']; mode?: string; force: boolean; queue?: Control[]; declined?: string[] }
  | { kind: 'forget'; control: Control }
  /** Goes on with a bundle plan, with the answers of the menu. */
  | { kind: 'flow'; answers: Answers; bundle: string }
  /** Turns on what another change needs, then looks for the next need of the features in `queue`. `declined` lists the switches the user kept. */
  | { kind: 'also'; control: Control; queue: Control[]; declined: string[] }
  /** Keeps a value the panel does not know: that switch stays as it is, and the other needs in `queue` go on. */
  | { kind: 'keep'; control: Control; queue: Control[]; declined: string[] }
  | { kind: 'review' }
  | { kind: 'quit' };

export interface MenuOption {
  label: string;
  action: MenuAction;
}

/** A view that is read like a page. `cursor` is an index into `Layout.anchors`; -1 when no switch is on the visible part. */
interface Reading {
  scroll: number;
  cursor: number;
}

export type View =
  | { name: 'groups'; cursor: number; top: number }
  | { name: 'list'; scope: Scope; typing: boolean; cursor: number }
  | { name: 'bundle'; id: string; cursor: number; top: number; expanded: string[]; at?: string }
  | ({ name: 'bundle-details'; id: string } & Reading)
  | ({ name: 'pick'; bundle: string; question: PlanQuestion; answers: Answers; picked: string[]; cursor: number; query: string; typing: boolean } & Reading)
  | ({ name: 'details'; id: string } & Reading)
  | ({ name: 'menu'; title: string; text: string[]; options: MenuOption[]; leaving: boolean } & Reading)
  | ({ name: 'confirm'; read: boolean } & Reading)
  | ({ name: 'saving'; changes: PendingChange[]; results: ChangeResult[]; stopping: boolean } & Reading)
  | ({ name: 'results'; entries: LogEntry[]; plans: ReadonlyMap<string, BundlePlan> } & Reading)
  | ({ name: 'diagnosis'; id: string; ticket: number; findings?: Finding[]; failed: boolean } & Reading)
  | ({ name: 'help' } & Reading);

export type ReadingView = Exclude<View, { name: 'groups' } | { name: 'list' } | { name: 'bundle' } | { name: 'pick' }>;

/** What the last drawn frame measured. The state needs it to scroll and to know what the user has seen. */
export interface Layout {
  /** False when the terminal is too small for the screen. */
  fits: boolean;
  /** Lines of the scrolling part. */
  page: number;
  maxScroll: number;
  /** The line of each switch or menu option of a reading view. */
  anchors: number[];
}

export interface ScreenState {
  model: PanelModel;
  catalog: Catalog;
  view: View;
  /** The views that Esc goes back to, the nearest one last. */
  back: View[];
  pending: ReadonlyMap<string, PendingChange>;
  /** The last prepared plan of each bundle: the confirmation and the results show its `left` and `byHand`. */
  plans: ReadonlyMap<string, BundlePlan>;
  /** One short line about the last key. The next key clears it. */
  message?: string;
  layout: Layout;
  log: LogEntry[];
  /** The number of the last diagnosis, so that a late answer never lands in another one. */
  ticket: number;
}

export type KeyName =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'page-up'
  | 'page-down'
  | 'home'
  | 'end'
  | 'tab'
  | 'back-tab'
  | 'enter'
  | 'escape'
  | 'backspace'
  | 'interrupt';

type InputEvent =
  | { type: 'key'; key: KeyName }
  /** One typed character. */
  | { type: 'text'; text: string }
  | { type: 'paste'; text: string };

export type ScreenEvent =
  | InputEvent
  | { type: 'measured'; layout: Layout }
  /** `findings` is undefined when the diagnosis itself failed. */
  | { type: 'diagnosed'; ticket: number; findings: Finding[] | undefined }
  | { type: 'result'; result: ChangeResult }
  /** The save is over. A change without a result was not finished. `model` is undefined when it could not be read again. */
  | { type: 'saved'; results: ChangeResult[]; model: PanelModel | undefined }
  /** A signal asks a running save to stop after the current step. */
  | { type: 'stop' };

export type Command =
  | { kind: 'save'; changes: Change[] }
  | { kind: 'stop-save' }
  | { kind: 'diagnose'; id: string; ticket: number }
  | { kind: 'quit' };

export interface Step {
  state: ScreenState;
  command?: Command;
}

export function initialState(model: PanelModel, catalog: Catalog): ScreenState {
  return {
    model,
    catalog,
    view: { name: 'groups', cursor: 0, top: 0 },
    back: [],
    pending: new Map(),
    plans: new Map(),
    layout: { fits: true, page: 1, maxScroll: 0, anchors: [] },
    log: [],
    ticket: 0,
  };
}

// ---- words shared with the drawing

export const SOURCE_TEXT: Record<Source, string> = {
  default: 'the default',
  settings: 'settings.json',
  project: 'a project settings file',
  shell: 'the shell',
  'config-file': 'the OMC config file',
  'other-file': 'another file',
  registration: 'the registration in Claude Code',
};

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** True for a feature that is on while something it needs is missing or could not be checked. */
export function needsCheck(feature: FeatureView): boolean {
  return feature.state === 'on' && feature.missing.length > 0;
}

export function stateWord(view: SwitchView): string {
  if (view.state === 'custom') return 'set, custom';
  return view.state === 'on' && view.mode !== undefined ? `on, ${view.mode}` : view.state;
}

/** The mode as the registry names it. The value comes first, unless the label already starts with it. */
export function modeText(mode: Mode): string {
  return mode.label.toLowerCase().startsWith(mode.value.toLowerCase()) ? mode.label : `${mode.value}: ${mode.label}`;
}

/** The registry switch of a control: the switch of its feature, or of its setting. */
function registrySwitchOf(control: Control): Switch | undefined {
  const { target } = control;
  if ('feature' in target) return REGISTRY.features.find((entry) => entry.id === target.feature)?.switch;
  const setting = REGISTRY.settings.find((entry) => entry.kind === 'option' && entry.name === target.option);
  return setting?.kind === 'option' ? setting.switch : undefined;
}

/** The value that a plain `on` writes for a control: the on value of its registry switch, undefined when it has none. */
function onValueOf(control: Control): string | undefined {
  const sw = registrySwitchOf(control);
  if (sw?.kind === 'env') return sw.on;
  if (sw?.kind === 'command') return sw.env?.on;
  return undefined;
}

/** The mode a change turns on: the mode it names, or for a plain `on` its on value when that value is one of the modes. */
function modeOfChange(change: Pick<PendingChange, 'control' | 'to' | 'mode'>): string | undefined {
  if (change.mode !== undefined || change.to !== 'on') return change.mode;
  const onValue = onValueOf(change.control);
  return change.control.view.modes?.some((mode) => mode.value === onValue) === true ? onValue : undefined;
}

export function changeText(change: Pick<PendingChange, 'control' | 'to' | 'mode'>): string {
  if (change.to === 'reset') return `default (${change.control.view.whenUnset.state})`;
  const mode = modeOfChange(change);
  return change.to === 'on' && mode !== undefined ? `on, ${mode}` : change.to;
}

// ---- features, switches and changes

export function featureById(model: PanelModel, id: string): FeatureView | undefined {
  return model.features.find((feature) => feature.id === id);
}

/** The switches of a feature: its own first, then its options. A value the user types has no switch. */
export function controlsOf(feature: FeatureView): Control[] {
  const own: Control = {
    key: `feature:${feature.id}`,
    target: { feature: feature.id },
    title: feature.title,
    summary: feature.summary,
    view: feature,
    feature,
    isOption: false,
  };
  const options = feature.settings.flatMap((setting): Control[] => {
    if (setting.control === undefined) return [];
    return [
      {
        key: `option:${setting.name}`,
        target: { option: setting.name },
        title: setting.title ?? setting.name,
        summary: setting.summary ?? '',
        view: setting.control,
        feature,
        isOption: true,
      },
    ];
  });
  return [own, ...options];
}

function targetKey(target: Change['target']): string {
  return 'feature' in target ? `feature:${target.feature}` : `option:${target.option}`;
}

/** Features that match every word of the query, the best match first: the title, the names, the summary, then the guide text. */
export function searchFeatures(
  features: readonly FeatureView[],
  query: string,
  guideText: (id: string) => string = () => '',
): FeatureView[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== '');
  if (words.length === 0) return [];
  const rank = (feature: FeatureView, word: string): number => {
    const title = feature.title.toLowerCase();
    if (title.startsWith(word)) return 0;
    if (title.includes(word)) return 1;
    if ([feature.id, ...feature.searchNames].some((name) => name.toLowerCase().includes(word))) return 2;
    if (feature.summary.toLowerCase().includes(word)) return 3;
    return guideText(feature.id).toLowerCase().includes(word) ? 4 : Number.POSITIVE_INFINITY;
  };
  return features
    .map((feature) => ({ feature, score: words.reduce((sum, word) => sum + rank(feature, word), 0) }))
    .filter((match) => Number.isFinite(match.score))
    .sort((a, b) => a.score - b.score)
    .map((match) => match.feature);
}

export function featuresIn(model: PanelModel, scope: Scope): FeatureView[] {
  switch (scope.kind) {
    case 'group':
      return model.features.filter((feature) => feature.group === scope.id);
    case 'on':
      return model.features.filter((feature) => feature.state === 'on');
    case 'check':
      return model.features.filter(needsCheck);
    case 'search':
      return searchFeatures(model.features, scope.query);
  }
}

/** The most serious kinds first: this is the order in which effects are listed. */
export const EFFECT_ORDER: readonly EffectKind[] = [
  'costs-money',
  'sends-data',
  'removes-protection',
  'blocks',
  'git-or-github',
  'writes-files',
  'runs-program',
  'less-context',
];

/** The short label of an effect kind, for the lists and the notes. */
export const EFFECT_TEXT: Record<EffectKind, string> = {
  'costs-money': 'costs money',
  'sends-data': 'sends data',
  'removes-protection': 'removes protection',
  blocks: 'blocks actions',
  'git-or-github': 'uses git or GitHub',
  'writes-files': 'writes files',
  'runs-program': 'runs a program',
  'less-context': 'shortens text',
};

export function effectsWhen(view: SwitchView, when: 'on' | 'off'): Effect[] {
  return view.effects
    .filter((effect) => effect.when === when)
    .sort((a, b) => EFFECT_ORDER.indexOf(a.kind) - EFFECT_ORDER.indexOf(b.kind));
}

/** The states a change can lead to. Going back to a default that depends on something can lead to both. */
function endStates(change: Pick<PendingChange, 'control' | 'to'>): Array<'on' | 'off'> {
  if (change.to !== 'reset') return [change.to];
  const { state } = change.control.view.whenUnset;
  return state === 'depends' ? ['on', 'off'] : [state];
}

/**
 * The effects of a change. An effect of one mode is left out only when the change names another mode: a plain `on` does not say
 * which mode it gives, so it keeps them all.
 */
export function effectsOf(change: PendingChange): Effect[] {
  // A plain `on` writes the on value of the switch, so it keeps only the effects of that value's mode and the effects of no mode.
  const mode = change.mode ?? (change.to === 'on' ? onValueOf(change.control) : undefined);
  return endStates(change)
    .flatMap((when) => effectsWhen(change.control.view, when))
    .filter((effect) => effect.mode === undefined || mode === undefined || effect.mode === mode);
}

/** The state of a switch after the save, as far as the screen can tell: its waiting change, or else the state it has now. */
function stateAfterSave(pending: ReadonlyMap<string, PendingChange>, key: string, view: SwitchView): 'on' | 'off' | 'unknown' {
  const change = pending.get(key);
  if (change !== undefined) {
    const ends = endStates(change);
    return ends.length === 1 ? ends[0] : 'unknown';
  }
  return view.state === 'on' || view.state === 'off' ? view.state : 'unknown';
}

/** The features that can meet a need: the features of a `switch` gap (its `anyOf`). Empty for every other gap. */
function gapFeatures(model: PanelModel, gap: Gap): FeatureView[] {
  return (gap.anyOf ?? []).flatMap((id) => featureById(model, id) ?? []);
}

/** A need in words. One that many features can meet names the first three by their titles, not all of them by id. */
export function gapText(model: PanelModel, gap: Gap): string {
  const titles = gapFeatures(model, gap).map((feature) => feature.title);
  if (titles.length <= 3) return gap.text;
  return `Turn on one of: ${titles.slice(0, 3).join(', ')} or ${titles.length - 3} more.`;
}

export interface OpenCondition {
  text: string;
  /** The title of the feature in the same save that meets the condition. */
  metBy?: string;
  /** A warning: the change breaks something, or another source decides. It is not a condition that is still missing. */
  warning?: true;
}

/**
 * The titles of the features that stop working when `feature` goes off: each is on after the save and needs `feature`, and no other
 * alternative of that need is on after the save.
 */
function stopsWorking(state: ScreenState, feature: FeatureView): string[] {
  if (feature.state !== 'on') return [];
  const onAfterSave = (id: string): boolean => {
    const other = featureById(state.model, id);
    return other !== undefined && stateAfterSave(state.pending, `feature:${other.id}`, other) === 'on';
  };
  return state.model.features
    .filter((other) => other.id !== feature.id && stateAfterSave(state.pending, `feature:${other.id}`, other) === 'on')
    .filter((other) =>
      other.requires.some((alternatives) => alternatives.includes(feature.id) && !alternatives.some((id) => id !== feature.id && onAfterSave(id))),
    )
    .map((other) => other.title);
}

/** Everything that still stands between a change and a working feature. */
export function openConditions(state: ScreenState, change: PendingChange): OpenCondition[] {
  const { control } = change;
  const { feature } = control;
  const open: OpenCondition[] = [];
  // A shell value that settings.json repeats is taken; the shell wins over the saved value only when it exports this value.
  if (control.view.source === 'shell') {
    open.push({ text: 'If your shell profile exports this value, it wins over what is saved here.', warning: true });
  }
  if (!control.isOption && endStates(change).includes('off')) {
    for (const title of stopsWorking(state, feature)) open.push({ text: `${title} stops working`, warning: true });
  }
  if (!endStates(change).includes('on')) return open;
  // A feature that has no switch of its own (a manual one) is switched by its settings, so a setting does not need it.
  if (control.isOption && !feature.offeredByHand && stateAfterSave(state.pending, `feature:${feature.id}`, feature) === 'off') {
    open.push({ text: `${feature.title} is off, and this setting does nothing without it.`, warning: true });
  }
  for (const gap of gapsAfterSave(state.model, plannedOf(state.pending), feature)) {
    const met = (gap.anyOf ?? []).map((id) => metBySave(state, id)).find((title) => title !== undefined);
    const text = gapText(state.model, gap);
    open.push(met === undefined ? { text } : { text, metBy: met });
  }
  return open;
}

/** The title of the feature that a switch id names, when that switch is on after the save; otherwise undefined. An option is a setting of a feature. */
function metBySave(state: ScreenState, id: string): string | undefined {
  if (!id.startsWith('option:')) {
    const feature = featureById(state.model, id);
    return feature !== undefined && stateAfterSave(state.pending, `feature:${feature.id}`, feature) === 'on' ? feature.title : undefined;
  }
  const control = controlOfSwitch(state.model, id);
  if (control === undefined) return undefined;
  return stateAfterSave(state.pending, control.key, control.view) === 'on' ? control.feature.title : undefined;
}

/** The waiting changes as `gapsAfter` reads them: a feature id, or `option:<name>` for a setting. */
export function plannedOf(pending: ReadonlyMap<string, PendingChange>): PlannedChange[] {
  const planned: PlannedChange[] = [];
  for (const [key, change] of pending) {
    const id = key.startsWith('feature:') ? key.slice('feature:'.length) : key;
    planned.push({ id, to: change.to, ...(change.mode === undefined ? {} : { mode: change.mode }) });
  }
  return planned;
}

/** The gaps of a feature once the planned changes are saved. A model without `gapsAfter` keeps the gaps it holds. */
export function gapsAfterSave(model: PanelModel, planned: readonly PlannedChange[], feature: FeatureView): Gap[] {
  return model.gapsAfter === undefined ? feature.gaps : model.gapsAfter(feature.id, planned);
}

/** The state with every waiting change applied: what a bundle plan and the lists read. Nothing is written. */
export function withPending(model: PanelModel, pending: ReadonlyMap<string, PendingChange>): PanelModel {
  if (pending.size === 0) return model;
  const applied = (view: SwitchView, change: PendingChange): SwitchView => {
    const to = change.to === 'reset' ? change.control.view.whenUnset.state : change.to;
    const mode = to === 'on' ? change.mode ?? view.mode : undefined;
    return { ...view, state: to, mode, ...(change.to === 'reset' ? { source: 'default' as const } : {}) };
  };
  // A need that a switch meets is met once that switch is on after the save, also when it only waits: the gap goes, in the lists and the bundles alike.
  const met = new Set<string>();
  const withSwitches = model.features.map((feature) => {
    let next = feature;
    const own = pending.get(`feature:${feature.id}`);
    if (own !== undefined) next = { ...next, ...applied(feature, own) };
    if (stateAfterSave(pending, `feature:${feature.id}`, feature) === 'on') met.add(feature.id);
    const options = feature.settings.map((setting) => {
      const change = pending.get(`option:${setting.name}`);
      if (setting.control === undefined) return setting;
      if (stateAfterSave(pending, `option:${setting.name}`, setting.control) === 'on') met.add(`option:${setting.name}`);
      return change === undefined ? setting : { ...setting, control: applied(setting.control, change) };
    });
    return { ...next, settings: options };
  });
  const onNow = (id: string): boolean => met.has(id);
  const planned = plannedOf(pending);
  const features = withSwitches.map((feature) => {
    // The needs are read with the planned values, so a need that a waiting value fills is no gap, and one that is still open stays.
    const gaps = gapsAfterSave(model, planned, feature).filter((gap) => !(gap.kind === 'switch' && (gap.anyOf ?? []).some(onNow)));
    return { ...feature, gaps, missing: gaps.map((gap) => gap.text) };
  });
  return { ...model, features };
}

const nowCache = new WeakMap<ReadonlyMap<string, PendingChange>, { base: PanelModel; now: PanelModel }>();

/** `withPending` on the state's model, computed once per set of waiting changes. */
export function modelNow(state: ScreenState): PanelModel {
  const cached = nowCache.get(state.pending);
  if (cached !== undefined && cached.base === state.model) return cached.now;
  const now = withPending(state.model, state.pending);
  nowCache.set(state.pending, { base: state.model, now });
  return now;
}

/** The waiting changes in the order they are saved: a feature comes after the ones it needs. */
export function pendingChanges(state: ScreenState): PendingChange[] {
  const ordered: PendingChange[] = [];
  const visited = new Set<string>();
  const add = (change: PendingChange): void => {
    if (visited.has(change.control.key)) return;
    visited.add(change.control.key);
    const needed = change.control.isOption
      ? [change.control.feature]
      : change.control.feature.gaps.flatMap((gap) => gapFeatures(state.model, gap));
    for (const feature of needed) {
      const other = state.pending.get(`feature:${feature.id}`);
      if (other !== undefined) add(other);
    }
    ordered.push(change);
  };
  for (const change of state.pending.values()) add(change);
  return ordered;
}

function toChange(change: PendingChange): Change {
  return {
    target: change.control.target,
    to: change.to,
    ...(change.mode === undefined ? {} : { mode: change.mode }),
    expected: change.control.view.revision,
    ...(change.force ? { force: true } : {}),
  };
}

/** 1 when the last try of any change did not go through, else 0. */
export function exitCodeOf(state: ScreenState): number {
  const last = new Map(state.log.map((entry) => [entry.key, entry.status]));
  return [...last.values()].every((status) => status === 'changed' || status === 'unchanged') ? 0 : 1;
}

// ---- moving between views

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(value, high));
}

function say(state: ScreenState, message: string): ScreenState {
  return { ...state, message };
}

function open(state: ScreenState, view: View): ScreenState {
  return { ...state, view, back: [...state.back, rowKept(state)] };
}

/** A bundle view that a question opens over keeps the row its cursor is on, so the answer can put the cursor back on it. */
function rowKept(state: ScreenState): View {
  const { view } = state;
  if (view.name !== 'bundle') return view;
  const key = rowKeyAt(bundleRowsOf(state, view.id, view.expanded), view.cursor);
  return key === undefined ? view : { ...view, at: key };
}

/** The cursor on the row with this key, counted among the rows that take the cursor. A row that is gone leaves the cursor where it is. */
function cursorOnRow(rows: readonly BundleRow[], key: string, fallback: number): number {
  const at = rows.findIndex((row) => rowKey(row) === key);
  return at < 0 ? fallback : rows.slice(0, at).filter(isSelectableBundle).length;
}

function goBack(state: ScreenState): ScreenState {
  const previous = state.back.at(-1);
  if (previous === undefined) return say(state, 'This is the first view. q quits.');
  // A confirmation is read again from its first line: the changes it lists may have changed since it was left.
  const read = previous.name === 'confirm' ? { ...previous, read: false, scroll: 0 } : previous;
  // A bundle view comes back on the row its question opened on.
  const view =
    read.name === 'bundle' && read.at !== undefined
      ? { ...read, cursor: cursorOnRow(bundleRowsOf(state, read.id, read.expanded), read.at, read.cursor) }
      : read;
  return { ...state, view, back: state.back.slice(0, -1) };
}

function openMenu(
  state: ScreenState,
  menu: { title: string; text: string[]; options: MenuOption[]; cursor?: number; leaving?: boolean },
): ScreenState {
  const { title, text, options, cursor = 0, leaving = false } = menu;
  return open(state, { name: 'menu', title, text, options, leaving, scroll: 0, cursor });
}

/** A row of a list of features or of search results: a feature, or a bundle that the search found. */
export type ListItem = { kind: 'feature'; feature: FeatureView } | { kind: 'bundle'; id: string };

export function listItems(state: ScreenState, view: Extract<View, { name: 'list' }>): ListItem[] {
  if (view.scope.kind !== 'search') return featuresIn(state.model, view.scope).map((feature): ListItem => ({ kind: 'feature', feature }));
  return searchRows(state).map((row: SearchRow): ListItem => (row.kind === 'bundle' ? { kind: 'bundle', id: row.bundle.id } : { kind: 'feature', feature: row.feature }));
}

/** The rows that the cursor moves over in the current view. */
function rowCount(state: ScreenState): number {
  const { view } = state;
  switch (view.name) {
    case 'groups':
      return selectableCount(homeRows(state), isSelectableHome);
    case 'list':
      return listItems(state, view).length;
    case 'bundle':
      return selectableCount(bundleRowsOf(state, view.id, view.expanded), isSelectableBundle);
    case 'pick':
      return pickRows(state).length;
    default:
      return 0;
  }
}

/** The new row for a key that moves in a list, or undefined for any other key. */
function movedRow(input: string, cursor: number, count: number, page: number): number | undefined {
  const last = Math.max(0, count - 1);
  switch (input) {
    case 'up':
    case 'k':
      return clamp(cursor - 1, 0, last);
    case 'down':
    case 'j':
      return clamp(cursor + 1, 0, last);
    case 'page-up':
      return clamp(cursor - page, 0, last);
    case 'page-down':
      return clamp(cursor + page, 0, last);
    case 'home':
      return 0;
    case 'end':
      return last;
    default:
      return undefined;
  }
}

/** Scrolls a page. The cursor stays on its switch while that is visible, else it takes a visible one: Space never acts unseen. */
function scrolled(view: ReadingView, layout: Layout, to: number): ReadingView {
  const scroll = clamp(to, 0, layout.maxScroll);
  const visible = (line: number | undefined): boolean => line !== undefined && line >= scroll && line < scroll + layout.page;
  if (visible(layout.anchors[view.cursor])) return { ...view, scroll };
  const cursor = scroll >= view.scroll ? layout.anchors.findIndex(visible) : layout.anchors.findLastIndex(visible);
  return { ...view, scroll, cursor };
}

/** One step in a page: to the next switch when it is visible, else one line further. */
function stepped(view: ReadingView, layout: Layout, by: 1 | -1): ReadingView {
  const visible = (line: number): boolean => line >= view.scroll && line < view.scroll + layout.page;
  const next =
    by === 1
      ? layout.anchors.findIndex((line, index) => index > view.cursor && visible(line))
      : layout.anchors.findLastIndex((line, index) => index < view.cursor && visible(line));
  return next >= 0 ? { ...view, cursor: next } : scrolled(view, layout, view.scroll + by);
}

/** The view after a key that moves in a page, or undefined for any other key. */
function movedPage(input: string, view: ReadingView, layout: Layout): ReadingView | undefined {
  const page = Math.max(1, layout.page - 1);
  switch (input) {
    case 'up':
    case 'k':
      return stepped(view, layout, -1);
    case 'down':
    case 'j':
      return stepped(view, layout, 1);
    case 'page-up':
      return scrolled(view, layout, view.scroll - page);
    case 'page-down':
      return scrolled(view, layout, view.scroll + page);
    case 'home':
      return scrolled(view, layout, 0);
    case 'end':
      return scrolled(view, layout, layout.maxScroll);
    default:
      return undefined;
  }
}

/** Fits the view to the frame that was measured, and notes when the end of the confirmation has been shown. */
function measured(state: ScreenState, layout: Layout): ScreenState {
  const next = { ...state, layout };
  const { view } = next;
  if (view.name === 'groups') {
    const cursor = clamp(view.cursor, 0, Math.max(0, rowCount(next) - 1));
    const top = homeTop(homeRows(next), cursor, view.top, layout.page);
    return cursor === view.cursor && top === view.top ? next : { ...next, view: { ...view, cursor, top } };
  }
  if (view.name === 'bundle') {
    const cursor = clamp(view.cursor, 0, Math.max(0, rowCount(next) - 1));
    const top = bundleTop(bundleRowsOf(next, view.id, view.expanded), cursor, view.top, layout.page);
    return cursor === view.cursor && top === view.top ? next : { ...next, view: { ...view, cursor, top } };
  }
  if (view.name === 'list') {
    const cursor = clamp(view.cursor, 0, Math.max(0, rowCount(next) - 1));
    return cursor === view.cursor ? next : { ...next, view: { ...view, cursor } };
  }
  if (view.name === 'pick') {
    const cursor = clamp(view.cursor, 0, Math.max(0, rowCount(next) - 1));
    return cursor === view.cursor ? next : { ...next, view: { ...view, cursor } };
  }
  // A frame that does not fit shows nothing of the view.
  if (!layout.fits) return next;
  let scroll = clamp(view.scroll, 0, layout.maxScroll);
  const line = layout.anchors[view.cursor];
  if (line !== undefined && line < scroll) scroll = line;
  if (line !== undefined && line >= scroll + layout.page) scroll = line - layout.page + 1;
  if (view.name === 'confirm') return { ...next, view: { ...view, scroll, read: view.read || scroll >= layout.maxScroll } };
  return { ...next, view: { ...view, scroll } };
}

// ---- changing a switch

function put(state: ScreenState, control: Control, to: Change['to'], mode: string | undefined, force: boolean): ScreenState {
  const pending = new Map(state.pending);
  pending.set(control.key, { control, to, ...(mode === undefined ? {} : { mode }), force });
  return { ...state, pending };
}

function forget(state: ScreenState, control: Control): ScreenState {
  const pending = new Map(state.pending);
  pending.delete(control.key);
  return { ...state, pending };
}

/** The features that can meet the first open need of a switch. One need may name several features; one of them is enough. */
function proposals(state: ScreenState, control: Control, declined: readonly string[]): FeatureView[] {
  const { feature } = control;
  const needs = control.isOption
    ? stateAfterSave(state.pending, `feature:${feature.id}`, feature) === 'off'
      ? [[feature]]
      : []
    : feature.gaps
        .map((gap) => gapFeatures(state.model, gap))
        .filter((named) => named.every((other) => stateAfterSave(state.pending, `feature:${other.id}`, other) !== 'on'));
  // A switch that another place decides is not offered: turning it on here would change nothing, so its need stays in the confirmation.
  const open = needs.map((named) =>
    named.filter(
      (other) =>
        other.canToggle &&
        other.state !== 'custom' &&
        other.held === undefined &&
        heldByHand(other) === undefined &&
        !declined.includes(targetKey({ feature: other.id })),
    ),
  );
  return open.find((named) => named.length > 0) ?? [];
}

/** Proposes to turn on what the changes in `queue` need. The screen never turns on a second feature by itself. `declined` is skipped. */
function propose(state: ScreenState, queue: Control[], declined: string[]): ScreenState {
  for (const control of queue) {
    const others = proposals(state, control, declined);
    if (others.length === 0) continue;
    return openMenu(state, {
      title: `${control.title} needs another feature`,
      text: [others.length === 1 ? 'It does nothing until this one is on too.' : 'It does nothing until one of these is on too.'],
      options: [
        ...others.map((other): MenuOption => {
          const [needed] = controlsOf(other);
          return { label: `Also turn on ${other.title}`, action: { kind: 'also', control: needed, queue: [...queue, needed], declined } };
        }),
        { label: `Only ${control.title}`, action: { kind: 'close' } },
      ],
    });
  }
  return state;
}

// A value held in settings.json that the panel does not know is replaced too, even when another layer (the shell) shows a known state.
function holdsUnknown(control: Control): boolean {
  return control.view.state === 'custom' || control.view.storedCustom === true;
}

// A stored list that is not text is replaced by hand only: the text says how, and the screen asks nothing.
function heldByHand(view: SwitchView): string | undefined {
  return view.storedCustom === true ? view.howTo : undefined;
}

/** Notes a change. A value the panel does not know is replaced only after its own confirmation. `queue` goes on once the change is noted. */
function choose(
  state: ScreenState,
  control: Control,
  to: Change['to'],
  mode: string | undefined,
  force: boolean,
  queue: Control[] = [control],
  declined: string[] = [],
): ScreenState {
  const agreed = force || state.pending.get(control.key)?.force === true;
  if (holdsUnknown(control) && !agreed) return askReplace(state, control, to, mode, queue, declined);
  // Picking the state the switch already has is no change, so nothing waits for it. Agreeing to replace a stored unknown value always changes the file.
  const unknownStored = control.view.storedCustom === true;
  const sameAsNow = to === control.view.state && mode === control.view.mode && !unknownStored;
  const changed = sameAsNow ? forget(state, control) : put(state, control, to, mode, agreed);
  return to === 'on' ? propose(changed, queue, declined) : changed;
}

/** The question before a value the panel does not know is replaced. Agreeing goes on with `queue`; keeping it skips only this switch. */
function askReplace(
  state: ScreenState,
  control: Control,
  to: Change['to'],
  mode: string | undefined,
  queue: Control[],
  declined: string[],
): ScreenState {
  const text =
    control.view.state === 'custom'
      ? 'It is set to a value the panel does not know. The panel does not show that value and cannot bring it back.'
      : 'settings.json holds a value the panel does not know. The panel does not show that value and cannot bring it back.';
  return openMenu(state, {
    title: `Replace the value of ${control.title}?`,
    text: [text],
    options: [
      { label: 'Keep the value', action: { kind: 'keep', control, queue, declined } },
      {
        label: `Replace it with: ${changeText({ control, to, mode })}`,
        action: { kind: 'choose', control, to, ...(mode === undefined ? {} : { mode }), force: true, queue, declined },
      },
    ],
  });
}

/** Turns on a switch that another change needs. A value the panel does not know is replaced only after the question of choose(). */
function also(state: ScreenState, control: Control, queue: Control[], declined: string[]): ScreenState {
  const agreed = state.pending.get(control.key)?.force === true;
  if (holdsUnknown(control) && !agreed) return askReplace(state, control, 'on', undefined, queue, declined);
  return propose(put(state, control, 'on', undefined, agreed), queue, declined);
}

/** Keeps a value the panel does not know: this switch stays as it is, and the needs of the others in `queue` go on. */
function keep(state: ScreenState, control: Control, queue: Control[], declined: string[]): ScreenState {
  return propose(state, queue.filter((other) => other.key !== control.key), [...declined, control.key]);
}

const READ_ONLY = 'Read only: nothing can be changed. Fix it, then run omc features again.';

/** Why a switch cannot be changed here, or undefined when it can. */
function blockedReason(state: ScreenState, control: Control): string | undefined {
  if (state.model.problem !== undefined) return READ_ONLY;
  if (control.view.held !== undefined) return heldBlock(state, control);
  const held = heldByHand(control.view);
  if (held !== undefined) return held;
  if (control.view.canToggle) return undefined;
  if (control.view.howTo === undefined) return control.view.note ?? 'This one cannot be switched from here.';
  return state.view.name === 'details' ? 'Set this one by hand; "By hand" says how.' : 'Set this one by hand; Enter shows how.';
}

/**
 * A switch that the shell or the project file decides: a change here would not change it. The sentence says who decides and where to
 * change it. A switch by hand gets its instruction instead of a command. A project file's variable also gets the command that writes the
 * user's own setting, except when OMC_SECURITY=strict forces the switch: the command writes a setting that strict overrides. Strict that
 * settings.json sets is undone by turning `security` off, so a waiting change of it is named as the step to save first.
 */
function heldBlock(state: ScreenState, control: Control): string {
  const { view, feature } = control;
  const securityChange = state.pending.get('feature:security');
  if (view.forcedByStrict === true && view.source === 'settings' && securityChange !== undefined && endStates(securityChange).includes('off')) {
    return 'Save the change that turns security off first, then change this switch.';
  }
  const nothing = `${view.held} A change here would do nothing.`;
  if (!view.canToggle) return view.howTo === undefined ? nothing : `${nothing} ${view.howTo}`;
  if (view.source !== 'project' || control.isOption || view.forcedByStrict === true) return nothing;
  return `${view.held} A change here would do nothing in this project. To write your own setting, run omc features enable ${feature.id} or omc features disable ${feature.id}; the project file still wins here.`;
}

function chooser(state: ScreenState, control: Control): ScreenState {
  const blocked = blockedReason(state, control);
  if (blocked !== undefined) return say(state, blocked);
  const { view } = control;
  const waiting = state.pending.get(control.key);
  const modes = view.modes ?? [];
  const pick = (to: Change['to'], mode?: string): MenuAction => ({
    kind: 'choose',
    control,
    to,
    ...(mode === undefined ? {} : { mode }),
    force: false,
  });
  // When the on value is one of the modes, that mode's entry is the `On` entry: a standard entry would write the same value.
  const onValue = onValueOf(control);
  const standard: Array<{ label: string; to: Change['to'] }> = [];
  if (modes.length === 0) standard.push({ label: 'On', to: 'on' });
  else if (!modes.some((mode) => mode.value === onValue)) standard.push({ label: 'On, standard mode', to: 'on' });
  const choices: Array<{ label: string; to: Change['to']; mode?: string }> = [
    ...standard,
    ...modes.map((mode) => ({ label: `On, ${modeText(mode)}`, to: 'on' as const, mode: mode.value })),
    { label: 'Off', to: 'off' },
  ];
  // Nothing is saved for a default, and a registration has no default to go back to.
  if (view.canReset && view.source !== 'default' && view.source !== 'registration') {
    choices.push({ label: `Back to the default: ${view.whenUnset.state}`, to: 'reset' });
  }
  const isNow = (choice: { to: Change['to']; mode?: string }): boolean => choice.to === view.state && choice.mode === view.mode;
  const selected = choices.findIndex((choice) =>
    waiting === undefined ? isNow(choice) : choice.to === waiting.to && choice.mode === waiting.mode,
  );
  return openMenu(state, {
    title: control.title,
    text: [`Now: ${stateWord(view)}. Nothing is saved until you confirm it.`],
    options: [
      ...choices.map((choice) => ({
        label: isNow(choice) ? `${choice.label} (now)` : choice.label,
        action: pick(choice.to, choice.mode),
      })),
      { label: 'Leave it as it is', action: { kind: 'forget', control } },
    ],
    cursor: Math.max(0, selected),
  });
}

/**
 * The switch as the files hold it. A control of a list or a search may carry the waiting changes in its view; Space goes on from the
 * saved state, so a second press on a `depends` switch that was turned on reaches `off` instead of taking the change back.
 */
function savedOf(state: ScreenState, control: Control): Control {
  return controlOfSwitch(state.model, control.isOption ? control.key : control.feature.id) ?? control;
}

/** Space: the other state, and back to no change. A switch that is neither on nor off goes on, off, no change. */
function toggle(state: ScreenState, control: Control): ScreenState {
  const blocked = blockedReason(state, control);
  if (blocked !== undefined) return say(state, blocked);
  const saved = savedOf(state, control);
  const { state: now } = saved.view;
  const waiting = state.pending.get(control.key);
  if (waiting !== undefined) {
    const offIsNext = waiting.to === 'on' && (now === 'depends' || now === 'custom');
    return offIsNext ? choose(state, control, 'off', undefined, false) : forget(state, control);
  }
  if (now === 'on') return choose(state, control, 'off', undefined, false);
  return (saved.view.modes ?? []).length > 0 ? chooser(state, control) : choose(state, control, 'on', undefined, false);
}

// ---- saving, diagnosing, quitting

function review(state: ScreenState): ScreenState {
  if (state.model.problem !== undefined) return say(state, READ_ONLY);
  if (state.pending.size === 0) return say(state, 'Nothing to save yet. Space changes a feature.');
  return open(state, { name: 'confirm', read: false, scroll: 0, cursor: -1 });
}

function startSave(state: ScreenState): Step {
  const changes = pendingChanges(state);
  return {
    // Views left in the back stack show what was true before this save: a confirmation lists those changes, a menu offers them,
    // a diagnosis reports them. They are dropped, so Esc after the save cannot bring them back.
    state: {
      ...state,
      back: state.back.filter((view) => view.name !== 'confirm' && view.name !== 'menu' && view.name !== 'diagnosis'),
      view: { name: 'saving', changes, results: [], stopping: false, scroll: 0, cursor: -1 },
    },
    command: { kind: 'save', changes: changes.map(toChange) },
  };
}

function stopSave(state: ScreenState): Step {
  if (state.view.name !== 'saving') return { state };
  return { state: { ...state, view: { ...state.view, stopping: true } }, command: { kind: 'stop-save' } };
}

/** What the state after the save says about a change that was saved: another source that still decides, or missing conditions. */
function notesAfter(model: PanelModel, change: PendingChange): string[] {
  const feature = featureById(model, change.control.feature.id);
  const control = feature && controlsOf(feature).find((candidate) => candidate.key === change.control.key);
  if (feature === undefined || control === undefined) return [];
  const { view } = control;
  const holds = change.to === 'reset' ? view.source === 'default' || view.state === view.whenUnset.state : view.state === change.to;
  if (!holds) {
    const note = view.note === undefined ? '' : ` ${view.note}`;
    return [`The state is still "${stateWord(view)}", from ${SOURCE_TEXT[view.source]}.${note}`];
  }
  return view.state === 'on' ? feature.gaps.map((gap) => gapText(model, gap)) : [];
}

function saved(state: ScreenState, results: ChangeResult[], model: PanelModel | undefined): Step {
  const { view } = state;
  if (view.name !== 'saving') return { state };
  const reason = view.stopping ? 'The save was stopped' : 'The save ended with an error';
  const entries = view.changes.map((change): LogEntry => {
    const { control } = change;
    const result = results.find((candidate) => targetKey(candidate.target) === control.key) ?? {
      status: 'skipped' as const,
      message: `${reason} before this change was finished. The setting may already have been written to settings.json. Check it with: omc features show ${control.feature.id}`,
    };
    const done = result.status === 'changed' || result.status === 'unchanged';
    return {
      key: control.key,
      title: control.isOption ? `${control.feature.title}: ${control.title}` : control.title,
      change: changeText(change),
      status: result.status,
      message: result.message,
      notes: done && model !== undefined ? notesAfter(model, change) : [],
      appliesAfter: control.feature.appliesAfter,
    };
  });
  const next: ScreenState = {
    ...state,
    model: model ?? { ...state.model, problem: 'The state could not be read again after the save. Start omc features again.' },
    pending: new Map(),
    // The results show the plans of this save; the screen keeps none after it.
    plans: new Map(),
    log: [...state.log, ...entries],
    view: { name: 'results', entries, plans: state.plans, scroll: 0, cursor: -1 },
  };
  return view.stopping ? { state: next, command: { kind: 'quit' } } : { state: next };
}

function diagnose(state: ScreenState, id: string): Step {
  const ticket = state.ticket + 1;
  return {
    state: { ...open(state, { name: 'diagnosis', id, ticket, failed: false, scroll: 0, cursor: -1 }), ticket },
    command: { kind: 'diagnose', id, ticket },
  };
}

function diagnosed(state: ScreenState, ticket: number, findings: Finding[] | undefined): ScreenState {
  // The help may be open above the diagnosis.
  const fill = (view: View): View =>
    view.name === 'diagnosis' && view.ticket === ticket
      ? { ...view, failed: findings === undefined, ...(findings === undefined ? {} : { findings }) }
      : view;
  return { ...state, view: fill(state.view), back: state.back.map(fill) };
}

function quit(state: ScreenState): Step {
  return { state, command: { kind: 'quit' } };
}

/** Quits at once when nothing waits, else asks. */
function leave(state: ScreenState): Step {
  if (state.pending.size === 0) return quit(state);
  return {
    state: openMenu(state, {
      title: `${plural(state.pending.size, 'change')} not saved`,
      text: ['Quit now and nothing of this is kept.'],
      options: [
        { label: 'Review and save', action: { kind: 'review' } },
        { label: 'Quit without saving', action: { kind: 'quit' } },
        { label: 'Stay here', action: { kind: 'close' } },
      ],
      leaving: true,
    }),
  };
}

// ---- bundles

/** The control of a change's target in the saved state. */
function controlOfTarget(model: PanelModel, target: Change['target']): Control | undefined {
  if ('feature' in target) {
    const feature = featureById(model, target.feature);
    return feature === undefined ? undefined : controlsOf(feature)[0];
  }
  return controlOfSwitch(model, `option:${target.option}`);
}

/** The bundle plan's answers as a fresh start: nothing picked, nothing left out, no consent given yet. */
function freshAnswers(to: 'on' | 'off'): Answers {
  return { to, picks: [], without: [], consent: {} };
}

/**
 * Goes on with a bundle plan. The plan is read again on every step, so an answer that changes the plan (a pick, a part left out)
 * is seen by the next question. A plan that is ready puts its changes into the waiting ones, tagged with the bundle.
 */
function flow(state: ScreenState, id: string, answers: Answers): Step {
  if (state.model.problem !== undefined) return { state: say(state, READ_ONLY) };
  // A part or add-on that was changed by hand and still waits counts as the plan's `with` or `without`: the bundle does not undo it.
  // A route is not one of them: the plan reads a route that was changed by hand from the model with the waiting changes.
  const bundle = state.catalog.bundles.find((candidate) => candidate.id === id);
  const parts = bundle?.choices.filter((choice) => choice.pick === 'all').flatMap((choice) => choice.of) ?? [];
  const optional = [...parts, ...(bundle?.addons ?? [])].map((member) => member.feature);
  const handChanges = optional.flatMap((feature) => {
    const waiting = state.pending.get(`feature:${feature}`);
    return waiting === undefined || waiting.bundle !== undefined ? [] : [[feature, waiting.to] as const];
  });
  const plan = planBundle(modelNow(state), state.catalog, id, answers.to, {
    picks: answers.picks,
    with: handChanges.filter(([, to]) => to === 'on').map(([feature]) => feature),
    without: [...answers.without, ...handChanges.filter(([, to]) => to !== 'on').map(([feature]) => feature)],
  });
  if (plan.status === 'invalid') return { state: say(state, plan.problem ?? 'This bundle cannot be changed here.') };
  if (plan.status === 'needs-pick') {
    const [question] = plan.questions;
    if (question === undefined) return { state: say(state, 'This bundle needs a choice the panel cannot show.') };
    return {
      state: open(state, {
        name: 'pick',
        bundle: id,
        question,
        answers,
        picked: [],
        cursor: 0,
        query: '',
        typing: false,
        scroll: 0,
      }),
    };
  }
  // A change made by hand that waits stays by hand, also when the plan names the switch: it is not added, and the message says so.
  // The exception is a route that the question picked: the pick is the newer decision, so it takes the place of the hand change.
  const keptByHand = (key: string): boolean => {
    const waiting = state.pending.get(key);
    return waiting !== undefined && waiting.bundle === undefined && !(key.startsWith('feature:') && answers.picks.includes(key.slice('feature:'.length)));
  };
  // What stays by hand is not saved by this bundle, so the question about its money or protection is not asked for it.
  const consents = plan.consent.flatMap((consent) => {
    const items = consent.items.filter((item) => !keptByHand(item.id.startsWith('option:') ? item.id : `feature:${item.id}`));
    return items.length === 0 ? [] : [{ ...consent, items }];
  });
  const asked = consents.find((consent) => answers.consent[consent.kind] === undefined);
  if (asked !== undefined) return { state: consentMenu(state, id, answers, asked) };
  if (plan.status === 'nothing') return { state: nothingToDo(state, plan) };
  const pending = new Map(state.pending);
  const kept: string[] = [];
  let added = 0;
  for (const change of plan.changes) {
    const control = controlOfTarget(state.model, change.target);
    if (control === undefined) continue;
    if (keptByHand(control.key)) {
      kept.push(control.title);
      continue;
    }
    // The change made by hand that this one takes the place of is kept, so that taking the bundle back puts it back.
    const earlier = state.pending.get(control.key);
    const replaced = earlier === undefined ? undefined : earlier.bundle === undefined ? earlier : earlier.replaced;
    pending.set(control.key, {
      control,
      to: change.to,
      ...(change.mode === undefined ? {} : { mode: change.mode }),
      force: change.force === true,
      bundle: id,
      ...(replaced === undefined ? {} : { replaced }),
    });
    added += 1;
  }
  const title = state.catalog.bundles.find((bundle) => bundle.id === id)?.title ?? id;
  const stays = kept.length === 0 ? '' : ` ${kept.join(', ')} stays as you set it by hand.`;
  if (added === 0) return { state: say(state, `Nothing more to change for ${title}.${stays}`) };
  const plans = new Map(state.plans);
  plans.set(id, plan);
  return { state: say({ ...state, pending, plans }, `${plural(added, 'change')} waiting for ${title}. s saves them.${stays}`) };
}

/** A plan without changes. What stays off and what is done by hand is shown with its reason; without either, one line says it. */
/** Added to the line of a switch that a plan leaves on, when turning it off would remove protection: the way to turn it off anyway. */
export const PROTECTION_HINT = 'Space on its row turns it off; the confirmation asks about the protection again.';

export function leftLine(model: PanelModel, item: PlanLeft, to: 'on' | 'off'): string {
  const feature = featureById(model, item.id);
  const protects =
    to === 'off' &&
    feature !== undefined &&
    feature.state === 'on' &&
    feature.effects.some((effect) => effect.when === 'off' && effect.kind === 'removes-protection');
  if (!protects) return `${item.title}: ${item.text}`;
  // The hint is a sentence of its own, so the text of the item gets its full stop first.
  const sentence = /[.!?]$/.test(item.text) ? item.text : `${item.text}.`;
  return `${item.title}: ${sentence} ${PROTECTION_HINT}`;
}

function nothingToDo(state: ScreenState, plan: BundlePlan): ScreenState {
  const message = plan.to === 'on' ? 'Nothing to turn on here.' : 'Nothing to turn off here.';
  const reasons = [...plan.byHand.map((item) => `${item.title}: ${item.howTo}`), ...plan.left.map((item) => leftLine(state.model, item, plan.to))];
  if (reasons.length === 0) return say(state, message);
  // The description of the bundle lists the steps by hand and what stays off.
  if (plan.to === 'on') return say(openBundleDetails(state, plan.bundle), message);
  return openMenu(state, { title: message.slice(0, -1), text: reasons, options: [{ label: 'Go back', action: { kind: 'close' } }] });
}

function openBundleDetails(state: ScreenState, id: string): ScreenState {
  return open(state, { name: 'bundle-details', id, scroll: 0, cursor: -1 });
}

/** The part or add-on that can be left out to avoid an effect, or undefined when the bundle needs the item. An option goes with its feature. */
function leavableFeature(bundle: BundleEntry | undefined, item: PlanConsent['items'][number]): string | undefined {
  if (item.role === 'part' || item.role === 'addon') return item.id;
  if (item.role !== 'option' || bundle === undefined) return undefined;
  const parts = bundle.choices.flatMap((choice) => (choice.pick === 'all' ? choice.of : []));
  return [...parts, ...bundle.addons].find((member) => member.options?.some(({ name }) => item.id === `option:${name}`))?.feature;
}

/**
 * The question of one kind of consent (money, or a removed protection). The first answer is always the one without the effect:
 * `Leave these out` when every item is a part or an add-on, else not to turn the bundle on. When the bundle needs only some of the
 * items, a third answer turns it on without the others.
 */
function consentMenu(state: ScreenState, id: string, answers: Answers, consent: PlanConsent): ScreenState {
  const bundle = state.catalog.bundles.find((candidate) => candidate.id === id);
  const title = bundle?.title ?? id;
  const label = consent.kind === 'costs-money' ? 'Costs money' : 'Removes protection';
  const extras = answers.to === 'on' ? consent.items.filter((item) => leavableFeature(bundle, item) !== undefined) : [];
  const needed = consent.items.filter((item) => !extras.includes(item));
  const without = [...new Set([...answers.without, ...extras.flatMap((item) => leavableFeature(bundle, item) ?? [])])];
  const answer = (kind: 'leave' | 'allow', leftOut: string[]): MenuAction => ({
    kind: 'flow',
    bundle: id,
    answers: { ...answers, without: leftOut, consent: { ...answers.consent, [consent.kind]: kind } },
  });
  const mixed = needed.length > 0 && extras.length > 0;
  const options: MenuOption[] = [];
  if (needed.length === 0) options.push({ label: 'Leave these out', action: answer('leave', without) });
  else options.push({ label: answers.to === 'on' ? 'Do not turn on this bundle' : 'Do not turn off this bundle', action: { kind: 'close' } });
  if (mixed) options.push({ label: `Turn it on without: ${extras.map((item) => item.title).join(', ')}`, action: answer('allow', without) });
  options.push({ label: answers.to === 'on' ? 'Turn them on too' : 'Turn them off too', action: answer('allow', answers.without) });
  const lines = (items: PlanConsent['items']): string[] => items.map((item) => `${item.title}: ${item.text}`);
  return openMenu(state, {
    title: `${label} in ${title}?`,
    text: mixed ? ['The bundle needs:', ...lines(needed), 'It also works without:', ...lines(extras)] : lines(consent.items),
    options,
  });
}

/** Space on a bundle: takes back its own waiting changes, asks what to do when it is on, or prepares turning it on. */
function bundleSpace(state: ScreenState, id: string): ScreenState {
  const board = boardOf(state);
  const bundle = board.bundles.get(id);
  const view = board.views.get(id);
  if (bundle === undefined || view === undefined) return say(state, 'This bundle is not in the catalog.');
  if (waitingOf(state, id) !== undefined) {
    // A change that took the place of a change made by hand gives that change back.
    const pending = new Map<string, PendingChange>();
    for (const [key, change] of state.pending) {
      if (change.bundle !== id) pending.set(key, change);
      else if (change.replaced !== undefined) pending.set(key, change.replaced);
    }
    const plans = new Map(state.plans);
    plans.delete(id);
    return say({ ...state, pending, plans }, `Took back the changes of ${bundle.title}. Changes made by hand stay.`);
  }
  if (view.state === 'hand') return openBundleDetails(state, id);
  if (view.state === 'on' || view.state === 'setup') {
    // The words follow the files: a bundle whose files do not hold it on is on only through the changes that wait for the save.
    const saved = savedViewOf(state, id);
    if (saved === undefined || (saved.state !== 'on' && saved.state !== 'setup')) {
      // Turning the bundle off takes the core, parts and add-ons that the files hold on; with none of them, there is nothing to turn off.
      const members = [...bundle.core, ...bundle.choices.flatMap((choice) => choice.of), ...bundle.addons];
      const partsOn = members.some((item) => featureById(state.model, item.feature)?.state === 'on');
      return openMenu(state, {
        title: bundle.title,
        text: ['Its state comes from changes that wait for a save; s saves them. Each one can be undone on its own row.'],
        options: [
          ...(partsOn ? [{ label: 'Turn the bundle off', action: { kind: 'flow' as const, bundle: id, answers: freshAnswers('off') } }] : []),
          { label: 'Leave it as it is', action: { kind: 'close' } },
        ],
      });
    }
    return openMenu(state, {
      title: bundle.title,
      text: [saved.state === 'on' ? 'This bundle is on.' : 'This bundle is on, but something it needs is not set up yet.'],
      options: [
        { label: 'Turn on the rest', action: { kind: 'flow', bundle: id, answers: freshAnswers('on') } },
        { label: 'Turn the bundle off', action: { kind: 'flow', bundle: id, answers: freshAnswers('off') } },
        { label: 'Leave it as it is', action: { kind: 'close' } },
      ],
    });
  }
  return flow(state, id, freshAnswers('on')).state;
}

/** The key of the row under the cursor of a bundle view, so the cursor can find the same row again. */
function rowKeyAt(rows: ReturnType<typeof bundleRowsOf>, cursor: number): string | undefined {
  const row = rows[selectableAt(rows, cursor, isSelectableBundle)];
  return row === undefined ? undefined : rowKey(row);
}

/**
 * After a change in a bundle view: every `more` of the bundle opens, so a route that waits or is taken back keeps its row, and the
 * cursor goes back to the row it was on. A change moves the rows, not the cursor's place among them.
 */
function settleBundle(state: ScreenState, id: string, key: string | undefined): ScreenState {
  const bundle = state.catalog.bundles.find((candidate) => candidate.id === id);
  if (bundle === undefined || key === undefined) return state;
  const { view } = state;
  if (view.name !== 'bundle' || view.id !== id) return keepRow(state, id, key);
  const expanded = [...new Set([...view.expanded, ...limitedKeysOf(bundle)])];
  return landOn({ ...state, view: { ...view, expanded } }, id, key);
}

/** The cursor of the bundle view on the row with this key; a question over the bundle view keeps the key for its answer. */
function landOn(state: ScreenState, id: string, key: string): ScreenState {
  const { view } = state;
  if (view.name !== 'bundle' || view.id !== id) return keepRow(state, id, key);
  return { ...state, view: { ...view, cursor: cursorOnRow(bundleRowsOf(state, id, view.expanded), key, view.cursor) } };
}

/** The question that is open over the bundle view keeps the row, so that its answer puts the cursor back on it. */
function keepRow(state: ScreenState, id: string, key: string): ScreenState {
  const last = state.back.at(-1);
  if (last?.name !== 'bundle' || last.id !== id) return state;
  return { ...state, back: [...state.back.slice(0, -1), { ...last, at: key }] };
}

/** The answer to a question over a bundle view: a change that it made moves the rows, so the cursor goes back to its row. */
function resumed(step: Step, from: ScreenState): Step {
  const { view } = from;
  if (view.name !== 'bundle' || view.at === undefined || step.state.pending === from.pending) return step;
  return { ...step, state: landOn(step.state, view.id, view.at) };
}

/** Space on a member inside a bundle: the same switch as on the feature list, with one more rule for a route of `one`. */
function memberSpace(state: ScreenState, view: Extract<View, { name: 'bundle' }>, control: Control): ScreenState {
  const { catalog } = state;
  const bundle = catalog.bundles.find((candidate) => candidate.id === view.id);
  const choice = bundle?.choices.find((candidate) => candidate.pick === 'one' && candidate.of.some((member) => member.feature === control.feature.id));
  const turningOn = (state.pending.get(control.key)?.to ?? control.view.state) !== 'on';
  if (choice !== undefined && turningOn) {
    // A rival counts as on when it is on after the save.
    const rival = choice.of
      .filter((member) => member.feature !== control.feature.id)
      .map((member) => featureById(state.model, member.feature))
      .find((other) => other !== undefined && stateAfterSave(state.pending, `feature:${other.id}`, other) === 'on');
    if (rival !== undefined) {
      const holder = rival.held === undefined ? '' : ` ${rival.held}`;
      return say(state, `Turn off ${rival.title} first; only one of these can be on.${holder}`);
    }
  }
  // A switch changed by hand inside the bundle is not the bundle's change: it stays by hand, and `a` leaves it alone.
  const next = toggle(state, control);
  if (next.message !== undefined) return next;
  // The model before the waiting changes: conflictsAfter takes the change itself as the turn-on.
  // Only a pair that names this switch is its warning; a pair that waits from earlier is shown where it was made.
  const warning = conflictsAfter(next.model, catalog, pendingAsChanges(next)).find((pair) => pair.a === control.feature.id || pair.b === control.feature.id);
  return warning === undefined ? next : say(next, warning.text);
}

/** The waiting changes as the `Change` values that the plans and the conflict check read. */
export function pendingAsChanges(state: ScreenState): Change[] {
  return pendingChanges(state).map(toChange);
}

/** Pick: Space takes the route under the cursor (one route for `one`), Enter goes on with what is picked. */
function onPick(state: ScreenState, view: Extract<View, { name: 'pick' }>, input: string, event: InputEvent): Step {
  if (view.typing) {
    if (event.type === 'text') return { state: { ...state, view: { ...view, query: view.query + event.text, cursor: 0 } } };
    if (event.type === 'paste') return { state };
    if (input === 'interrupt') return leave({ ...state, view: { ...view, typing: false } });
    if (input === 'backspace') return { state: { ...state, view: { ...view, query: Array.from(view.query).slice(0, -1).join(''), cursor: 0 } } };
    if (input === 'enter' || input === 'tab' || input === 'escape') return { state: { ...state, view: { ...view, typing: false } } };
    return { state };
  }
  if (input === '/') return { state: { ...state, view: { ...view, typing: true } } };
  const rows = pickRows(state);
  const cursor = movedRow(input, view.cursor, rows.length, state.layout.page);
  if (cursor !== undefined) return { state: { ...state, view: { ...view, cursor } } };
  if (input === ' ') {
    const row = rows[view.cursor];
    if (row === undefined) return { state };
    const picked = view.picked.includes(row.feature);
    const next = view.question.pick === 'one' ? (picked ? [] : [row.feature]) : picked ? view.picked.filter((id) => id !== row.feature) : [...view.picked, row.feature];
    return { state: { ...state, view: { ...view, picked: next } } };
  }
  if (input === 'enter') {
    if (view.picked.length === 0) {
      return { state: say(state, view.question.pick === 'one' ? 'Pick one first.' : 'Pick at least one first.') };
    }
    const back = goBack(state);
    return resumed(flow(back, view.bundle, { ...view.answers, picks: [...view.answers.picks, ...view.picked] }), back);
  }
  return { state };
}

/** Bundle view: Space changes a member or opens a `more`, Enter opens the description of the row. */
function onBundle(state: ScreenState, view: Extract<View, { name: 'bundle' }>, input: string): Step {
  const rows = bundleRowsOf(state, view.id, view.expanded);
  const cursor = movedRow(input, view.cursor, rowCount(state), state.layout.page);
  if (cursor !== undefined) return { state: { ...state, view: { ...view, cursor } } };
  if (input === 'a') return { state: settleBundle(bundleSpace(state, view.id), view.id, rowKeyAt(rows, view.cursor)) };
  const row = rows[selectableAt(rows, view.cursor, isSelectableBundle)];
  if (row === undefined) return { state };
  if (row.kind === 'more') {
    return input === ' ' || input === 'enter' || input === 'right'
      ? { state: { ...state, view: { ...view, expanded: [...view.expanded, row.choice] } } }
      : { state };
  }
  if (row.kind === 'about') {
    return input === 'enter' || input === 'right'
      ? { state: openBundleDetails(state, view.id) }
      : { state: input === ' ' ? say(state, 'This row has no switch. a changes the whole bundle.') : state };
  }
  if (row.kind !== 'member') return { state };
  const { feature } = row.control;
  if (input === 'd') return diagnose(state, feature.id);
  if (input === ' ') return { state: settleBundle(memberSpace(state, view, row.control), view.id, rowKey(row)) };
  if (input === 'enter' || input === 'right') {
    const cursorOf = Math.max(0, controlsOf(feature).findIndex((control) => control.key === row.control.key));
    return { state: open(state, { name: 'details', id: feature.id, scroll: 0, cursor: cursorOf }) };
  }
  return { state };
}

// ---- keys

function act(state: ScreenState, action: MenuAction): Step {
  const closed = goBack(state);
  return resumed(answer(closed, action), closed);
}

/** What a menu option does, on the state that its menu has closed. */
function answer(closed: ScreenState, action: MenuAction): Step {
  switch (action.kind) {
    case 'close':
      return { state: closed };
    case 'choose':
      return { state: choose(closed, action.control, action.to, action.mode, action.force, action.queue, action.declined) };
    case 'forget':
      return { state: forget(closed, action.control) };
    case 'also':
      return { state: also(closed, action.control, action.queue, action.declined) };
    case 'keep':
      return { state: keep(closed, action.control, action.queue, action.declined) };
    case 'flow':
      return flow(closed, action.bundle, action.answers);
    case 'review':
      return { state: review(closed) };
    case 'quit':
      return quit(closed);
  }
}

function onMenu(state: ScreenState, view: Extract<View, { name: 'menu' }>, input: string): Step {
  const moved = movedPage(input, view, state.layout);
  if (moved !== undefined) return { state: { ...state, view: moved } };
  if (input === 'escape' || input === 'left' || input === 'q') return { state: goBack(state) };
  const option = view.options[view.cursor];
  if ((input === 'enter' || input === ' ') && option !== undefined) return act(state, option.action);
  return { state };
}

function onTyping(state: ScreenState, view: Extract<View, { name: 'list' }>, query: string, event: InputEvent): Step {
  const search = (text: string): Step => ({ state: { ...state, view: { ...view, scope: { kind: 'search', query: text }, cursor: 0 } } });
  if (event.type === 'text') return search(query + event.text);
  if (event.type === 'paste') return search(query + event.text.replace(/\p{Cc}+/gu, ' ').slice(0, 80));
  switch (event.key) {
    case 'interrupt':
      return leave({ ...state, view: { ...view, typing: false } });
    case 'escape':
      return { state: goBack(state) };
    case 'backspace':
      return search(Array.from(query).slice(0, -1).join(''));
    case 'enter':
    case 'tab':
      return { state: query.trim() === '' ? goBack(state) : { ...state, view: { ...view, typing: false } } };
    default: {
      const cursor = movedRow(event.key, view.cursor, rowCount(state), state.layout.page);
      return { state: cursor === undefined ? state : { ...state, view: { ...view, cursor } } };
    }
  }
}

function startSearch(state: ScreenState): ScreenState {
  const { view } = state;
  const search: View = { name: 'list', scope: { kind: 'search', query: '' }, typing: true, cursor: 0 };
  // A search from the results of another one takes its place, so that Esc still goes back to where the first one started.
  return view.name === 'list' && view.scope.kind === 'search' ? { ...state, view: search } : open(state, search);
}

/** The home list: the two shortcuts, the starter section, then each area with its bundles. Enter opens a row; Tab moves between sections. */
function onHome(state: ScreenState, view: Extract<View, { name: 'groups' }>, input: string): Step {
  const rows = homeRows(state);
  const at = selectableAt(rows, view.cursor, isSelectableHome);
  const row = rows[at];
  if (input !== 'tab' && input !== 'back-tab' && row === undefined) return moveHome(state, view, input);
  if (input === 'tab' || input === 'back-tab') {
    const starts = sectionStarts(rows);
    if (starts.length === 0) return { state };
    const forward = input === 'tab';
    const target = forward
      ? (starts.find((start) => start > at) ?? starts[0])
      : ([...starts].reverse().find((start) => start < at) ?? starts.at(-1));
    if (target === undefined) return { state };
    let header = target;
    while (header > 0 && rows[header]?.kind !== 'starter' && rows[header]?.kind !== 'area') header -= 1;
    const cursor = rows.slice(0, target).filter(isSelectableHome).length;
    return { state: { ...state, view: { ...view, cursor, top: header } } };
  }
  if (row === undefined) return { state };
  switch (row.kind) {
    case 'scope':
      if (input === ' ') return { state: say(state, 'Enter opens this list.') };
      return input === 'enter' || input === 'right'
        ? { state: open(state, { name: 'list', scope: { kind: row.scope }, typing: false, cursor: 0 }) }
        : moveHome(state, view, input);
    case 'area':
      if (input === ' ') return { state: say(state, 'Enter opens this area with all its features.') };
      return input === 'enter' || input === 'right'
        ? { state: open(state, { name: 'list', scope: { kind: 'group', id: row.id }, typing: false, cursor: 0 }) }
        : moveHome(state, view, input);
    case 'bundle':
      if (input === ' ') return { state: bundleSpace(state, row.bundle.id) };
      if (input === 'enter' || input === 'right') return { state: open(state, { name: 'bundle', id: row.bundle.id, cursor: 0, top: 0, expanded: [] }) };
      return moveHome(state, view, input);
    default:
      return moveHome(state, view, input);
  }
}

function moveHome(state: ScreenState, view: Extract<View, { name: 'groups' }>, input: string): Step {
  const cursor = movedRow(input, view.cursor, rowCount(state), state.layout.page);
  return { state: cursor === undefined ? state : { ...state, view: { ...view, cursor } } };
}

function onList(state: ScreenState, view: Extract<View, { name: 'list' }>, input: string): Step {
  const items = listItems(state, view);
  const cursor = movedRow(input, view.cursor, items.length, state.layout.page);
  if (cursor !== undefined) return { state: { ...state, view: { ...view, cursor } } };
  if (input === 'tab' || input === 'back-tab') {
    const { scope } = view;
    const { groups } = state.model;
    const at = scope.kind === 'group' ? groups.findIndex((group) => group.id === scope.id) : -1;
    if (at < 0) return { state: say(state, 'Tab goes from group to group. Esc goes back to the groups.') };
    const group = groups[(at + (input === 'tab' ? 1 : groups.length - 1)) % groups.length];
    return { state: { ...state, view: { ...view, scope: { kind: 'group', id: group.id }, cursor: 0 } } };
  }
  const item = items[view.cursor];
  if (item === undefined) return { state };
  if (item.kind === 'bundle') {
    if (input === ' ') return { state: bundleSpace(state, item.id) };
    if (input === 'enter' || input === 'right') return { state: open(state, { name: 'bundle', id: item.id, cursor: 0, top: 0, expanded: [] }) };
    return { state };
  }
  const { feature } = item;
  switch (input) {
    case ' ':
      return { state: toggle(state, controlsOf(feature)[0]) };
    case 'enter':
    case 'right':
      return { state: open(state, { name: 'details', id: feature.id, scroll: 0, cursor: 0 }) };
    case 'd':
      return diagnose(state, feature.id);
    default:
      return { state };
  }
}

function onDetails(state: ScreenState, view: Extract<View, { name: 'details' }>, input: string): Step {
  const feature = featureById(state.model, view.id);
  if (feature === undefined) return { state };
  if (input === 'd') return diagnose(state, feature.id);
  if (input !== ' ' && input !== 'enter') return { state };
  const control = controlsOf(feature)[view.cursor];
  if (control === undefined) return { state: say(state, 'No switch here. Scroll to one first.') };
  return { state: input === ' ' ? toggle(state, control) : chooser(state, control) };
}

function onConfirm(state: ScreenState, view: Extract<View, { name: 'confirm' }>, input: string): Step {
  switch (input) {
    case 'y':
      if (view.read) return startSave(state);
      return { state: { ...say(state, 'Read to the end first; then y saves.'), view: scrolled(view, state.layout, view.scroll + state.layout.page - 1) } };
    case 'n':
      return { state: goBack(state) };
    case 'enter':
    case 's':
      return { state: say(state, view.read ? 'Press y to save.' : 'Read to the end first; then y saves.') };
    default:
      return { state };
  }
}

/** Too small to show anything: only leaving works, so that no key changes something unseen. */
function onSmall(state: ScreenState, event: InputEvent): Step {
  if (event.type === 'paste') return { state };
  const input = event.type === 'key' ? event.key : event.text;
  const asked = state.view.name === 'menu' && state.view.leaving;
  if (asked && (input === 'y' || input === 'interrupt')) return quit(state);
  if (asked && (input === 'n' || input === 'escape')) return { state: goBack(state) };
  return !asked && (input === 'q' || input === 'interrupt') ? leave(state) : { state };
}

function onInput(state: ScreenState, event: InputEvent): Step {
  const { view } = state;
  if (view.name === 'saving') return event.type === 'key' && event.key === 'interrupt' ? stopSave(state) : { state };
  if (!state.layout.fits) return onSmall(state, event);
  if (view.name === 'list' && view.typing && view.scope.kind === 'search') return onTyping(state, view, view.scope.query, event);
  if (view.name === 'pick' && view.typing) return onPick(state, view, event.type === 'key' ? event.key : '', event);
  // Pasted text is never read as keys.
  if (event.type === 'paste') return { state };

  // A typed character has one letter and a key name has more, so both fit in one switch.
  const input = event.type === 'key' ? event.key : event.text;
  if (input === 'interrupt') return view.name === 'menu' && view.leaving ? quit(state) : leave(state);
  if (view.name === 'menu') return onMenu(state, view, input);
  const reading =
    view.name === 'groups' || view.name === 'list' || view.name === 'bundle' || view.name === 'pick' ? undefined : movedPage(input, view, state.layout);
  if (reading !== undefined) return { state: { ...state, view: reading } };
  switch (input) {
    case 'q':
      return leave(state);
    case 'escape':
    case 'left':
      return { state: goBack(state) };
    case '?':
      return { state: view.name === 'help' ? goBack(state) : open(state, { name: 'help', scroll: 0, cursor: -1 }) };
  }
  if (view.name === 'confirm') return onConfirm(state, view, input);
  if (view.name === 'pick' && input === '/') return onPick(state, view, input, event);
  if (input === 's') return { state: review(state) };
  if (input === '/') return { state: startSearch(state) };
  switch (view.name) {
    case 'groups':
      return onHome(state, view, input);
    case 'list':
      return onList(state, view, input);
    case 'bundle':
      return onBundle(state, view, input);
    case 'pick':
      return onPick(state, view, input, event);
    case 'details':
      return onDetails(state, view, input);
    default:
      return { state: input === 'enter' ? goBack(state) : state };
  }
}

export function update(state: ScreenState, event: ScreenEvent): Step {
  switch (event.type) {
    case 'key':
    case 'text':
    case 'paste':
      return onInput({ ...state, message: undefined }, event);
    case 'measured':
      return { state: measured(state, event.layout) };
    case 'diagnosed':
      return { state: diagnosed(state, event.ticket, event.findings) };
    case 'result':
      if (state.view.name !== 'saving') return { state };
      return { state: { ...state, view: { ...state.view, results: [...state.view.results, event.result] } } };
    case 'saved':
      return saved(state, event.results, event.model);
    case 'stop':
      return stopSave(state);
  }
}
