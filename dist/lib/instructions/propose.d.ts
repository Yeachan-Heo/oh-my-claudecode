/**
 * Push the rules to the instruction branch and open or refresh its PR.
 *
 * The branch is written only by this module, as the bot identity. Every push names the sha of the branch that this
 * run read (`--force-with-lease`), so a commit that someone else pushed in between is never overwritten; the push
 * fails instead. While a PR is open and a person's commit is on the branch, the branch is left as it is and the PR
 * gets one comment. Without an open PR (closed, merged by merge commit, squash or rebase, or never opened), the next
 * run starts the branch again from the base.
 */
import type { InstructionRule } from './rules.js';
export interface ProposeResult {
    status: 'pushed' | 'unchanged' | 'hands-off';
    message: string;
}
export declare const HANDS_OFF_MARKER = "<!-- omc-instructions:hands-off -->";
/**
 * Write `rules` into `target` on the instruction branch and open or refresh its PR. While a PR is open the bot commits
 * on top of the branch. Without one, the branch starts again from the base. A branch that already holds exactly these
 * rules gets its PR opened only when no earlier run opened it and no closed PR went with that head.
 * Throws exit 2 before any push when the base block holds rules and the memory has no rule source (see refuseClearingBlock).
 */
export declare function proposeInstructions(root: string, target: string, rules: InstructionRule[], memoryHoldsRuleSource: boolean): ProposeResult;
