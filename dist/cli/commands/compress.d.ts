/**
 * `omc compress stats` - the bytes saved by the tool-result compression, read from the savings log that the PostToolUse hook writes
 * under OMC_COMPRESS_OUTPUT. `omc compress simulate <file>` - what the cut would save on a file; it writes nothing.
 *
 * `omc compress rules validate`, `rules explain <command>` and `trust` - the rules file of the tool-result compression
 * (scripts/lib/compress-rules.mjs): `rules validate` checks the user file and the project file (exit 1 on the first error),
 * `rules explain` prints the rule that a Bash command matches, as the hook applies it, and `trust` stores the sha256 of the
 * project file, so its rules apply.
 *
 * A percentage is the byte ratio of the tool results. Tokens are bytes / 4 and approximate; the saving on the bill is smaller.
 */
export interface CompressStatsOptions {
    since?: string;
    by?: string;
    json?: boolean;
}
export interface CompressSimulateOptions {
    tool?: string;
    json?: boolean;
}
/** The start of a window in epoch milliseconds: `today` is local midnight, `<N>d` is N days before `now`. */
export declare function windowStart(since: string, now: number): number;
/** `omc compress stats`: prints the savings of the window, optionally grouped. Exit code 1 for a bad option or an unreadable log. */
export declare function compressStatsCommand(options: CompressStatsOptions, directory?: string, now?: number): number;
/**
 * `omc compress simulate <file>`: runs the cut on the file as a result of `--tool` (Bash by default) and prints the kind and the
 * sizes. The cut runs as a dry run, as in shadow mode: a JSON cut can name its original, and nothing is written. Exit code 1 when
 * the file cannot be read.
 */
export declare function compressSimulateCommand(file: string, options: CompressSimulateOptions): number;
export interface CompressCommandOptions {
    /** The project directory; the working directory when omitted. */
    cwd?: string;
}
/** `omc compress rules validate`: checks each rules file that exists. Returns 1 when one does not check. */
export declare function compressRulesValidateCommand(options?: CompressCommandOptions): number;
/** `omc compress rules explain <command>`: prints the rule that a Bash command matches. Returns 0; a missing match is not an error. */
export declare function compressRulesExplainCommand(command: string, options?: CompressCommandOptions): number;
export interface CompressTrustOptions extends CompressCommandOptions {
    /** Whether the command runs in a terminal (stdin and stdout). The default checks it; tests set it. */
    interactive?: boolean;
    /** Reads the answer to the question. The default reads one line from the terminal with readline/promises; tests set it. */
    answer?: () => string | Promise<string>;
}
/**
 * `omc compress trust`: shows the rules of the project rules file and trusts the file as it is now, after a yes typed in an
 * interactive terminal. Returns 1 when the file is missing or does not check, when there is no terminal, or when the answer is not yes.
 */
export declare function compressTrustCommand(options?: CompressTrustOptions): Promise<number>;
