/**
 * Skill tuner: for each project skill that was activated after its last tuning, asks the model for a better version
 * from the transcripts of the sessions that used it. A proposal is written only when the frontmatter keeps the name,
 * parses, keeps its fields other than the description, is at most twice the old size and has a body. The previous text is
 * kept in <omcRoot>/tuner/skills/<name>/<timestamp>.md (the newest BACKUPS_KEPT of them), never in a skills directory.
 * User and global skills are not tuned.
 */
export interface SkillTuneReport {
    calls: number;
    lines: string[];
}
export declare function skillProposalError(text: string, name: string, original: string): string | null;
/**
 * Tunes the learned skills of the project with a new activation. One call per skill; a skill is tuned at most once a day.
 */
export declare function tuneSkills({ directory, now }: {
    directory: string;
    now?: number;
}): Promise<SkillTuneReport>;
/**
 * Restores the newest backup of a skill over its file. Returns the path of the restored skill.
 */
export declare function revertSkill({ directory, name }: {
    directory: string;
    name: string;
}): Promise<string>;
