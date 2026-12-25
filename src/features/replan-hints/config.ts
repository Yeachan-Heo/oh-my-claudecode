import { getGitTopLevel, getOmcRoot, getWorktreeRoot } from '../../lib/worktree-paths.js';
import {
  replanHintsContext,
  replanHintsStorePath,
  replanThresholdsFrom,
  type ReplanThresholds,
} from '../../../scripts/lib/replan-hints.mjs';

/** OMC_REPLAN_HINTS=1 turns the [REPLAN HINTS] block on in ralplan starts and ultragoal handoffs. Default off. */
export function replanHintsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_REPLAN_HINTS === '1';
}

/** Reward thresholds on the 1 to 5 scale: OMC_REPLAN_PREFER_MIN (default 4) and OMC_REPLAN_AVOID_MAX (default 2). */
export function replanThresholds(env: NodeJS.ProcessEnv = process.env): ReplanThresholds {
  return replanThresholdsFrom(env.OMC_REPLAN_PREFER_MIN, env.OMC_REPLAN_AVOID_MAX);
}

/**
 * The directory whose state root the hints of cwd use: the git root of cwd (its git top level when OMC_STATE_DIR is set), or cwd
 * outside git. This is the directory the hook resolves (scripts/lib/state-root.mjs), so a command run from a subdirectory reads
 * and writes the hints the hook reads. getOmcRoot(cwd) alone does not climb to the git root.
 */
export function replanStateAnchor(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return (env.OMC_STATE_DIR ? getGitTopLevel(cwd) : getWorktreeRoot(cwd)) ?? cwd;
}

/**
 * The [REPLAN HINTS] block for cwd and the plan being handled (planId), or an empty string when the switch is off or no
 * hint is active. The block is advisory: an unreadable hint store warns on stderr and adds nothing, never stopping the caller.
 */
export function replanHintsBlock(cwd: string, planId?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!replanHintsEnabled(env)) return '';
  const omcRoot = getOmcRoot(replanStateAnchor(cwd, env), env);
  try {
    return replanHintsContext(omcRoot, replanThresholds(env), { planId });
  } catch (error) {
    process.stderr.write(`[ultragoal] replan hints skipped (${replanHintsStorePath(omcRoot)}): ${(error as Error).message}\n`);
    return '';
  }
}
