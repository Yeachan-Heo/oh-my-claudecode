export interface TuneCommandOptions {
    cwd?: string;
    now?: number;
    log?: (line: string) => void;
    error?: (line: string) => void;
}
/**
 * Runs one `omc tune` command and returns its exit code.
 */
export declare function runTuneCommand(words: string[], options?: TuneCommandOptions): Promise<number>;
