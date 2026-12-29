export declare const SPARKSHELL_USAGE = "Usage: omc sparkshell [--model <name>] [--max-bytes <n>] -- <command> [args...]\n  Runs the command without a shell and prints its exit code and a short model summary of its output.\n  Needs OMC_SPARKSHELL=1 (without it the exit code is 2). Default model: haiku; default output limit: 262144 bytes, at most 4194304.\n  The exit code of omc sparkshell is 0 when the summary is printed; the command's own exit code is on the first line.";
export interface SparkshellResult {
    code: number;
    stdout: string;
    stderr: string;
}
export interface CommandLaunch {
    file: string;
    args: string[];
    windowsVerbatimArguments?: boolean;
}
/**
 * The program and its arguments for spawn. On Windows a .cmd or .bat file runs through cmd.exe, since spawn without a shell does not
 * start the batch shims that npm, npx and pnpm are; any other file is spawned directly, with no shell. The file is found as
 * windowsCommandFile finds it. Throws when a cmd.exe argument holds a line break or a NUL character, which cmd.exe cannot pass.
 */
export declare function commandLaunch(command: readonly string[], platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, exists?: (file: string) => boolean): CommandLaunch;
export declare function runSparkshell(args: readonly string[], env?: NodeJS.ProcessEnv): Promise<SparkshellResult>;
/** `omc sparkshell` entry point: prints the result and returns the process exit code. */
export declare function sparkshellCommand(args: readonly string[]): Promise<number>;
