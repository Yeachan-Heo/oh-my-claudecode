/**
 * The lines of the screen's lists and which of them take the cursor. Every function is a pure function of the screen state: the
 * bundle numbers and states come from `bundleView`, the feature states from the model with the waiting changes applied. Nothing
 * here counts a state a second time, and nothing here changes the state.
 */
import { type PlanLeft, type PlanQuestion, type PlanRow } from '../../features/feature-panel/bundle-plan.js';
import type { BundleEntry, BundleMember, BundleView, Catalog, Effect, FeatureView, GroupId, OptionalTexts, PanelModel, StandaloneEntry } from '../../features/feature-panel/types.js';
import { type Control, type PendingChange, type ScreenState } from './state.js';
/** The bundle and feature numbers of one state, computed once per waiting-change set. */
export interface Board {
    now: PanelModel;
    catalog: Catalog;
    views: Map<string, BundleView>;
    /** The title of the first bundle that lists a switch as a member: the home of a feature in search. */
    homes: Map<string, string>;
    bundles: Map<string, BundleEntry>;
}
export declare function boardOf(state: ScreenState): Board;
/** A bundle as it stands in the files, without the waiting changes. */
export declare function savedViewOf(state: ScreenState, id: string): BundleView | undefined;
/** Every switch id that a bundle names: core, routes and parts, add-ons and the `uses` lists. */
export declare function membersOf(bundle: BundleEntry): string[];
/** The control of a switch id: a feature, or `option:<name>` for a setting. */
export declare function controlOfSwitch(model: PanelModel, id: string): Control | undefined;
export type MemberRole = 'core' | 'route' | 'part' | 'addon' | 'uses';
/** A feature in its bundle: the texts the bundle gives it and the part it plays there. */
export interface Placed {
    bundle: BundleEntry;
    role: Exclude<MemberRole, 'uses'>;
    member: BundleMember & OptionalTexts;
}
/** Where a feature has its home: every feature is listed by one bundle, or stands alone. */
export declare function placeOf(catalog: Catalog, id: string): Placed | undefined;
export declare function standaloneOf(catalog: Catalog, id: string): StandaloneEntry | undefined;
/** Opens the note of a feature that lacks something. */
export declare const LACKS = "Needs first: ";
/** Who turned a bundle's switches on or off while they wait: all on, all off, or both. */
export declare function waitingOf(state: ScreenState, id: string): 'on' | 'off' | 'edited' | undefined;
export type HomeRow = {
    kind: 'gap';
} | {
    kind: 'scope';
    scope: 'on' | 'check';
    title: string;
    count: number;
} | {
    kind: 'starter';
    title: string;
} | {
    kind: 'area';
    id: GroupId;
    title: string;
    on: number;
    total: number;
} | {
    kind: 'bundle';
    place: 'starter' | 'area';
    bundle: BundleView;
    waiting?: 'on' | 'off' | 'edited';
};
export declare function isSelectableHome(row: HomeRow): boolean;
export declare function homeRows(state: ScreenState): HomeRow[];
/** The row index of the nth row that takes the cursor, or -1. */
export declare function selectableAt<T extends {
    kind: string;
}>(rows: readonly T[], cursor: number, selectable: (row: T) => boolean): number;
export declare function selectableCount<T>(rows: readonly T[], selectable: (row: T) => boolean): number;
/** The first visible row of the home list after the cursor moved. `top` changes only when the cursor would leave the screen. */
export declare function homeTop(rows: readonly HomeRow[], cursor: number, top: number, height: number): number;
/** The row index where each section starts, for Tab: its first bundle, or its own row when the area has no bundles. */
export declare function sectionStarts(rows: readonly HomeRow[]): number[];
export type BundleRow = {
    kind: 'about';
    skills: string[];
} | {
    kind: 'heading';
    text: string;
} | {
    kind: 'member';
    control: Control;
    role: MemberRole;
    choice?: string;
    note?: string;
} | {
    kind: 'more';
    choice: string;
    hidden: number;
};
export declare function isSelectableBundle(row: BundleRow): boolean;
/** The rows of a bundle, in the order of the screen: about, core, choices, uses, add-ons. */
export declare function bundleRowsOf(state: ScreenState, id: string, expanded: readonly string[]): BundleRow[];
/** The rows of the bundle that the screen shows: `bundleRowsOf` for the bundle open in the state. */
export declare function bundleRows(state: ScreenState): BundleRow[];
/** The keys of the lists in a bundle that show `more`: a route list or a `uses` list, named the way `more` names them. */
export declare function limitedKeysOf(bundle: BundleEntry): string[];
/** A row's identity inside its bundle view: the same row keeps its key while the rows around it change. */
export declare function rowKey(row: BundleRow): string;
export declare function bundleTop(rows: readonly BundleRow[], cursor: number, top: number, height: number): number;
export interface PickRow {
    feature: string;
    title: string;
    ready: boolean;
    missing?: string;
    picked: boolean;
}
export declare function pickRows(state: ScreenState): PickRow[];
export declare function pickQuestion(state: ScreenState): PlanQuestion | undefined;
export type SearchRow = {
    kind: 'bundle';
    bundle: BundleView;
} | {
    kind: 'feature';
    feature: FeatureView;
    home: string;
};
export declare function searchRows(state: ScreenState): SearchRow[];
/** For example 'costs money · sends data', the most serious kinds first. */
export declare function kindsText(effects: ReadonlyArray<Pick<Effect, 'kind'>>): string;
/** The plan of turning a bundle on, read from the saved state. Routes are the user's choice, so they are told apart from the rest. */
export interface Outline {
    rows: PlanRow[];
    left: PlanLeft[];
    byHand: Array<{
        id: string;
        title: string;
        howTo: string;
    }>;
    questions: PlanQuestion[];
}
export declare function outlineOf(state: ScreenState, id: string): Outline;
/** Why a bundle does not work yet: first the required places where nothing is on, then what the switches that are on lack. */
export declare function lacksOf(state: ScreenState, id: string): string[];
/** The bundles that work now and stop when this change is saved. A bundle that is turned off as a whole is not one of them. */
export declare function bundlesStopped(state: ScreenState, change: PendingChange): string[];
/** The features that are on and get in the way of this one, each with the sentence that says how. */
export declare function conflictsOf(state: ScreenState, id: string): Array<{
    title: string;
    text: string;
}>;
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
/** What a bundle says about one of its members: what is lost without it, and why it comes on with the bundle or stays off. */
export declare function placeTexts({ role, member }: Placed): Pick<About, 'lead' | 'reason'>;
/** The description of a bundle: what it does, when it helps, what it needs, and what is still open. */
export declare function aboutOfBundle(state: ScreenState, id: string): About | undefined;
/** The text for the row under the cursor, or undefined for a row that has none. */
export declare function aboutOf(state: ScreenState): About | undefined;
