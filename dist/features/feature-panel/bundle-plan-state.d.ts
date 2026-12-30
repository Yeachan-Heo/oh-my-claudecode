/**
 * The saved state of a bundle: its places, values and notes, and the view that the list, the screen and the JSON show.
 * Everything here is a pure function of the panel model and the catalog: nothing is written.
 */
import type { BundleEntry, BundleMember, BundleView, Catalog, FeatureEntry, FeatureView, OptionalTexts, PanelModel, SwitchId, SwitchView } from './types.js';
export declare const SESSION_OLD_NOTE = "This session still holds an earlier value; start a new session. If your shell sets it, change it there.";
export declare function viewOf(model: PanelModel, id: string): FeatureView;
export interface OptionLookup {
    id: SwitchId;
    title: string;
    owner: string;
    view: SwitchView;
}
export declare function optionOf(model: PanelModel, name: string): OptionLookup;
export declare function entryOf(id: string): FeatureEntry | undefined;
/** The title of a switch id: a feature's title, or an option's title. */
export declare function titleOfId(model: PanelModel, id: SwitchId): string;
/** `A, B or C`, or the first three and `and N more`. */
export declare function listTitles(titles: string[]): string;
/** One feature of a bundle, with the place it sits in. `mode` is the mode the bundle turns on: its own, or for `uses` its home's. */
export interface Member {
    role: 'core' | 'route' | 'part' | 'addon' | 'uses';
    feature: string;
    spec?: BundleMember & OptionalTexts;
    mode?: string;
}
export declare function optionsOf(m: Member): NonNullable<BundleMember['options']>;
/** A manual feature with options: its state is the state of its options, and the panel cannot switch it. */
export declare function manualWithOptions(m: Member): boolean;
/**
 * The NOTIFY reader never answers: with the variable unset, the config file may still send. So a notify that is on or depends is written
 * off; a reset would leave it sending.
 */
export declare function readerCannotTell(model: PanelModel, m: Member): boolean;
/** A manual feature with options is never `hand` by its own switch: its options are the switches. */
export declare function offeredByHandOf(model: PanelModel, m: Member): boolean;
/** `on`, `off` or `custom` of a member. `depends` counts as off. A manual feature with options is on when all of them are. */
export declare function memberState(model: PanelModel, m: Member): 'on' | 'off' | 'custom';
/** The mode a `uses` feature gets: the mode of its place in the bundle that owns it. */
export declare function homeModeOf(catalog: Catalog, feature: string): string | undefined;
export declare function allMembersOf(b: BundleEntry): Member[];
/** The bundle as the list, the screen and the JSON show it. */
export declare function bundleView(model: PanelModel, catalog: Catalog, id: string): BundleView;
export declare function viewOfBundle(model: PanelModel, catalog: Catalog, b: BundleEntry): BundleView;
export declare function isOnNow(model: PanelModel, id: SwitchId): boolean;
