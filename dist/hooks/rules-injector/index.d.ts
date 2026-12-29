/**
 * Rules Injector Hook
 *
 * Automatically injects relevant rule files when Claude accesses files.
 * Supports project-level (.claude/rules, .github/instructions) and
 * user-level rules under [$CLAUDE_CONFIG_DIR|~/.claude].
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */
import type { ContentRule, ContentRuleFile, RuleToInject } from './types.js';
export * from './types.js';
export { matchingGlob } from './matcher.js';
export * from './constants.js';
export * from './finder.js';
export * from './parser.js';
export * from './matcher.js';
export * from './storage.js';
export { clearInstructionsLoaded, recordInstructionsLoaded } from './instructions-loaded.js';
export { clearInjectedRules } from './storage.js';
export declare function loadMediaUnderstanding(): Promise<{
    transcribeQueued: typeof import("../../voice/stt.js").transcribeQueued;
    mediaSettings: typeof import("../../tools/media-frames.js").mediaSettings;
    writeContactSheet: typeof import("../../tools/media-frames.js").writeContactSheet;
    extractAudio: typeof import("../../tools/media-frames.js").extractAudio;
    speechEnv: typeof import("../../tools/media-frames.js").speechEnv;
}>;
/**
 * Create a rules injector hook for Claude Code.
 *
 * @param workingDirectory - The working directory for resolving paths
 * @returns Hook handlers for tool execution
 */
export declare function createRulesInjectorHook(workingDirectory: string): {
    /**
     * Process a tool execution and inject rules if relevant.
     */
    processToolExecution: (toolName: string, filePath: string, sessionId: string, maxChars?: number, measure?: (text: string) => number, scheduleCommit?: (commit: () => void) => void, agentId?: string) => string;
    /**
     * Get rules for a specific file without marking as injected.
     */
    getRulesForFile: (filePath: string) => (RuleToInject & {
        realPath: string;
    })[];
    /**
     * Clear session cache when session ends.
     */
    clearSession: (sessionId: string) => void;
    /**
     * Check if a tool triggers rule injection.
     */
    isTrackedTool: (toolName: string) => boolean;
};
/**
 * Rule files that may carry a content condition: the working directory up to the git root (or, outside git, the nearest
 * project marker), and the user rule directories ([$CLAUDE_CONFIG_DIR|~/.claude]/rules and ~/.omc/rules). Content rules are
 * session policy, so the search does not stop at a sub-package's own package.json. The project root of a project rule is the
 * directory that holds its rule folder (the globs of the rule are relative to it, as the path rules' are to the project); a
 * user-level rule uses the nearest project marker of `cwd`. Single-file rules are not content rules.
 * The search starts at `cwd` (findRuleFiles searches from the directory of the file it is given).
 */
export declare function collectContentRuleFiles(startDir: string): ContentRuleFile[];
/** Why a content rule file is not loaded. */
export type ContentRuleSkipReason = 'unreadable' | 'host-loaded-dir' | 'invalid-field' | 'invalid-condition' | 'unsafe-condition' | 'deny-with-judge';
/** Options of loadContentRule: `isSafe` decides whether a condition can take long on a long text (safe-regex in the runtime). */
export interface ContentRuleLoadOptions {
    isSafe?: (regex: RegExp) => boolean;
}
/**
 * Read one content rule file. Returns null for a file without a `condition` or `when` (a path rule), a rule, or the reason the
 * file is skipped. A condition is checked here: a field with an invalid value, a pattern that does not compile, and a
 * pattern that `isSafe` refuses all skip the rule.
 */
export declare function loadContentRule(file: ContentRuleFile, options?: ContentRuleLoadOptions): {
    rule: ContentRule;
} | {
    skip: ContentRuleSkipReason;
} | null;
/**
 * Get rules for a file path (simple utility function).
 */
export declare function getRulesForPath(filePath: string, workingDirectory?: string): RuleToInject[];
