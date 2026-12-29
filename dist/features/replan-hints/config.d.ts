import { type ReplanThresholds } from '../../../scripts/lib/replan-hints.mjs';
/** OMC_REPLAN_HINTS=1 turns the [REPLAN HINTS] block on in ralplan starts and ultragoal handoffs. Default off. */
export declare function replanHintsEnabled(env?: NodeJS.ProcessEnv): boolean;
/** Reward thresholds on the 1 to 5 scale: OMC_REPLAN_PREFER_MIN (default 4) and OMC_REPLAN_AVOID_MAX (default 2). */
export declare function replanThresholds(env?: NodeJS.ProcessEnv): ReplanThresholds;
/**
 * The directory whose state root the hints of cwd use: the git root of cwd (its git top level when OMC_STATE_DIR is set), or cwd
 * outside git. This is the directory the hook resolves (scripts/lib/state-root.mjs), so a command run from a subdirectory reads
 * and writes the hints the hook reads. getOmcRoot(cwd) alone does not climb to the git root.
 */
export declare function replanStateAnchor(cwd: string, env?: NodeJS.ProcessEnv): string;
/**
 * The [REPLAN HINTS] block for cwd and the plan being handled (planId), or an empty string when the switch is off or no
 * hint is active. The block is advisory: an unreadable hint store warns on stderr and adds nothing, never stopping the caller.
 */
export declare function replanHintsBlock(cwd: string, planId?: string, env?: NodeJS.ProcessEnv): string;
