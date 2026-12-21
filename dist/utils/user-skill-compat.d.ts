export interface UserSkillCompatEntry {
    skillName: string;
    sourceSkillPath: string;
}
export declare function ensureClaudeCodeUserSkillCompat(skillName: string, sourceSkillPath: string): boolean;
/**
 * The compat skill name of a file in the omc-learned directory, in either form the compat entries mirror:
 * `omc-learned/<name>.md` or `omc-learned/<name>/SKILL.md`. Null for any other path.
 */
export declare function omcLearnedCompatName(path: string): string | null;
/** Removes the directory of a nested omc-learned skill after its file moved away. Does nothing when it is not empty. */
export declare function removeEmptyOmcLearnedSourceDir(path: string): void;
/**
 * Removes the compat entry of a skill that was moved from `sourceSkillPath` to `archivedCopy`. The entry is removed
 * only while it is still the one ensureClaudeCodeUserSkillCompat made: a symlink to the source, or a file with the
 * archived bytes (the copy fallback where symlinks are refused).
 */
export declare function removeClaudeCodeUserSkillCompat(skillName: string, sourceSkillPath: string, archivedCopy: string): void;
export declare function listOmcLearnedUserSkills(): UserSkillCompatEntry[];
export declare function syncOmcLearnedUserSkillsForClaudeCode(): string[];
