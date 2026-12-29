/**
 * Claim checks of wiki_lint (OMC_WIKI_CLAIMS=1), run over the active claims:
 * - claim-contradiction: a contradicts annotation and the claim it annotates, both live
 * - claim-health: no evidence, evidence that drifted or is missing, or a claim past its expires_at
 * - privacy-review: a claim with a recall_* field whose evidence is private
 */
import type { WikiLintIssue } from './types.js';
/** Append the claim issues of the wiki to `issues`. `now` is the lint time in milliseconds. */
export declare function detectClaimIssues(root: string, issues: WikiLintIssue[], now: number): void;
