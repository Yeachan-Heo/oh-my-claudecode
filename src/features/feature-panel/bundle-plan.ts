/**
 * The state of a bundle and the enable and disable plans. Everything here is a pure function of the panel model and the catalog:
 * nothing is written. The screen and the `bundle` commands show the plan; the changes go to `applyChangesWith`, the one write path.
 */

import { invalidPlan } from './bundle-plan-assembly.js';
import { planOff, planOn, retiredBundleProblem } from './bundle-plan-planning.js';
import type { BundleEntry, Catalog, Change, Effect, PanelModel, SwitchId } from './types.js';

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
  options: { feature: string; title: string; ready: boolean; missing: string[]; startsOff?: string }[];
}

export type ConsentKind = 'costs-money' | 'removes-protection';

export interface PlanConsent {
  kind: ConsentKind;
  items: { id: SwitchId; title: string; role: PlanRole; text: string }[];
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
  byHand: { id: SwitchId; title: string; howTo: string }[];
  questions: PlanQuestion[];
  consent: PlanConsent[];
  warnings: PlanWarning[];
  /** The first 12 hex characters of a SHA-256 of the plan without texts and revisions. */
  code: string;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Validation

function problemOf(b: BundleEntry, to: 'on' | 'off', options: PlanOptions): string | undefined {
  const routeIds = new Set(b.choices.filter((choice) => choice.pick !== 'all').flatMap((choice) => choice.of.map((item) => item.feature)));
  const usesIds = new Set(b.uses.flatMap((use) => use.anyOf));
  const partIds = new Set(b.choices.filter((choice) => choice.pick === 'all').flatMap((choice) => choice.of.map((item) => item.feature)));
  const addonIds = new Set(b.addons.map((item) => item.feature));
  const coreIds = new Set(b.core.map((item) => item.feature));
  for (const id of options.also ?? []) {
    if (!routeIds.has(id) && !partIds.has(id) && !addonIds.has(id) && !coreIds.has(id)) return `${id} is not a feature of this bundle.`;
  }
  // Only `also` is read when turning off: the other options describe what gets on.
  if (to === 'off') return undefined;
  for (const id of options.picks ?? []) {
    if (routeIds.has(id) || usesIds.has(id)) continue;
    if (routeIds.size + usesIds.size === 0) return 'Use --with or --without; this bundle has no routes.';
    if (partIds.has(id) || addonIds.has(id)) return `${id} is a part or add-on, not a route: use --with or --without.`;
    return `${id} is not a route of this bundle.`;
  }
  for (const id of [...(options.with ?? []), ...(options.without ?? [])]) {
    if (!partIds.has(id) && !addonIds.has(id)) return `${id} is not a part or add-on of this bundle.`;
  }
  return undefined;
}

/**
 * The plan of turning a bundle on or off. Nothing is written: `changes` go to `applyChangesWith` as one batch, so each one compares
 * with the same starting value. `needs-pick` means a route must be chosen first; `invalid` names the problem in `problem`.
 */
export function planBundle(model: PanelModel, catalog: Catalog, id: string, to: 'on' | 'off', options: PlanOptions = {}): BundlePlan {
  const b = catalog.bundles.find((candidate) => candidate.id === id);
  if (b === undefined) return invalidPlan(id, to, retiredBundleProblem(id) ?? `unknown bundle: ${id}; list them with: omc features bundle list`);
  const problem = problemOf(b, to, options);
  if (problem !== undefined) return invalidPlan(id, to, problem);
  return to === 'on' ? planOn(model, catalog, b, options) : planOff(model, catalog, b, options);
}
