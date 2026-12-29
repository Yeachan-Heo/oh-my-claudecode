export type TmpAction = 'status' | 'dry-run' | 'clean' | 'forget' | 'track' | 'deep';
export interface TmpCommandOptions {
    cwd: string;
    filePath?: string;
    category?: string;
    yes?: boolean;
}
export interface TmpResult {
    output: string;
    exitCode: number;
}
/** Runs one `omc tmp` action against the tracked state of the project at `cwd`; the exit code is 0 unless refused. */
export declare function runTmpCommand(action: TmpAction, options: TmpCommandOptions): TmpResult;
