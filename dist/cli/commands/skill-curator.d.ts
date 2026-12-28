/**
 * `omc skill-curator`: status, curation runs, policy flags, archive, restore, backup and purge of learned skills.
 * The command is a user action: it works whether or not OMC_SKILL_CURATOR=1 is set.
 */
export interface SkillCuratorIo {
    now?: number;
    cwd?: string;
    out?: (line: string) => void;
    err?: (line: string) => void;
}
export declare function skillCuratorCommand(args: string[], io?: SkillCuratorIo): number;
