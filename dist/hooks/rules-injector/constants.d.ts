/**
 * Rules Injector Constants
 *
 * Constants for rule file discovery and matching.
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */
/** Get storage directory path for rules injector state */
export declare function getRulesInjectorStoragePath(): string;
/**
 * @deprecated Use getRulesInjectorStoragePath() instead
 */
export declare const RULES_INJECTOR_STORAGE: string;
/** Project marker files that indicate a project root */
export declare const PROJECT_MARKERS: string[];
/** Subdirectories to search for rules within projects */
export declare const PROJECT_RULE_SUBDIRS: [string, string][];
/**
 * Subdirectories searched for content rules (rule files with a `condition`): the path rules above plus `.omc/rules`. The
 * path injector does not search `.omc/rules`, so content rules add it only for their own search.
 */
export declare const CONTENT_RULE_PROJECT_SUBDIRS: [string, string][];
/** Single-file rules that always apply */
export declare const PROJECT_RULE_FILES: string[];
/** Pattern for GitHub instructions files */
export declare const GITHUB_INSTRUCTIONS_PATTERN: RegExp;
/** Valid rule file extensions */
export declare const RULE_EXTENSIONS: string[];
/** Tools that trigger rule injection */
export declare const TRACKED_TOOLS: string[];
