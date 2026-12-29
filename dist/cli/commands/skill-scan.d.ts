export interface SkillScanOptions {
    /** Directory the target is resolved against; defaults to the process working directory. */
    cwd?: string;
    /** Scanner script to run; defaults to scripts/skill-scan.mjs of the installed package. */
    scanner?: string;
    /** Time limit for the scanner run in milliseconds; defaults to 30 s. */
    timeoutMs?: number;
}
/**
 * `omc skills scan`: runs scripts/skill-scan.mjs on a foreign skill, plugin or package and prints what it found.
 * Exit 0: complete and no finding above info. Exit 1: findings. Exit 2: incomplete, which is never reported as clean.
 */
export declare function skillScanCommand(args: string[], options?: SkillScanOptions): void;
