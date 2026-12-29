/**
 * Learned Skills Constants
 */
/** User-level skills directory (read by skill-injector.mjs hook) */
export declare const USER_SKILLS_DIR: string;
/** Get global skills directory path (writes go to this, reads check candidates) */
export declare function getGlobalSkillsDirPath(): string;
/** Get candidate paths for reading global skills (supports legacy ~/.omc/skills) */
export declare function getGlobalSkillsDirCandidates(): string[];
/**
 * Legacy export for backward compatibility in tests.
 * Use getGlobalSkillsDirPath() for writes and getGlobalSkillsDirCandidates() for reads.
 * @deprecated Use getGlobalSkillsDirPath() or getGlobalSkillsDirCandidates() instead
 */
export declare const GLOBAL_SKILLS_DIR: string;
/** Project-level skills subdirectory */
export declare const PROJECT_SKILLS_SUBDIR: ".omc/skills";
/**
 * Whether the security section turns project skills off: security.disableProjectSkills in the user config,
 * the same key in the project config (it can only tighten), or OMC_SECURITY=strict.
 * The project config is read from projectRoot, or from the working directory when none is given.
 */
export declare function projectSkillsDisabledBySecurity(projectRoot?: string): boolean;
/**
 * Whether skills stored in the project are used for matching.
 * False when projectSkillsDisabledBySecurity(projectRoot) is true. Otherwise OMC_TRUST_PROJECT_SKILLS=0, false, off or no
 * (any case, surrounding spaces ignored) turns them off; any other value keeps them on.
 */
export declare function trustProjectSkills(projectRoot?: string): boolean;
/** Project-level compatibility skills subdirectory (read-only compatibility source) */
export declare const PROJECT_AGENT_SKILLS_SUBDIR: string;
/** Maximum recursion depth for skill file discovery */
export declare const MAX_RECURSION_DEPTH = 10;
/** Valid skill file extension */
export declare const SKILL_EXTENSION = ".md";
/** Feature flag key for enabling/disabling */
export declare const FEATURE_FLAG_KEY = "learner.enabled";
/** Default feature flag value */
export declare const FEATURE_FLAG_DEFAULT = true;
/** Maximum skill content length (characters) */
export declare const MAX_SKILL_CONTENT_LENGTH = 4000;
/** Minimum quality score for auto-injection */
export declare const MIN_QUALITY_SCORE = 50;
/** Required metadata fields */
export declare const REQUIRED_METADATA_FIELDS: string[];
/** Maximum skills to inject per session */
export declare const MAX_SKILLS_PER_SESSION = 10;
/** Debug mode enabled */
export declare const DEBUG_ENABLED: boolean;
