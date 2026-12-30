/**
 * Rules Matcher
 *
 * Matches rules against file paths using glob patterns.
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */
import type { ContentRule, RuleMetadata, MatchResult } from './types.js';
/**
 * The first glob of `globs` that matches the file, as `glob: <pattern>`, or undefined when none does.
 */
export declare function matchingGlob(globs: string | string[], currentFilePath: string, projectRoot: string | null, excludeOutsideRoot: boolean): string | undefined;
/**
 * Check if a rule should apply to the current file based on metadata.
 * With OMC_CONTENT_RULES=1 a rule with a content `condition` or a `when` block is never a path rule: it is matched by matchContentRules.
 * With the switch off such a file is a path rule as before, so its globs and alwaysApply still apply.
 */
export declare function shouldApplyRule(metadata: RuleMetadata, currentFilePath: string, projectRoot: string | null): MatchResult;
/** Characters of the text a content condition reads; a longer text is cut before matching. */
export declare const CONTENT_TEXT_LIMIT = 65536;
/** Time one condition may take on one text. A condition that takes longer is timed out and its rule is disabled (a condition cut short by CONTENT_CALL_TIMEOUT_MS is skipped instead). */
export declare const CONTENT_RULE_TIMEOUT_MS = 100;
/** Time all conditions of one call may take together. */
export declare const CONTENT_CALL_TIMEOUT_MS = 500;
export interface ContentMatchInput {
    /** The text the rules read: tool input, tool output or the final assistant text */
    on: 'tool-input' | 'tool-output' | 'final-text';
    /** Name of the tool of the call (empty for a final-text match) */
    toolName: string;
    /** The file the call names (tool input `file_path`), for rules with globs */
    filePath?: string;
    /** The text the conditions are matched against */
    text: string;
}
export interface ContentMatchResult {
    /** Rules whose conditions matched, in the order given */
    matches: ContentRule[];
    /** Rules whose own condition did not finish within CONTENT_RULE_TIMEOUT_MS: the caller disables them */
    timedOut: ContentRule[];
    /**
     * Applicable rules that were not decided: their condition was cut short by the call budget (CONTENT_CALL_TIMEOUT_MS), they came
     * after the budget ran out, or the text was cut and they did not match the cut text. A caller must not read them as no match.
     */
    skipped: ContentRule[];
    /** True when the text was longer than CONTENT_TEXT_LIMIT and only its first part was matched */
    truncated: boolean;
}
/**
 * Match content rules against the text of one call or response. A rule applies when its `on` is the given event, its
 * `tools` list holds the tool (when it has one), its globs (when it has any) match `filePath` when the call names one, and
 * its condition matches the text. The text is cut to CONTENT_TEXT_LIMIT. Each condition has CONTENT_RULE_TIMEOUT_MS and all
 * conditions of the call together CONTENT_CALL_TIMEOUT_MS. A rule that runs past its own CONTENT_RULE_TIMEOUT_MS is reported
 * in `timedOut`; a rule that is cut short by the call budget, or not reached before it ran out, is reported in `skipped`.
 */
export declare function matchContentRules(rules: ContentRule[], input: ContentMatchInput): ContentMatchResult;
/**
 * Check if realPath already exists in cache (symlink deduplication).
 */
export declare function isDuplicateByRealPath(realPath: string, cache: Set<string>): boolean;
/**
 * Create SHA-256 hash of content, truncated to 16 chars.
 */
export declare function createContentHash(content: string): string;
/**
 * Check if content hash already exists in cache.
 */
export declare function isDuplicateByContentHash(hash: string, cache: Set<string>): boolean;
