/**
 * `omc goal check` — mechanical validator for the `/goal` condition that the
 * goal-draft skill drafts. Read-only: it never sets a goal, the user does that
 * with `/goal` in Claude Code.
 */
import { Command } from 'commander';
import { type GoalCheckResult } from '../../features/goal-draft/check.js';
export declare function renderGoalCheck(result: GoalCheckResult, json: boolean): string;
export declare function goalCommand(): Command;
