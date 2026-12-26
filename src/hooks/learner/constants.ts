/**
 * Learned Skills Constants
 */

import { join } from 'path';
import { getSecurityConfig } from '../../lib/security-config.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getGlobalOmcConfigPath, getGlobalOmcConfigCandidates } from '../../utils/paths.js';
import { OmcPaths } from '../../lib/worktree-paths.js';
import { isDebugEnabled } from '../../utils/debug-flag.js';

/** User-level skills directory (read by skill-injector.mjs hook) */
export const USER_SKILLS_DIR = join(getClaudeConfigDir(), 'skills', 'omc-learned');

/** Get global skills directory path (writes go to this, reads check candidates) */
export function getGlobalSkillsDirPath(): string {
  return getGlobalOmcConfigPath('skills');
}

/** Get candidate paths for reading global skills (supports legacy ~/.omc/skills) */
export function getGlobalSkillsDirCandidates(): string[] {
  return getGlobalOmcConfigCandidates('skills');
}

/**
 * Legacy export for backward compatibility in tests.
 * Use getGlobalSkillsDirPath() for writes and getGlobalSkillsDirCandidates() for reads.
 * @deprecated Use getGlobalSkillsDirPath() or getGlobalSkillsDirCandidates() instead
 */
export const GLOBAL_SKILLS_DIR = getGlobalOmcConfigPath('skills');

/** Project-level skills subdirectory */
export const PROJECT_SKILLS_SUBDIR = OmcPaths.SKILLS;

/**
 * Whether the security section turns project skills off: security.disableProjectSkills in the user config,
 * the same key in the project config (it can only tighten), or OMC_SECURITY=strict.
 * The project config is read from projectRoot, or from the working directory when none is given.
 */
export function projectSkillsDisabledBySecurity(projectRoot?: string): boolean {
  return getSecurityConfig(projectRoot).disableProjectSkills;
}

/**
 * Whether skills stored in the project are used for matching.
 * False when projectSkillsDisabledBySecurity(projectRoot) is true. Otherwise OMC_TRUST_PROJECT_SKILLS=0, false, off or no
 * (any case, surrounding spaces ignored) turns them off; any other value keeps them on.
 */
export function trustProjectSkills(projectRoot?: string): boolean {
  if (projectSkillsDisabledBySecurity(projectRoot)) return false;
  const value = String(process.env.OMC_TRUST_PROJECT_SKILLS ?? '').trim().toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(value);
}

/** Project-level compatibility skills subdirectory (read-only compatibility source) */
export const PROJECT_AGENT_SKILLS_SUBDIR = join('.agents', 'skills');

/** Maximum recursion depth for skill file discovery */
export const MAX_RECURSION_DEPTH = 10;

/** Valid skill file extension */
export const SKILL_EXTENSION = '.md';

/** Feature flag key for enabling/disabling */
export const FEATURE_FLAG_KEY = 'learner.enabled';

/** Default feature flag value */
export const FEATURE_FLAG_DEFAULT = true;

/** Maximum skill content length (characters) */
export const MAX_SKILL_CONTENT_LENGTH = 4000;

/** Minimum quality score for auto-injection */
export const MIN_QUALITY_SCORE = 50;

/** Required metadata fields */
export const REQUIRED_METADATA_FIELDS = ['id', 'name', 'description', 'triggers', 'source'];

/** Maximum skills to inject per session */
export const MAX_SKILLS_PER_SESSION = 10;

/** Debug mode enabled */
export const DEBUG_ENABLED = isDebugEnabled('learner');
