/**
 * `omc jq`: jq with the program built in, for pipelines in Bash. The filter runs in the tool worker (the same run as the
 * jq_query tool, see src/tools/jq-tools.ts). Exit codes are jq's: 0 on success, 2 for a usage or input error, 3 for a
 * filter that does not compile, 5 for an error while it runs; 124 when the time limit is reached.
 */
export declare const JQ_USAGE = "Usage: omc jq [-r] [-c] [-s] [-n] [--arg name value] [--argjson name json] [--timeout ms] <filter> [file]";
export interface JqCommandOptions {
    /** Directory the file argument is relative to. Default: the current directory. */
    cwd?: string;
    /** Reads the input when there is no file argument. Default: reads process.stdin. */
    readStdin?: () => Promise<string>;
}
export interface JqCommandResult {
    code: number;
    stdout: string;
    stderr: string;
}
/** Runs `omc jq` with the arguments after the command name. stdout and stderr are returned, not written. */
export declare function jqCommand(argv: string[], options?: JqCommandOptions): Promise<JqCommandResult>;
