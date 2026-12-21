/**
 * `omc rtk-check <command...> [--json]`: ask RTK whether it would rewrite a
 * command, without running that command.
 *
 * Runs `rtk rewrite <command>` and maps its exit code. The exit-code contract
 * follows RTK's `src/hooks/rewrite_cmd.rs` (Apache-2.0): 0 rewritten, 1 no
 * filter, 2 denied by user rules, 3 rewritten but RTK asks first.
 *
 * `rtk rewrite` is not free of side effects: for read-style commands RTK may
 * record a tee-read entry in its own state. The command itself is never run.
 */
import { Command } from 'commander';
export interface RtkCheckExecResult {
    status: number | null;
    stdout: string;
    stderr: string;
    errorCode?: string;
}
export type RtkCheckRunner = (args: string[]) => RtkCheckExecResult;
/** Real runner: spawns `rtk` from PATH with a bounded timeout and captured output. */
export declare const defaultRtkCheckRunner: RtkCheckRunner;
export type RtkCheckVerdict = 'rewrite' | 'ask' | 'no-filter' | 'denied' | 'not-installed' | 'error';
export interface RtkCheckResult {
    verdict: RtkCheckVerdict;
    rewritten: string | null;
    message: string;
    exitCode: number;
}
/**
 * The command string the dry run asks RTK about. One operand is the whole command, as the user typed it in quotes. Several
 * operands are words of a command line, so each one that has whitespace or a shell operator is quoted, and the string is
 * the one the shell would run.
 */
export declare function commandString(command: string[]): string;
/**
 * Dry-run RTK's rewrite decision for one command (see commandString for how its words are joined).
 */
export declare function checkRtkRewrite(command: string[], runner?: RtkCheckRunner): RtkCheckResult;
export interface RtkCheckCommandOptions {
    json?: boolean;
}
/** Runs the check, prints the verdict (text or JSON), and returns the exit code. */
export declare function runRtkCheckCommand(command: string[], options: RtkCheckCommandOptions, runner?: RtkCheckRunner, logger?: {
    log: (message: string) => void;
}): number;
/** The command runs only with OMC_RTK_CHECK=1, so a user who has not switched it on never reaches RTK through it. */
export declare function rtkCheckCommand(): Command;
