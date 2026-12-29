/**
 * Runs one program for an adapter of the feature panel, in a child process, and keeps everything it prints. A command can print
 * a value that it read from a user file, and the panel never shows one. So `runProgram` returns the exit status only, and the
 * adapters write their own fixed sentences with `failureText`.
 */
/** A program and its arguments. */
export type Argv = readonly [string, ...string[]];
/** Where an adapter works: the project directory, the home directory, and the program that starts OMC. */
export interface Site {
    cwd: string;
    home: string;
    /** The words that start OMC, e.g. node and the package's bin file. The command words follow them. */
    omc: Argv;
}
/** The site at the moment of the call, because the project directory can change while the panel runs. */
export type SiteOf = () => Site;
/** The package's bin file. Resolved on use, because importing the installer module reads its package.json. */
export declare function omcBinPath(): string;
export declare const defaultSite: SiteOf;
export type RunOutcome = {
    status: 'ok';
} | {
    status: 'failed';
    code?: number;
} | {
    status: 'timeout';
} | {
    status: 'unstarted';
};
export interface RunOptions {
    env: NodeJS.ProcessEnv;
    cwd?: string;
    timeoutMs?: number;
}
/** Runs `argv` and waits for it to end. Its output is captured and dropped. */
export declare function runProgram(argv: Argv, options: RunOptions): Promise<RunOutcome>;
/** The fixed sentence for a run that did not succeed. `command` is the command the user can run, in backticks. */
export declare function failureText(outcome: Exclude<RunOutcome, {
    status: 'ok';
}>, command: string): string;
