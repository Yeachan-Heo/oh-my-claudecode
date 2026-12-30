/**
 * `omc features bundle`: the bundles of the catalog with their state, and the plan of turning one on or off. The plan is printed
 * first; `--yes` saves it through `applyChangesWith`, the one write path. The catalog is loaded with `await import` only in the list,
 * show, enable and disable actions here and in `omc features show`, which reads the guides; the other commands never load it.
 */
import { Command } from 'commander';
import { type PanelDeps } from '../../features/feature-panel/panel.js';
import type { Catalog } from '../../features/feature-panel/types.js';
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
/** The `bundle` command with its four actions. `host` gives the same deps and printing as the other `omc features` commands. */
export declare function bundleCommand(host: BundleHost): Command;
