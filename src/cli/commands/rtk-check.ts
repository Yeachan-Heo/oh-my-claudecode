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

import { spawnSync } from 'child_process';
import { Command } from 'commander';

const RTK_BIN = 'rtk';
const RUN_TIMEOUT_MS = 10_000;

export interface RtkCheckExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

export type RtkCheckRunner = (args: string[]) => RtkCheckExecResult;

/** Real runner: spawns `rtk` from PATH with a bounded timeout and captured output. */
export const defaultRtkCheckRunner: RtkCheckRunner = (args) => {
  const result = spawnSync(RTK_BIN, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: RUN_TIMEOUT_MS,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    errorCode: (result.error as NodeJS.ErrnoException | undefined)?.code,
  };
};

export type RtkCheckVerdict = 'rewrite' | 'ask' | 'no-filter' | 'denied' | 'not-installed' | 'error';

export interface RtkCheckResult {
  verdict: RtkCheckVerdict;
  rewritten: string | null;
  message: string;
  exitCode: number;
}

function failure(detail: string): RtkCheckResult {
  return { verdict: 'error', rewritten: null, message: `rtk rewrite failed: ${detail}`, exitCode: 1 };
}

/** A word as a POSIX shell reads it: plain words stay as they are, any other word is single-quoted. */
function shellWord(word: string): string {
  return /^[A-Za-z0-9_.,:/=@%+-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

/**
 * The command string the dry run asks RTK about. One operand is the whole command, as the user typed it in quotes. Several
 * operands are words of a command line, so each one that has whitespace or a shell operator is quoted, and the string is
 * the one the shell would run.
 */
export function commandString(command: string[]): string {
  return command.length === 1 ? command[0] : command.map(shellWord).join(' ');
}

/**
 * Dry-run RTK's rewrite decision for one command (see commandString for how its words are joined).
 */
export function checkRtkRewrite(command: string[], runner: RtkCheckRunner = defaultRtkCheckRunner): RtkCheckResult {
  const run = runner(['rewrite', commandString(command)]);

  if (run.errorCode === 'ENOENT') {
    return { verdict: 'not-installed', rewritten: null, message: 'rtk not installed: no rtk binary on PATH', exitCode: 1 };
  }
  if (run.errorCode !== undefined) return failure(run.errorCode);
  if (run.status === null) return failure('terminated without an exit status');

  switch (run.status) {
    case 0:
    case 3: {
      const rewritten = run.stdout.trim();
      if (rewritten === '') return failure(`exit ${run.status} without a rewritten command`);
      if (run.status === 0) {
        return { verdict: 'rewrite', rewritten, message: `RTK filter applies; it would run: ${rewritten}`, exitCode: 0 };
      }
      return {
        verdict: 'ask',
        rewritten,
        message: `RTK filter applies; it would run: ${rewritten}\nRTK would ask for confirmation under your rules.`,
        exitCode: 0,
      };
    }
    case 1:
      return { verdict: 'no-filter', rewritten: null, message: 'no RTK filter for this command; it would run unchanged', exitCode: 0 };
    case 2:
      return {
        verdict: 'denied',
        rewritten: null,
        message: "denied by your rules: RTK refuses this command; the host's own deny applies",
        exitCode: 0,
      };
    default: {
      const stderr = run.stderr.trim().slice(0, 400);
      return failure(stderr ? `exit ${run.status}: ${stderr}` : `exit ${run.status}`);
    }
  }
}

export interface RtkCheckCommandOptions {
  json?: boolean;
}

/** Runs the check, prints the verdict (text or JSON), and returns the exit code. */
export function runRtkCheckCommand(
  command: string[],
  options: RtkCheckCommandOptions,
  runner: RtkCheckRunner = defaultRtkCheckRunner,
  logger: { log: (message: string) => void } = console,
): number {
  const result = checkRtkRewrite(command, runner);
  logger.log(options.json ? JSON.stringify(result) : result.message);
  return result.exitCode;
}

/** The command runs only with OMC_RTK_CHECK=1, so a user who has not switched it on never reaches RTK through it. */
export function rtkCheckCommand(): Command {
  return new Command('rtk-check')
    .description('Dry-run RTK rewrite for a command without running it (needs OMC_RTK_CHECK=1; rtk rewrite may record a tee-read entry; put --json before the command if the command has its own flags)')
    .option('--json', 'print the verdict as JSON')
    .allowUnknownOption()
    .passThroughOptions()
    .argument('<command...>', 'command to check, e.g. git status')
    .action((command: string[], options: RtkCheckCommandOptions) => {
      if (process.env.OMC_RTK_CHECK !== '1') {
        console.error('omc rtk-check is off: set OMC_RTK_CHECK=1 to run it.');
        process.exitCode = 2;
        return;
      }
      process.exitCode = runRtkCheckCommand(command, options);
    });
}
