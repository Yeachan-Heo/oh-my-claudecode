/**
 * Turning a bundle on and off: the unit rules, draft sorting and the on and off plans.
 * Everything here is a pure function of the panel model and the catalog: nothing is written.
 */
import type { BundlePlan, PlanOptions } from './bundle-plan.js';
import type { BundleEntry, Catalog, PanelModel } from './types.js';
export declare function planOn(model: PanelModel, catalog: Catalog, b: BundleEntry, options: PlanOptions): BundlePlan;
export declare function planOff(model: PanelModel, catalog: Catalog, b: BundleEntry, options: PlanOptions): BundlePlan;
