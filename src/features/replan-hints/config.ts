import { replanHintsContext, replanThresholdsFrom, type ReplanThresholds } from '../../../scripts/lib/replan-hints.mjs';

/** OMC_REPLAN_HINTS=1 turns the [REPLAN HINTS] block on in ralplan starts and ultragoal handoffs. Default off. */
export function replanHintsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_REPLAN_HINTS === '1';
}

/** Reward thresholds on the 1 to 5 scale: OMC_REPLAN_PREFER_MIN (default 4) and OMC_REPLAN_AVOID_MAX (default 2). */
export function replanThresholds(env: NodeJS.ProcessEnv = process.env): ReplanThresholds {
  return replanThresholdsFrom(env.OMC_REPLAN_PREFER_MIN, env.OMC_REPLAN_AVOID_MAX);
}

/** The [REPLAN HINTS] block for cwd, or an empty string when the switch is off or no hint is active. */
export function replanHintsBlock(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!replanHintsEnabled(env)) return '';
  return replanHintsContext(cwd, replanThresholds(env));
}
