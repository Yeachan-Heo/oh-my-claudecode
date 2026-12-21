export type TmpAction = 'status' | 'dry-run' | 'clean' | 'forget';
export interface TmpCommandOptions {
    cwd: string;
    filePath?: string;
}
/** Runs one `omc tmp` action against the tracked state of the project at `cwd` and returns the text to print. */
export declare function runTmpCommand(action: TmpAction, options: TmpCommandOptions): string;
