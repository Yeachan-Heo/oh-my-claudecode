/**
 * Bring the reviewer decisions up to date from the instruction branch and from the closed PRs.
 *
 * - A rule line the bot wrote and a person removed from the branch is declined; it is accepted again once its line is
 *   back on the branch.
 * - A closed PR declines the rules it added. The closed-PR workflow records them in a comment marker
 *   `<!-- omc-instructions:declined id1,id2 -->`; only a comment by the trusted login counts. The decline holds while
 *   the rule's line is the one the bot wrote. Once a person writes that line on the branch (adds or edits it), the rule
 *   is accepted again. Closing a PR leaves its branch as it is, so the bot's own lines do not end the decline.
 * - A rule whose line the committed instruction file already holds was merged, so it is accepted; this holds also once
 *   its branch is deleted after the merge.
 *
 * Follows ClickHouse/loom integrations/instructions-ci/README.md (Apache-2.0), where the same rules are kept
 * by hidden markers that only the workflow's identity may write. No code was copied from it.
 */
import { type InstructionsDecisions } from './decisions.js';
import { type PrComment } from './github.js';
/** The login whose markers count: OMC_INSTRUCTIONS_BOT, else the default workflow identity. */
export declare function trustedBotLogin(): string;
export declare function declinedIdsFromComments(comments: readonly PrComment[], login: string): string[];
/**
 * The reviewer decisions for `target` as of now, written to .omc when they changed. Without an origin
 * there is no branch and no PR, so the stored decisions are returned as they are.
 */
export declare function syncInstructionDecisions(root: string, target: string): InstructionsDecisions;
