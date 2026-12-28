/**
 * Keyword Detector Hook
 *
 * Detects magic keywords in user prompts and returns the appropriate
 * mode message to inject into context.
 *
 * Ported from oh-my-opencode's keyword-detector hook.
 */
import { type TaskSizeResult } from '../task-size-detector/index.js';
export type KeywordType = 'cancel' | 'ralph' | 'autopilot' | 'team' | 'ralplan' | 'tdd' | 'code-review' | 'security-review' | 'ultrathink' | 'deepsearch' | 'deep-interview' | 'analyze' | 'ultragoal' | 'ai-slop-cleaner' | 'wiki' | 'codex' | 'gemini' | 'cursor' | 'antigravity';
export interface DetectedKeyword {
    type: KeywordType;
    keyword: string;
    position: number;
}
/**
 * Priority order for keyword detection. The skill-trigger criteria list in the
 * judgment-point registry is checked against it (points-registry-parity test).
 */
export declare const KEYWORD_PRIORITY: KeywordType[];
export declare function isRetiredWorkflowSlashInvocation(text: string): boolean;
/**
 * Canonical workflow skills detected via explicit slash invocation.
 * This is intentionally narrower than the state compatibility registry:
 * removed-not-aliased workflows may retain legacy state readers, but must not
 * be parsed as active slash routes.
 */
declare const CANONICAL_WORKFLOW_SLASH_SKILLS: readonly ["autopilot", "ralph", "team", "deep-interview", "ralplan", "self-improve"];
export type CanonicalWorkflowSlashSkill = (typeof CANONICAL_WORKFLOW_SLASH_SKILLS)[number];
export interface ExplicitWorkflowSlashInvocation {
    /** Canonical workflow skill name (lowercase, no `oh-my-claudecode:` prefix). */
    skill: CanonicalWorkflowSlashSkill;
    /** Trailing arguments after the slash command. */
    args: string;
    /** Raw matched prefix (including any namespace prefix and the skill name). */
    raw: string;
}
/**
 * Parse an explicit workflow slash invocation at the start of a prompt.
 *
 * Recognizes `/<skill>`, `/omc:<skill>`, and `/oh-my-claudecode:<skill>` for
 * the canonical workflow skill list. The slash must open the raw prompt, so a
 * leading code fence or inline backtick span does not move it to the start. The trailing lookahead
 * (whitespace, end-of-text, or punctuation) prevents file paths like
 * `/ralph-logs/foo.txt` from matching `/ralph`.
 *
 * Returns `null` when no explicit invocation is present.
 */
export declare function parseExplicitWorkflowSlashInvocation(promptText: string): ExplicitWorkflowSlashInvocation | null;
/**
 * Remove code blocks from text to prevent false positives
 * Handles both fenced code blocks and inline code
 */
export declare function removeCodeBlocks(text: string): string;
/**
 * Regex matching non-Latin script characters for prompt translation detection.
 * Uses Unicode script ranges (not raw non-ASCII) to avoid false positives on emoji and accented Latin.
 * Covers: CJK (Japanese/Chinese), Korean, Cyrillic, Arabic, Devanagari, Thai, Myanmar.
 */
export declare const NON_LATIN_SCRIPT_PATTERN: RegExp;
/**
* Sanitize text for keyword detection by removing structural noise.
 * Strips XML tags, URLs, file paths, and code blocks.
 */
export declare function sanitizeForKeywordDetection(text: string): string;
/**
 * Extract prompt text from message parts
 */
export declare function extractPromptText(parts: Array<{
    type: string;
    text?: string;
    [key: string]: unknown;
}>): string;
/**
 * Detect keywords in text and return matches with type info
 */
export declare function detectKeywordsWithType(text: string, _agentName?: string): DetectedKeyword[];
/**
 * Check if text contains any magic keyword
 */
export declare function hasKeyword(text: string): boolean;
/**
 * Get all detected keywords with conflict resolution applied
 */
export declare function getAllKeywords(text: string): KeywordType[];
/**
 * Options for task-size-aware keyword filtering
 */
export interface TaskSizeFilterOptions {
    /** Enable task-size detection. Default: true */
    enabled?: boolean;
    /** Word count threshold for small tasks. Default: 50 */
    smallWordLimit?: number;
    /** Word count threshold for large tasks. Default: 200 */
    largeWordLimit?: number;
    /** Suppress heavy modes for small tasks. Default: true */
    suppressHeavyModesForSmallTasks?: boolean;
    /** Jev-provided task size result (used in active mode). Overrides heuristic if provided. */
    jevTaskSizeResult?: TaskSizeResult;
}
/**
 * Result of task-size-aware keyword detection
 */
export interface TaskSizeAwareKeywordsResult {
    keywords: KeywordType[];
    taskSizeResult: TaskSizeResult | null;
    suppressedKeywords: KeywordType[];
}
/**
 * Get all keywords with task-size-based filtering applied.
 * For small tasks, heavy orchestration modes (ralph/autopilot/team etc.)
 * are suppressed to avoid over-orchestration.
 *
 * This is the recommended function to use in the bridge hook for keyword detection.
 */
export declare function getAllKeywordsWithSizeCheck(text: string, options?: TaskSizeFilterOptions): TaskSizeAwareKeywordsResult;
/**
 * Get the highest priority keyword detected with conflict resolution
 */
export declare function getPrimaryKeyword(text: string): DetectedKeyword | null;
/**
 * Execution mode keywords subject to the ralplan-first gate (issue #997).
 * These modes spin up heavy orchestration and should not run on vague requests.
 */
export declare const EXECUTION_GATE_KEYWORDS: Set<KeywordType>;
/**
 * Check if a prompt is underspecified for direct execution.
 * Returns true if the prompt lacks enough specificity for heavy execution modes.
 *
 * Conservative: only gates clearly vague prompts. Borderline cases pass through.
 */
export declare function isUnderspecifiedForExecution(text: string): boolean;
/**
 * Text the ralplan gate's specificity check reads. Fenced blocks are removed, but
 * single-backtick spans keep their inner text, so a path or symbol quoted in
 * inline code still counts as an anchor. Keyword detection uses removeCodeBlocks.
 */
export declare function sanitizeForRalplanGate(text: string): string;
/**
 * Apply the ralplan-first gate (issue #997): if execution keywords are present
 * but the prompt is underspecified, redirect to ralplan.
 *
 * Returns the modified keyword list and gate metadata.
 */
export declare function applyRalplanGate(keywords: KeywordType[], text: string): {
    keywords: KeywordType[];
    gateApplied: boolean;
    gatedKeywords: KeywordType[];
};
export {};
