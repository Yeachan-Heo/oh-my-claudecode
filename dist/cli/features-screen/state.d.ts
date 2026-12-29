/**
 * The state of the `omc features` screen and how each event changes it. Everything here is pure: `update` takes a state and an
 * event and returns the next state, plus a command when the terminal has something to do (save, diagnose, quit).
 *
 * Changes only collect in `pending`. They leave the screen in one `save` command, and that command comes from one place: the
 * `y` key of the confirmation, once its last line has been on the screen.
 */
import type { Change, ChangeResult, Effect, EffectKind, FeatureView, Finding, GroupId, Mode, PanelModel, Source, SwitchView } from '../../features/feature-panel/types.js';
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
export type Scope = {
    kind: 'group';
    id: GroupId;
} | {
    kind: 'on';
} | {
    kind: 'check';
} | {
    kind: 'search';
    query: string;
};
type MenuAction = {
    kind: 'close';
} | {
    kind: 'choose';
    control: Control;
    to: Change['to'];
    mode?: string;
    force: boolean;
    queue?: Control[];
    declined?: string[];
} | {
    kind: 'forget';
    control: Control;
}
/** Turns on what another change needs, then looks for the next need of the features in `queue`. `declined` lists the switches the user kept. */
 | {
    kind: 'also';
    control: Control;
    queue: Control[];
    declined: string[];
}
/** Keeps a value the panel does not know: that switch stays as it is, and the other needs in `queue` go on. */
 | {
    kind: 'keep';
    control: Control;
    queue: Control[];
    declined: string[];
} | {
    kind: 'review';
} | {
    kind: 'quit';
};
export interface MenuOption {
    label: string;
    action: MenuAction;
}
/** A view that is read like a page. `cursor` is an index into `Layout.anchors`; -1 when no switch is on the visible part. */
interface Reading {
    scroll: number;
    cursor: number;
}
export type View = {
    name: 'groups';
    cursor: number;
} | {
    name: 'list';
    scope: Scope;
    typing: boolean;
    cursor: number;
} | ({
    name: 'details';
    id: string;
} & Reading) | ({
    name: 'menu';
    title: string;
    text: string[];
    options: MenuOption[];
    leaving: boolean;
} & Reading) | ({
    name: 'confirm';
    read: boolean;
} & Reading) | ({
    name: 'saving';
    changes: PendingChange[];
    results: ChangeResult[];
    stopping: boolean;
} & Reading) | ({
    name: 'results';
    entries: LogEntry[];
} & Reading) | ({
    name: 'diagnosis';
    id: string;
    ticket: number;
    findings?: Finding[];
    failed: boolean;
} & Reading) | ({
    name: 'help';
} & Reading);
export type ReadingView = Exclude<View, {
    name: 'groups';
} | {
    name: 'list';
}>;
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
export type KeyName = 'up' | 'down' | 'left' | 'right' | 'page-up' | 'page-down' | 'home' | 'end' | 'tab' | 'back-tab' | 'enter' | 'escape' | 'backspace' | 'interrupt';
type InputEvent = {
    type: 'key';
    key: KeyName;
}
/** One typed character. */
 | {
    type: 'text';
    text: string;
} | {
    type: 'paste';
    text: string;
};
export type ScreenEvent = InputEvent | {
    type: 'measured';
    layout: Layout;
}
/** `findings` is undefined when the diagnosis itself failed. */
 | {
    type: 'diagnosed';
    ticket: number;
    findings: Finding[] | undefined;
} | {
    type: 'result';
    result: ChangeResult;
}
/** The save is over. A change without a result was not finished. `model` is undefined when it could not be read again. */
 | {
    type: 'saved';
    results: ChangeResult[];
    model: PanelModel | undefined;
}
/** A signal asks a running save to stop after the current step. */
 | {
    type: 'stop';
};
export type Command = {
    kind: 'save';
    changes: Change[];
} | {
    kind: 'stop-save';
} | {
    kind: 'diagnose';
    id: string;
    ticket: number;
} | {
    kind: 'quit';
};
export interface Step {
    state: ScreenState;
    command?: Command;
}
export declare function initialState(model: PanelModel): ScreenState;
export declare const SOURCE_TEXT: Record<Source, string>;
export declare function plural(count: number, noun: string): string;
/** True for a feature that is on while something it needs is missing or could not be checked. */
export declare function needsCheck(feature: FeatureView): boolean;
export declare function stateWord(view: SwitchView): string;
/** The mode as the registry names it. The value comes first, unless the label already starts with it. */
export declare function modeText(mode: Mode): string;
export declare function changeText(change: Pick<PendingChange, 'control' | 'to' | 'mode'>): string;
export declare function featureById(model: PanelModel, id: string): FeatureView | undefined;
/** The switches of a feature: its own first, then its options. A value the user types has no switch. */
export declare function controlsOf(feature: FeatureView): Control[];
/** Features that match every word of the query, the best match first: the title, then the names, then the summary. */
export declare function searchFeatures(features: readonly FeatureView[], query: string): FeatureView[];
export declare function featuresIn(model: PanelModel, scope: Scope): FeatureView[];
/** The rows of the first view: two shortcuts, then the groups. */
export declare function overviewScopes(model: PanelModel): Scope[];
/** The most serious kinds first: this is the order in which effects are listed. */
export declare const EFFECT_ORDER: readonly EffectKind[];
export declare function effectsWhen(view: SwitchView, when: 'on' | 'off'): Effect[];
/**
 * The effects of a change. An effect of one mode is left out only when the change names another mode: a plain `on` does not say
 * which mode it gives, so it keeps them all.
 */
export declare function effectsOf(change: PendingChange): Effect[];
export interface OpenCondition {
    text: string;
    /** The title of the feature in the same save that meets the condition. */
    metBy?: string;
    /** A warning: the change breaks something, or another source decides. It is not a condition that is still missing. */
    warning?: true;
}
/** Everything that still stands between a change and a working feature. */
export declare function openConditions(state: ScreenState, change: PendingChange): OpenCondition[];
/** The waiting changes in the order they are saved: a feature comes after the ones it needs. */
export declare function pendingChanges(state: ScreenState): PendingChange[];
/** 1 when the last try of any change did not go through, else 0. */
export declare function exitCodeOf(state: ScreenState): number;
export declare function update(state: ScreenState, event: ScreenEvent): Step;
export {};
