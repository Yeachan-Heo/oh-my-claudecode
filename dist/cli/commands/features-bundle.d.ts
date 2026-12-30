/**
 * `omc features bundle`: the bundles of the catalog with their state, and the plan of turning one on or off. The plan is printed
 * first; `--yes` saves it through `applyChangesWith`, the one write path. The catalog is loaded with `await import` only in the list,
 * show, enable and disable actions here and in `omc features show`, which reads the guides; the other commands never load it.
 */
import { Command } from 'commander';
import { type PanelDeps } from '../../features/feature-panel/panel.js';
import type { Catalog, FeatureView, PanelModel } from '../../features/feature-panel/types.js';
import type { Effect, FeatureGuide, Mode, SettingView, Source, SwitchView, WhenUnset } from '../../features/feature-panel/types.js';
/** What the bundle commands take from `features.ts`: the same deps and the same printing as the single-feature commands. */
export interface BundleHost {
    commandDeps(): PanelDeps;
    say(text?: string): void;
    warn(text: string): void;
    fail(text: string, exitCode: number): void;
    exit(code: number): void;
    run(action: () => Promise<void> | void): Promise<void>;
}
/** A place of a feature in a bundle: its core, a route or a part of a choice, an add-on, or a `uses` list of the bundle. */
export interface FeaturePlace {
    id: string;
    title: string;
    role: 'core' | 'route' | 'part' | 'addon' | 'uses';
    /** The title of the choice, for a route or a part. */
    choice?: string;
}
/** The places of a feature in the bundles of the catalog. An empty list means the feature is in no bundle. */
export declare function placesOfFeature(catalog: Catalog, feature: string): FeaturePlace[];
/** The pairs of the catalog that name a feature, each with the other feature of the pair. */
export declare function conflictsOfFeature(catalog: Catalog, feature: string): Array<{
    other: string;
    text: string;
}>;
/** `on` and `off` are the state; `not set` leaves the code default; `other` is a value the registry does not know. */
export type StateWord = 'on' | 'off' | 'not set' | 'other';
/** `not set` means the code default decides, whatever the default is. */
export declare function stateWord(view: SwitchView): StateWord;
/** One switch as the command shows it. The revision is left out: it only guards a change. */
export interface Control {
    state: StateWord;
    source: Source;
    note?: string;
    mode?: string;
    modes?: Mode[];
    whenUnset: WhenUnset;
    canToggle: boolean;
    howTo?: string;
    effects: Effect[];
}
export interface SettingDetails {
    name: string;
    kind: 'option' | 'value';
    /** For a value: whether the user has set it. The value itself is never shown. */
    isSet: boolean;
    title?: string;
    summary?: string;
    /** The description of the setting in the guides. */
    description?: string;
    control?: Control;
}
export interface FeatureDetails extends Control {
    id: string;
    title: string;
    summary: string;
    group: string;
    docs: string;
    appliesAfter: FeatureView['appliesAfter'];
    missing: string[];
    searchNames: string[];
    settings: SettingDetails[];
    /** The guide of the feature; null when it has none. */
    guide: FeatureGuide | null;
    /** The places of the feature in the bundles; empty when it is in no bundle. */
    bundle: FeaturePlace[];
    conflicts: Array<{
        feature: string;
        other: string;
        text: string;
    }>;
}
export declare function controlOf(view: SwitchView): Control;
export declare function settingDetails(setting: SettingView, description: string | undefined): SettingDetails;
/** The title of a feature, or its id when the model has no such feature. */
export declare function titleOf(model: PanelModel, id: string): string;
export declare function placeText(place: FeaturePlace): string;
/** The `bundle` command with its four actions. `host` gives the same deps and printing as the other `omc features` commands. */
export declare function bundleCommand(host: BundleHost): Command;
