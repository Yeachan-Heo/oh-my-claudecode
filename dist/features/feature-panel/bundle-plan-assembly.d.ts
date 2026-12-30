/**
 * Change assembly for the bundle plans: rows, effects, consent, the plan code and the warnings.
 * Everything here is a pure function of the panel model and the catalog: nothing is written.
 */
import type { BundlePlan, ConsentKind, PlanLeft, PlanQuestion, PlanRole, PlanRow, PlanWarning } from './bundle-plan.js';
import { type Member } from './bundle-plan-state.js';
import type { Catalog, Change, Gap, PanelModel, SwitchId, SwitchView } from './types.js';
export interface Draft {
    id: SwitchId;
    title: string;
    role: PlanRole;
    category: number;
    order: number;
    change: Change;
    row: PlanRow;
    /** The gaps of the feature before the change; `assemble` keeps the ones that remain after the changes. */
    gaps: Gap[];
    consent: Array<{
        kind: ConsentKind;
        text: string;
    }>;
}
export declare function draftOf(input: {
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
}): Draft;
export declare const CATEGORY: {
    readonly uses: 1;
    readonly core: 2;
    readonly route: 3;
    readonly part: 4;
    readonly addon: 5;
};
/** The draft of a member: a change of its feature. */
export declare function memberDraft(model: PanelModel, m: Member, to: 'on' | 'off' | 'reset', order: number, note?: string): Draft;
export interface PlanByHand {
    id: SwitchId;
    title: string;
    howTo: string;
}
/** The pairs of the catalog that would both be on after the changes, when one of them is turned on by a change. */
export declare function conflictsAfter(model: PanelModel, catalog: Catalog, changes: readonly Change[]): PlanWarning[];
export declare function assemble(input: {
    model: PanelModel;
    catalog: Catalog;
    bundle: string;
    to: 'on' | 'off';
    status: BundlePlan['status'];
    drafts: Draft[];
    left: PlanLeft[];
    byHand: PlanByHand[];
    questions: PlanQuestion[];
}): BundlePlan;
export declare function invalidPlan(bundle: string, to: 'on' | 'off', problem: string): BundlePlan;
