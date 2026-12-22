/**
 * Rules Finder
 *
 * Finds rule files in project directories and [$CLAUDE_CONFIG_DIR|~/.claude].
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */
import type { RuleFileCandidate } from './types.js';
/**
 * Find project root by walking up from startPath.
 * Checks for PROJECT_MARKERS (.git, package.json, etc.)
 */
export declare function findProjectRoot(startPath: string): string | null;
/**
 * Find the git root by walking up from startPath: the nearest directory with a `.git` entry (a directory, or a file in a
 * worktree or submodule). Unlike findProjectRoot it ignores package markers, so a walk does not end in a sub-package.
 */
export declare function findGitRoot(startPath: string): string | null;
/**
 * Calculate directory distance between a rule file and current file.
 */
export declare function calculateDistance(rulePath: string, currentFile: string, projectRoot: string | null): number;
/** Where findRuleFiles searches: the rule subdirectories of each directory, the single-file rules and the user rules. */
export interface RuleSearchOptions {
    /** Rule subdirectories searched in each directory from the file up to the project root */
    subdirs?: [string, string][];
    /** User-level rule directories */
    userDirs?: string[];
    /** Whether the single-file rules of the project root are included */
    singleFiles?: boolean;
}
/**
 * Find all rule files for a given context.
 * Searches from currentFile upward to projectRoot for rule directories,
 * then [$CLAUDE_CONFIG_DIR|~/.claude]/rules.
 */
export declare function findRuleFiles(projectRoot: string | null, currentFile: string, options?: RuleSearchOptions): RuleFileCandidate[];
