/**
 * Builtin Skills Definitions
 *
 * Loads skills from bundled SKILL.md files in the skills directory.
 * This provides a single source of truth for skill definitions.
 *
 * Skills are loaded from project_root/skills/SKILLNAME/SKILL.md
 *
 * Adapted from oh-my-opencode's builtin-skills feature.
 */
import type { BuiltinSkill, SkillMcpConfig } from './types.js';
export declare function isPathInsideOrEqual(parentPath: string, candidatePath: string): boolean;
export declare function readBundledSkillBody(skillPath: string, metadata: Record<string, unknown>, fallbackBody: string): string;
export declare function renderBundledSkillBody(skillName: string, body: string): string;
/**
 * Reads the `mcp-servers` frontmatter value: one line of JSON, server name to server. A broken value or server is
 * dropped with a warning that names the skill and never the value, so the skill still loads without it.
 */
export declare function parseSkillMcpServers(skillName: string, raw: string | undefined): SkillMcpConfig | undefined;
/**
 * Load a single skill from a SKILL.md file
 */
export declare function loadSkillFromFile(skillPath: string, skillName: string): BuiltinSkill[];
/**
 * Get all builtin skills
 *
 * Skills are loaded from bundled SKILL.md files in the skills/ directory.
 * Results are cached after first load.
 */
export declare function createBuiltinSkills(): BuiltinSkill[];
/**
 * Get a skill by name
 */
export declare function getBuiltinSkill(name: string): BuiltinSkill | undefined;
/** Resolve a builtin skill name, including its frontmatter aliases, to its source file. */
export declare function getBuiltinSkillPath(name: string): string | undefined;
export interface ListBuiltinSkillNamesOptions {
    includeAliases?: boolean;
}
/**
 * List all builtin skill names
 */
export declare function listBuiltinSkillNames(options?: ListBuiltinSkillNamesOptions): string[];
/**
 * Clear the skills cache (useful for testing)
 */
export declare function clearSkillsCache(): void;
/**
 * Get the skills directory path (useful for debugging)
 */
export declare function getSkillsDir(): string;
