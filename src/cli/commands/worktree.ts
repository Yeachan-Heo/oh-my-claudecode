/**
 * Worktree command: `report` lists the extra git worktrees ("copies") that can be removed; `create` and `remove`
 * manage task folders with one copy per repository of a workspace.
 *
 * Thin CLI adapter only: the verdicts live in src/features/worktree-report/index.ts and the task folder rules in
 * src/features/task-folder/index.ts.
 */

import { Command, InvalidArgumentError } from 'commander';
import chalk from 'chalk';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  formatWorktreeReport,
  runWorktreeReport,
  WorktreeReportError,
} from '../../features/worktree-report/index.js';
import {
  createTaskFolder,
  removeTaskFolder,
  TaskFolderError,
  type TaskFolderCreateResult,
  type TaskFolderRemoveResult,
} from '../../features/task-folder/index.js';

function collectRepo(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function splitList(value: string): string[] {
  return value.split(',').map((item) => item.trim()).filter((item) => item !== '');
}

/** `--repos` names at least one repository: an empty list would make create fall back to the workspace marker. */
function parseRepos(value: string): string[] {
  const names = splitList(value);
  if (names.length === 0) throw new InvalidArgumentError(`--repos needs at least one repository folder name, got "${value}"`);
  return names;
}

/**
 * A path as one shell word, so that a printed command can be pasted as it is. Windows gets double quotes, which both
 * PowerShell and cmd read as one argument; POSIX shells get single quotes.
 */
export function shellQuote(path: string): string {
  if (process.platform === 'win32') return `"${path}"`;
  return `'${path.replace(/'/g, "'\\''")}'`;
}

/** The argument that `omc worktree remove` takes for a folder: its name in the default root, else its quoted path. */
function removeArgument(folder: string): string {
  const defaultTaskDir = join(homedir(), 'Workspace', 'omc-worktrees', 'task');
  return dirname(folder) === defaultTaskDir ? basename(folder) : shellQuote(folder);
}

function printCreated(result: TaskFolderCreateResult): void {
  for (const note of result.notes) console.log(chalk.gray(note));
  for (const warning of result.warnings) console.warn(chalk.yellow(warning));
  console.log(`Task folder ready: ${result.folder}`);
  const width = Math.max(0, ...result.copies.map((copy) => copy.name.length)) + 2;
  for (const copy of result.copies) {
    console.log(`  ${copy.name.padEnd(width)}${copy.branch ?? 'detached'}`);
  }
  console.log('Start working:');
  console.log(`  cd ${shellQuote(result.folder)}`);
  console.log('Remove it later:');
  console.log(`  omc worktree remove ${removeArgument(result.folder)}`);
}

function printRemoved(result: TaskFolderRemoveResult): void {
  for (const note of result.notes) console.log(chalk.gray(note));
  for (const warning of result.warnings) console.warn(chalk.yellow(warning));
  if (result.removed) {
    console.log(`Removed task folder: ${result.folder}`);
    return;
  }
  console.error(chalk.red(result.copiesRemoved === 0 ? 'Nothing was removed.' : 'Some copies were removed; the task folder stays.'));
  for (const blocker of result.blockers) console.error(`  ${blocker}`);
}

/** Prints a task folder error and sets exit code 1; any other error is rethrown. */
function reportTaskError(error: unknown, json: boolean | undefined): void {
  if (!(error instanceof TaskFolderError)) throw error;
  if (json) {
    console.log(JSON.stringify({ success: false, error: error.message }, null, 2));
  } else {
    console.error(chalk.red(`Error: ${error.message}`));
  }
  process.exitCode = 1;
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

  worktree
    .command('create <name>')
    .description('Create a task folder with one git worktree per repository of the workspace')
    .option('--repos <dirs>', 'Repository folder names under the workspace, comma-separated (default: the repos list of .omc-workspace)', parseRepos)
    .option('--base <branch>', 'Base branch; origin/<branch> starts from origin (default: the fork source, else origin/HEAD)')
    .option('--branch <name>', 'Branch created in each repository (default: feat/<name>)')
    .option('--path <dir>', 'Folder that holds the task directory (default: ~/Workspace/omc-worktrees)')
    .option('--json', 'Output as JSON')
    .action((name: string, options: { repos?: string[]; base?: string; branch?: string; path?: string; json?: boolean }) => {
      try {
        const result = createTaskFolder({
          name,
          cwd: process.cwd(),
          repos: options.repos,
          base: options.base,
          branch: options.branch,
          path: options.path,
        });
        if (options.json) {
          console.log(JSON.stringify({
            success: true,
            folder: result.folder,
            branch: result.branch,
            copies: result.copies,
            warnings: result.warnings,
          }, null, 2));
        } else {
          printCreated(result);
        }
      } catch (error) {
        reportTaskError(error, options.json);
      }
    });

  worktree
    .command('remove <name-or-path>')
    .description('Remove a task folder and its copies when nothing in them holds work')
    .option('--json', 'Output as JSON')
    .action((target: string, options: { json?: boolean }) => {
      try {
        const result = removeTaskFolder({ target, cwd: process.cwd() });
        if (options.json) {
          console.log(JSON.stringify({
            success: result.removed,
            folder: result.folder,
            ...(result.removed ? {} : { error: result.copiesRemoved === 0 ? 'Nothing was removed.' : 'Some copies were removed; the task folder stays.', blockers: result.blockers }),
            notes: result.notes,
            warnings: result.warnings,
          }, null, 2));
        } else {
          printRemoved(result);
        }
        if (!result.removed) process.exitCode = 1;
      } catch (error) {
        reportTaskError(error, options.json);
      }
    });

  return worktree;
}
