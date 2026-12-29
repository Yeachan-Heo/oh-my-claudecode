/**
 * The state of the `omc features` screen and how each event changes it. Everything here is pure: `update` takes a state and an
 * event and returns the next state, plus a command when the terminal has something to do (save, diagnose, quit).
 *
 * Changes only collect in `pending`. They leave the screen in one `save` command, and that command comes from one place: the
 * `y` key of the confirmation, once its last line has been on the screen.
 */

import type {
  Change,
  ChangeResult,
  Effect,
  EffectKind,
  FeatureView,
  Finding,
  GroupId,
  Mode,
  PanelModel,
  Source,
  SwitchView,
} from '../../features/feature-panel/types.js';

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
  | { name: 'groups'; cursor: number }
  | { name: 'list'; scope: Scope; typing: boolean; cursor: number }
  | ({ name: 'details'; id: string } & Reading)
  | ({ name: 'menu'; title: string; text: string[]; options: MenuOption[]; leaving: boolean } & Reading)
  | ({ name: 'confirm'; read: boolean } & Reading)
  | ({ name: 'saving'; changes: PendingChange[]; results: ChangeResult[]; stopping: boolean } & Reading)
  | ({ name: 'results'; entries: LogEntry[] } & Reading)
  | ({ name: 'diagnosis'; id: string; ticket: number; findings?: Finding[]; failed: boolean } & Reading)
  | ({ name: 'help' } & Reading);

export type ReadingView = Exclude<View, { name: 'groups' } | { name: 'list' }>;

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
  view: View;
  /** The views that Esc goes back to, the nearest one last. */
  back: View[];
  pending: ReadonlyMap<string, PendingChange>;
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

