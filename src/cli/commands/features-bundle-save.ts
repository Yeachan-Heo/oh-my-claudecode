/**
 * The save of a bundle plan: the result line of each change, the exit code of the save, the JSON of the plan with its results,
 * the undo commands, and the restart note. `features-bundle.ts` plans and prints; this file holds the helpers of the save.
 */

import type { BundlePlan, PlanRow } from '../../features/feature-panel/bundle-plan.js';
import { REGISTRY, variableOf } from '../../features/feature-panel/registry.js';
import type { ChangeResult, FeatureView, PanelModel } from '../../features/feature-panel/types.js';
import { readUserSettingsEnv } from '../../features/whats-new/index.js';

/** The sentence that `omc features` prints for a change that applies in the next Claude Code session. */
export const RESTART_NOTE = 'A change applies to the next Claude Code session.';

/** The variable that a row's switch reads from settings.json, or undefined when it names none (a config key, a command). */
function variableOfRow(row: PlanRow): string | undefined {
  if (row.id.startsWith('option:')) return row.id.slice('option:'.length);
  const sw = REGISTRY.features.find((feature) => feature.id === row.id)?.switch;
  return sw === undefined || sw.kind === 'config' ? undefined : variableOf(sw);
}

/** The variables of the plan that settings.json holds. Read before a save, so the undo knows what the save added. */
export function settingsHadOf(plan: BundlePlan): Set<string> {
  const names = plan.rows.flatMap((row) => {
    const name = variableOfRow(row);
    return name === undefined ? [] : [name];
  });
  try {
    return new Set(names.filter((name) => readUserSettingsEnv(name) !== undefined));
  } catch {
    // An unreadable settings.json refuses the save; treating every variable as present keeps the undo the view gives.
    return new Set(names);
  }
}

/**
 * The command that puts a switch back as the row found it: the state in `from`, with its mode. A variable that settings.json did not
 * hold before the save (`settingsHad`) goes back to unset: `reset` or `unset` removes it, where `disable` would write 0. Without that
 * the code default goes back the same way. Other variables go back to their state.
 */
export function undoOf(model: PanelModel, row: PlanRow, settingsHad: ReadonlySet<string>): string {
  const state = row.from.split(',')[0] ?? '';
  const modeIndex = row.from.indexOf(', ');
  const mode = modeIndex === -1 ? undefined : row.from.slice(modeIndex + 2);
  const variable = variableOfRow(row);
  const absentBefore = variable !== undefined && !settingsHad.has(variable);
  if (row.id.startsWith('option:')) {
    const name = row.id.slice('option:'.length);
    const owner = model.features.find((feature) => feature.settings.some((setting) => setting.name === name));
    const control = owner?.settings.find((setting) => setting.name === name)?.control;
    const ownerId = owner?.id ?? '<feature>';
    if (control?.canReset && (control.source === 'default' || absentBefore)) return `omc features unset ${ownerId} ${name}`;
    if (state === 'on') return `omc features set ${ownerId} ${name} ${mode ?? 'on'}`;
    if (state === 'off') return `omc features set ${ownerId} ${name} off`;
    return `omc features unset ${ownerId} ${name}`;
  }
  const view = model.features.find((feature) => feature.id === row.id);
  if (view?.canReset && (view.source === 'default' || absentBefore)) return `omc features reset ${row.id}`;
  if (state === 'on') return `omc features enable ${row.id}${mode === undefined ? '' : ` --mode ${mode}`}`;
  if (state === 'off') return `omc features disable ${row.id}`;
  return `omc features reset ${row.id}`;
}

/** The `appliesAfter` of the feature that a plan row changes: the feature itself, or the feature that owns the setting. */
export function appliesAfterOfRow(model: PanelModel, row: PlanRow | undefined): FeatureView['appliesAfter'] | undefined {
  if (row === undefined) return undefined;
  if (!row.id.startsWith('option:')) return model.features.find((feature) => feature.id === row.id)?.appliesAfter;
  const name = row.id.slice('option:'.length);
  return model.features.find((feature) => feature.settings.some((setting) => setting.name === name))?.appliesAfter;
}

export function resultLine(row: PlanRow | undefined, result: ChangeResult): string {
  const title = row?.title ?? ('feature' in result.target ? result.target.feature : result.target.option);
  if (result.status === 'changed') return `${title}: saved`;
  if (result.status === 'unchanged') return `${title}: already as planned`;
  return `${title}: ${result.status}.${result.message === '' ? '' : ` ${result.message}`}`;
}

/**
 * The exit code of a save. 0: every change saved or was already in place. 2: every change was refused. 1: a change failed or was
 * skipped, or some were refused while others were not.
 */
export function resultExitCode(results: ChangeResult[]): number {
  if (results.every((result) => result.status === 'refused')) return 2;
  if (results.some((result) => result.status === 'refused' || result.status === 'failed' || result.status === 'skipped')) return 1;
  return 0;
}

export function planJson(plan: BundlePlan, results: ChangeResult[], undo: string[]): Record<string, unknown> {
  return {
    bundle: plan.bundle,
    to: plan.to,
    status: plan.status,
    ...(plan.problem === undefined ? {} : { problem: plan.problem }),
    saved: results.some((result) => result.status === 'changed'),
    code: plan.code,
    rows: plan.rows,
    left: plan.left,
    byHand: plan.byHand,
    questions: plan.questions,
    consent: plan.consent,
    warnings: plan.warnings,
    results,
    undo,
  };
}
