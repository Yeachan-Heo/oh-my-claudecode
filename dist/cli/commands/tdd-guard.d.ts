export interface TddGuardInitOptions {
    /** Project directory; the current directory by default. */
    cwd?: string;
}
/** Runs `omc tdd-guard init`: one line per file, created or kept. Returns the exit code. */
export declare function tddGuardInitCommand(options?: TddGuardInitOptions): Promise<number>;
