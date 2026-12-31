/**
 * Worktree command - read-only report of the extra git worktrees ("copies") that can be removed.
 *
 * Thin CLI adapter only: the verdicts and the text layout live in src/features/worktree-report/index.ts.
 */

import { Command, InvalidArgumentError } from 'commander';
import chalk from 'chalk';
import {
  formatWorktreeReport,
  runWorktreeReport,
  WorktreeReportError,
} from '../../features/worktree-report/index.js';

function collectRepo(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseIdleDays(value: string): number {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError(`--idle-days must be a whole number of days, got "${value}"`);
  return Number(value);
}

/**
 * Returns the `worktree` command:
 *
 *   omc worktree report [--repo <path>]... [--scan <dir>] [--base <ref>] [--idle-days <n>] [--json]
 *
 * Exit codes: 0 report printed (also when some repositories were skipped), 2 usage error.
 */
export function worktreeCommand(): Command {
  const worktree = new Command('worktree');
  worktree
    .description('Inspect extra git worktrees (copies) and the disk they use')
    .exitOverride((error) => {
      error.exitCode = error.exitCode === 0 ? 0 : 2;
      throw error;
    });

  worktree
    .command('report')
    .description('Report which extra worktrees can be removed; read-only, deletes nothing')
    .option('--repo <path>', 'Check only this repository (repeatable)', collectRepo, [])
    .option('--scan <dir>', 'Also look for repositories up to 4 levels below this directory')
    .option('--base <ref>', 'Branch to compare copies with (default: origin/HEAD, origin/main, origin/master, main, master)')
    .option('--idle-days <n>', 'Keep copies used within this many days; 0 turns this rule off', parseIdleDays, 7)
    .option('--json', 'Output as JSON')
    .action((options: { repo: string[]; scan?: string; base?: string; idleDays: number; json?: boolean }) => {
      try {
        const result = runWorktreeReport({
          repos: options.repo,
          scan: options.scan,
          base: options.base,
          idleDays: options.idleDays,
        });
        console.log(options.json ? JSON.stringify(result.report, null, 2) : formatWorktreeReport(result));
      } catch (error) {
        if (!(error instanceof WorktreeReportError)) throw error;
        console.error(chalk.red(`Error: ${error.message}`));
        process.exitCode = 2;
      }
    });

  return worktree;
}
