/**
 * The state of a bundle and the enable and disable plans. Everything here is a pure function of the panel model and the catalog:
 * nothing is written. The screen and the `bundle` commands show the plan; the changes go to `applyChangesWith`, the one write path.
 */
import type { BundleView, Catalog, Change, Effect, PanelModel, SwitchId } from './types.js';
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
    options: {
        feature: string;
        title: string;
        ready: boolean;
        missing: string[];
        startsOff?: string;
    }[];
}
export type ConsentKind = 'costs-money' | 'removes-protection';
export interface PlanConsent {
    kind: ConsentKind;
    items: {
        id: SwitchId;
        title: string;
        role: PlanRole;
        text: string;
    }[];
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
    byHand: {
        id: SwitchId;
        title: string;
        howTo: string;
    }[];
    questions: PlanQuestion[];
    consent: PlanConsent[];
    warnings: PlanWarning[];
    /** The first 12 hex characters of a SHA-256 of the plan without texts and revisions. */
    code: string;
}
/** The bundle as the list, the screen and the JSON show it. */
export declare function bundleView(model: PanelModel, catalog: Catalog, id: string): BundleView;
/** The pairs of the catalog that would both be on after the changes, when one of them is turned on by a change. */
export declare function conflictsAfter(model: PanelModel, catalog: Catalog, changes: readonly Change[]): PlanWarning[];
/**
 * The plan of turning a bundle on or off. Nothing is written: `changes` go to `applyChangesWith` as one batch, so each one compares
 * with the same starting value. `needs-pick` means a route must be chosen first; `invalid` names the problem in `problem`.
 */
export declare function planBundle(model: PanelModel, catalog: Catalog, id: string, to: 'on' | 'off', options?: PlanOptions): BundlePlan;