export function initialState(model: PanelModel): ScreenState {
  return {
    model,
    view: { name: 'groups', cursor: 0 },
    back: [],
    pending: new Map(),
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

export function changeText(change: Pick<PendingChange, 'control' | 'to' | 'mode'>): string {
  if (change.to === 'reset') return `default (${change.control.view.whenUnset.state})`;
  return change.to === 'on' && change.mode !== undefined ? `on, ${change.mode}` : change.to;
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

/** Features that match every word of the query, the best match first: the title, then the names, then the summary. */
export function searchFeatures(features: readonly FeatureView[], query: string): FeatureView[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== '');
  if (words.length === 0) return [];
  const rank = (feature: FeatureView, word: string): number => {
    const title = feature.title.toLowerCase();
    if (title.startsWith(word)) return 0;
    if (title.includes(word)) return 1;
    if ([feature.id, ...feature.searchNames].some((name) => name.toLowerCase().includes(word))) return 2;
    return feature.summary.toLowerCase().includes(word) ? 3 : Number.POSITIVE_INFINITY;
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

/** The rows of the first view: two shortcuts, then the groups. */
export function overviewScopes(model: PanelModel): Scope[] {
  return [{ kind: 'on' }, { kind: 'check' }, ...model.groups.map((group): Scope => ({ kind: 'group', id: group.id }))];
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
  return endStates(change)
    .flatMap((when) => effectsWhen(change.control.view, when))
    .filter((effect) => effect.mode === undefined || change.mode === undefined || effect.mode === change.mode);
}

/** The state a feature has after the save, as far as the screen can tell. */
function stateAfterSave(state: ScreenState, feature: FeatureView): 'on' | 'off' | 'unknown' {
  const change = state.pending.get(`feature:${feature.id}`);
  if (change !== undefined) {
    const ends = endStates(change);
    return ends.length === 1 ? ends[0] : 'unknown';
  }
  return feature.state === 'on' || feature.state === 'off' ? feature.state : 'unknown';
}

/** The features that a sentence of `missing` asks for ("Turn on a or b first."). Empty for every other sentence. */
function namedFeatures(model: PanelModel, sentence: string): FeatureView[] {
  const names = /^Turn on (.+) first\.$/.exec(sentence)?.[1].split(' or ') ?? [];
  return names.flatMap((name) => featureById(model, name) ?? []);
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
    return other !== undefined && stateAfterSave(state, other) === 'on';
  };
  return state.model.features
    .filter((other) => other.id !== feature.id && stateAfterSave(state, other) === 'on')
    .filter((other) =>
      other.requires.some((alternatives) => alternatives.includes(feature.id) && !alternatives.some((id) => id !== feature.id && onAfterSave(id))),
    )
    .map((other) => other.title);
}

/** Everything that still stands between a change and a working feature. */
export function openConditions(state: ScreenState, change: PendingChange): OpenCondition[] {
  const { control } = change;
  const { feature, view } = control;
  const open: OpenCondition[] = [];
  if (view.source === 'shell') open.push({ text: 'The shell sets this too, and it wins over what is saved here.', warning: true });
  if (view.source === 'project') {
    open.push({ text: 'A project settings file sets this too, and it wins over what is saved here.', warning: true });
  }
  if (!control.isOption && endStates(change).includes('off')) {
    for (const title of stopsWorking(state, feature)) open.push({ text: `${title} stops working`, warning: true });
  }
  if (!endStates(change).includes('on')) return open;
  if (control.isOption && stateAfterSave(state, feature) === 'off') {
    open.push({ text: `${feature.title} is off, and this setting does nothing without it.`, warning: true });
  }
  for (const text of feature.missing) {
    const met = namedFeatures(state.model, text).find((other) => stateAfterSave(state, other) === 'on');
    open.push(met === undefined ? { text } : { text, metBy: met.title });
  }
  return open;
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
      : change.control.feature.missing.flatMap((text) => namedFeatures(state.model, text));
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
  return { ...state, view, back: [...state.back, state.view] };
}

function goBack(state: ScreenState): ScreenState {
  const previous = state.back.at(-1);
  if (previous === undefined) return say(state, 'This is the first view. q quits.');
  // A confirmation is read again from its first line: the changes it lists may have changed since it was left.
  const view = previous.name === 'confirm' ? { ...previous, read: false, scroll: 0 } : previous;
  return { ...state, view, back: state.back.slice(0, -1) };
}

function openMenu(
  state: ScreenState,
  menu: { title: string; text: string[]; options: MenuOption[]; cursor?: number; leaving?: boolean },
): ScreenState {
  const { title, text, options, cursor = 0, leaving = false } = menu;
  return open(state, { name: 'menu', title, text, options, leaving, scroll: 0, cursor });
}

function rowCount(state: ScreenState): number {
  const { view, model } = state;
  if (view.name === 'groups') return overviewScopes(model).length;
  return view.name === 'list' ? featuresIn(model, view.scope).length : 0;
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
  if (view.name === 'groups' || view.name === 'list') {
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
    ? stateAfterSave(state, feature) === 'off'
      ? [[feature]]
      : []
    : feature.missing
        .map((text) => namedFeatures(state.model, text))
        .filter((named) => named.every((other) => stateAfterSave(state, other) !== 'on'));
  const open = needs.map((named) =>
    named.filter(
      (other) =>
        other.canToggle &&
        other.state !== 'custom' &&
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
  const held = heldByHand(control.view);
  if (held !== undefined) return held;
  if (control.view.canToggle) return undefined;
  if (control.view.howTo === undefined) return control.view.note ?? 'This one cannot be switched from here.';
  return state.view.name === 'details' ? 'Set this one by hand; "By hand" says how.' : 'Set this one by hand; Enter shows how.';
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
  const choices: Array<{ label: string; to: Change['to']; mode?: string }> = [
    { label: modes.length > 0 ? 'On, standard mode' : 'On', to: 'on' },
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

/** Space: the other state, and back to no change. A switch that is neither on nor off goes on, off, no change. */
function toggle(state: ScreenState, control: Control): ScreenState {
  const blocked = blockedReason(state, control);
  if (blocked !== undefined) return say(state, blocked);
  const { state: now } = control.view;
  const waiting = state.pending.get(control.key);
  if (waiting !== undefined) {
    const offIsNext = waiting.to === 'on' && (now === 'depends' || now === 'custom');
    return offIsNext ? choose(state, control, 'off', undefined, false) : forget(state, control);
  }
  if (now === 'on') return choose(state, control, 'off', undefined, false);
  return (control.view.modes ?? []).length > 0 ? chooser(state, control) : choose(state, control, 'on', undefined, false);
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
  return view.state === 'on' ? feature.missing : [];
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
    log: [...state.log, ...entries],
    view: { name: 'results', entries, scroll: 0, cursor: -1 },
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

// ---- keys

function act(state: ScreenState, action: MenuAction): Step {
  const closed = goBack(state);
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

function onGroups(state: ScreenState, view: Extract<View, { name: 'groups' }>, input: string): Step {
  const scopes = overviewScopes(state.model);
  if (input === 'enter' || input === 'right' || input === ' ') {
    return { state: open(state, { name: 'list', scope: scopes[view.cursor], typing: false, cursor: 0 }) };
  }
  if (input === 'tab' || input === 'back-tab') {
    const cursor = (view.cursor + (input === 'tab' ? 1 : scopes.length - 1)) % scopes.length;
    return { state: { ...state, view: { ...view, cursor } } };
  }
  const cursor = movedRow(input, view.cursor, scopes.length, state.layout.page);
  return { state: cursor === undefined ? state : { ...state, view: { ...view, cursor } } };
}

function onList(state: ScreenState, view: Extract<View, { name: 'list' }>, input: string): Step {
  const features = featuresIn(state.model, view.scope);
  const cursor = movedRow(input, view.cursor, features.length, state.layout.page);
  if (cursor !== undefined) return { state: { ...state, view: { ...view, cursor } } };
  if (input === 'tab' || input === 'back-tab') {
    const { scope } = view;
    const { groups } = state.model;
    const at = scope.kind === 'group' ? groups.findIndex((group) => group.id === scope.id) : -1;
    if (at < 0) return { state: say(state, 'Tab goes from group to group. Esc goes back to the groups.') };
    const group = groups[(at + (input === 'tab' ? 1 : groups.length - 1)) % groups.length];
    return { state: { ...state, view: { ...view, scope: { kind: 'group', id: group.id }, cursor: 0 } } };
  }
  const feature = features[view.cursor];
  if (feature === undefined) return { state };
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
  // Pasted text is never read as keys.
  if (event.type === 'paste') return { state };

  // A typed character has one letter and a key name has more, so both fit in one switch.
  const input = event.type === 'key' ? event.key : event.text;
  if (input === 'interrupt') return view.name === 'menu' && view.leaving ? quit(state) : leave(state);
  if (view.name === 'menu') return onMenu(state, view, input);
  const reading = view.name === 'groups' || view.name === 'list' ? undefined : movedPage(input, view, state.layout);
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
  if (input === 's') return { state: review(state) };
  if (input === '/') return { state: startSearch(state) };
  switch (view.name) {
    case 'groups':
      return onGroups(state, view, input);
    case 'list':
      return onList(state, view, input);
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
