/**
 * One run of the tuners, started by `omc tune run` (manual) or by the scheduler (scheduled).
 */

import { resolveProjectMemoryRoot } from '../../hooks/project-memory/root.js';
import { tunePreferences } from './preferences.js';
import { tuneSkills } from './skills.js';
import { isTunerOn, readTunerState, writeTunerState } from './state.js';

export type RunTarget = 'all' | 'skills' | 'preferences';

export type RunResult =
  | { status: 'off' }
  | { status: 'ran'; calls: number; lines: string[] };

/**
 * Runs the named tuners now. With the tuner off nothing starts and no model is called.
 */
export async function runTuner({ directory, target, now = Date.now() }: { directory: string; target: RunTarget; now?: number }): Promise<RunResult> {
  const projectRoot = resolveProjectMemoryRoot(directory);
  if (!isTunerOn(projectRoot)) return { status: 'off' };
  writeTunerState(projectRoot, { ...readTunerState(projectRoot), lastRunAt: now });

  const lines: string[] = [];
  let calls = 0;
  if (target === 'all' || target === 'skills') {
    const report = await tuneSkills({ directory: projectRoot, now });
    lines.push(...report.lines);
    calls += report.calls;
  }
  if (target === 'all' || target === 'preferences') {
    const report = await tunePreferences({ directory: projectRoot, now });
    lines.push(...report.lines);
    calls += report.calls;
  }
  return { status: 'ran', calls, lines };
}

/**
 * The scheduled run: every tuner of the project. Started by the scheduler in a detached child (see schedule.ts).
 */
export function runScheduledTuner(directory: string): Promise<RunResult> {
  return runTuner({ directory, target: 'all' });
}
