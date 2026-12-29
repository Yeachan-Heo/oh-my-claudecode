/**
 * Rules Injector Types
 *
 * Type definitions for rule file parsing and injection.
 * Supports Claude Code format (globs, paths) and GitHub Copilot format (applyTo).
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */
/**
 * Rule file metadata from YAML frontmatter.
 * Supports multiple formats for compatibility.
 */
export interface RuleMetadata {
    /** Description of what this rule does */
    description?: string;
    /** Glob patterns for matching files */
    globs?: string | string[];
    /** Whether this rule always applies regardless of file path */
    alwaysApply?: boolean;
    /** Content condition (content rules only): a regular expression, or a list of them (any one matches) */
    condition?: string | string[];
    /** Flags of the content condition, letters i, m, s (default i) */
    conditionFlags?: string;
    /** Text a content condition reads: tool input, tool output or the final assistant text (default tool-input) */
    on?: ContentRuleEvent;
    /** Tool names the content condition applies to (default: every tool) */
    tools?: string[];
    /** What a match does on tool input: deny the call, or remind (default remind) */
    action?: ContentRuleAction;
    /** remind only: once per session and agent, or always (default once) */
    repeat?: ContentRuleRepeat;
    /** Call conditions (content rules, OMC_CONTENT_RULES_WHEN=1): the keys of a `when` flow map, checked by scripts/lib/content-rule-when.mjs */
    when?: FlowMap;
    /** Judges (content rules, OMC_CONTENT_RULES_WHEN=1): question name to its flow map (type, question, choices) */
    classifier?: Record<string, FlowMap>;
    /** Keys whose value is not valid for the field: the rule is skipped */
    invalidFields?: string[];
}
/** A value of an inline flow map or list in frontmatter: a string, a list, or a nested map. */
export type FlowValue = string | FlowValue[] | FlowMap;
/** An inline flow map in frontmatter, for example `{ exit_code: "!=0", lines: ">3" }`. */
export interface FlowMap {
    [key: string]: FlowValue;
}
/** Text a content rule reads. */
export type ContentRuleEvent = 'tool-input' | 'tool-output' | 'final-text';
/** What a content rule match does on tool input. */
export type ContentRuleAction = 'deny' | 'remind';
/** Whether a remind rule fires once per session and agent, or on every match. */
export type ContentRuleRepeat = 'once' | 'always';
/**
 * A rule file that carries a content condition, parsed and checked. Its condition is matched against the text of a
 * tool call or of a response, not against the path of the file.
 */
export interface ContentRule {
    /** Absolute path to the rule file */
    path: string;
    /** Path relative to the project root (or the working directory), or absolute when outside it */
    relativePath: string;
    /** Rule file content (without frontmatter) */
    content: string;
    /** Hash of the file path, the metadata that decides a match and the content: the key of the rule in the session state */
    contentHash: string;
    /** Parsed frontmatter metadata, with a condition */
    metadata: RuleMetadata;
    /** Directory the rule's globs are relative to (the one holding its rule folder), null when there is none */
    projectRoot: string | null;
    /** True for a user-level rule, whose projectRoot is the project of the working directory: its globs still match a file outside it */
    userLevel: boolean;
}
/** A rule file found by the content-rule discovery, before it is read. */
export interface ContentRuleFile {
    /** Absolute path to the rule file */
    path: string;
    /** Real path after symlink resolution */
    realPath: string;
    /** Path relative to the project root (or the working directory), or absolute when outside it */
    relativePath: string;
    /** Project root of the file, null when there is none */
    projectRoot: string | null;
    /** True for a file in a user rule directory (see projectRoot) */
    userLevel: boolean;
    /** True when the host loads the directory itself (.claude/rules), so the host keeps the file in context */
    hostLoaded: boolean;
}
/**
 * Rule information with path context and content.
 */
export interface RuleInfo {
    /** Absolute path to the rule file */
    path: string;
    /** Path relative to project root */
    relativePath: string;
    /** Directory distance from target file (0 = same dir) */
    distance: number;
    /** Rule file content (without frontmatter) */
    content: string;
    /** SHA-256 hash of content for deduplication */
    contentHash: string;
    /** Parsed frontmatter metadata */
    metadata: RuleMetadata;
    /** Why this rule matched (e.g., "alwaysApply", "glob: *.ts") */
    matchReason: string;
    /** Real path after symlink resolution (for duplicate detection) */
    realPath: string;
}
/**
 * Rule file candidate found during discovery.
 */
export interface RuleFileCandidate {
    /** Path to the rule file */
    path: string;
    /** Real path after symlink resolution */
    realPath: string;
    /** Whether this is a global (user-level) rule */
    isGlobal: boolean;
    /** Directory distance from the target file */
    distance: number;
    /** Single-file rules (e.g., .github/copilot-instructions.md) always apply */
    isSingleFile?: boolean;
}
/**
 * Session storage for tracking injected rules.
 */
export interface InjectedRulesData {
    /** Session ID */
    sessionId: string;
    /** Content hashes of already injected rules */
    injectedHashes: string[];
    /** Real paths of already injected rules (for symlink deduplication) */
    injectedRealPaths: string[];
    /** Timestamp of last update */
    updatedAt: number;
}
/**
 * Rule to be injected into output.
 */
export interface RuleToInject {
    /** Relative path to the rule file */
    relativePath: string;
    /** Why this rule matched */
    matchReason: string;
    /** Rule content to inject */
    content: string;
    /** Directory distance */
    distance: number;
}
/**
 * Result of rule matching check.
 */
export interface MatchResult {
    /** Whether the rule applies */
    applies: boolean;
    /** Reason for match (e.g., "glob: *.ts") */
    reason?: string;
}
/**
 * Frontmatter parsing result.
 */
export interface RuleFrontmatterResult {
    /** Parsed metadata */
    metadata: RuleMetadata;
    /** Content body without frontmatter */
    body: string;
}
