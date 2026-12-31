/**
 * `omc check` command: a thin adapter over src/features/change-check.
 *
 * Exit codes: 0 passed, nothing to check, or only documents changed; 1 failed or unknown; 2 bad usage; 130, 143 or 129
 * when a SIGINT, SIGTERM or SIGHUP stopped the run.
 */

import type { Command } from 'commander';
import { runChecks } from '../../features/change-check/index.js';

const DEFAULT_TIMEOUT_SECONDS = 1800;
/** The longest time limit a timer holds: Node runs a longer one after 1 ms, so every command would be stopped at once. */
const MAX_TIMEOUT_SECONDS = 2147483;

interface CheckCommandOptions {
  base?: string;
  full?: boolean;
  fresh?: boolean;
  timeout: string;
  json?: boolean;
}

async function runCheckFromCli(options: CheckCommandOptions): Promise<number> {
  const seconds = Number(options.timeout);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    console.error('omc check: --timeout must be a positive number of seconds.');
    return 2;
  }
  if (seconds > MAX_TIMEOUT_SECONDS) {
    console.error(`omc check: --timeout must be at most ${MAX_TIMEOUT_SECONDS} seconds.`);
    return 2;
  }
  const print = options.json === true ? (): void => {} : (line: string): void => console.log(line);
  const result = await runChecks(
    {
      cwd: process.cwd(),
      base: options.base,
      full: options.full === true,
      fresh: options.fresh === true,
      timeoutMs: seconds * 1000,
    },
    print,
  );
  if (options.json === true) console.log(JSON.stringify(result, null, 2));
  return result.exitCode;
}

/** Registers the `check` command on the program. */
export function registerCheckCommand(program: Command): void {
  program
    .command('check')
    .description('Run the lint, type and test checks of the change since its base, reusing passes of an unchanged tree')
    .option('--base <ref>', 'commit or branch to compare with (default: the default branch of the repository)')
    .option('--full', 'run every check of the repository, not only the tests related to the change')
    .option('--fresh', 'do not reuse a pass, but still record a success')
    .option('--timeout <seconds>', `time limit of each command in seconds, at most ${MAX_TIMEOUT_SECONDS}`, String(DEFAULT_TIMEOUT_SECONDS))
    .option('--json', 'print the result as JSON')
    .addHelpText(
      'after',
      `
Exit codes: 0 passed, nothing to check or only documents changed; 1 failed or unknown; 2 bad usage.

Examples:
  $ omc check                                 Check the change since its base
  $ omc check --full --json                   Run every check and print the result as JSON`,
    )
    .action(async (options: CheckCommandOptions) => {
      process.exitCode = await runCheckFromCli(options);
    });
}
