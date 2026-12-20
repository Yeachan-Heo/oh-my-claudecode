/**
 * Mechanical checks for a `/goal` condition drafted by the goal-draft skill.
 *
 * Pure function: no I/O, no tool calls. The rules mirror the self-check of the
 * qwen-code goal-draft skill (Apache-2.0, packages/core/src/skills/bundled/goal-draft/SKILL.md).
 * The evaluator of a Goal sees only transcript evidence, so a condition that
 * cannot be checked by a command, an exit code, or a pasted result is refused.
 */
export declare const GOAL_MAX_LENGTH = 4000;
export interface GoalCheckResult {
    readonly ok: boolean;
    readonly length: number;
    readonly errors: readonly string[];
    readonly warnings: readonly string[];
}
/** Check a `/goal` condition against the goal-draft rules. */
export declare function checkGoalCondition(condition: string): GoalCheckResult;
