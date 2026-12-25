/**
 * Undo command - removes the last automatic turn commit (OMC_AUTO_COMMIT=1).
 *
 * Only a HEAD that carries an OMC-Session trailer, is not in any remote branch, and whose tracked files have no uncommitted
 * changes can be undone. The undo records a pre-undo checkpoint first, so the removed state can be restored.
 */

import { execFileSync } from 'child_process';
import { Command } from 'commander';
import chalk from 'chalk';
import { createCheckpoint } from '../features/checkpoint/index.js';

export interface UndoResult {
  readonly code: number;
  readonly message: string;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }).trim();
}

function refuse(message: string): UndoResult {
  return { code: 1, message };
}

/**
 * Whether an ancestor directory of `path` is untracked: a file (ignored or not) at that name, or a nested repository, which git
 * lists as `name/`. A reset writing `path` would replace that entry.
 */
function hasUntrackedAncestor(path: string, untracked: ReadonlySet<string>): boolean {
  for (let slash = path.indexOf('/'); slash > 0; slash = path.indexOf('/', slash + 1)) {
    const ancestor = path.slice(0, slash);
    if (untracked.has(ancestor) || untracked.has(`${ancestor}/`)) return true;
  }
  return false;
}

/** Undo the HEAD commit when it is an automatic turn commit; with yes false, only report what would be undone. */
export function undoLastAutoCommit(cwd: string, options: { yes: boolean }): UndoResult {
  let root: string;
  let sha: string;
  let subject: string;
  let body: string;
  try {
    root = git(cwd, ['rev-parse', '--show-toplevel']);
    sha = git(root, ['rev-parse', '--verify', 'HEAD']);
    subject = git(root, ['log', '-1', '--format=%s', 'HEAD']);
    body = git(root, ['log', '-1', '--format=%B', 'HEAD']);
  } catch {
    return refuse('not inside a git repository with a commit to undo');
  }

  const session = /^OMC-Session: (\S+)$/m.exec(body);
  if (!session) return refuse('HEAD is not an automatic turn commit (no OMC-Session trailer); nothing undone');

  // A failed check refuses: only an empty, successful answer means the commit is in no remote branch.
  let remoteBranches: string;
  try {
    remoteBranches = git(root, ['branch', '-r', '--contains', 'HEAD']);
  } catch {
    return refuse('could not check the remote branches; undo refused');
  }
  if (remoteBranches !== '') return refuse(`HEAD is pushed (in a remote branch); undo would rewrite shared history: ${sha.slice(0, 12)}`);

  const files = git(root, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean);
  // The reset below is --hard: it discards every tracked change, not only the files of HEAD (untracked files stay).
  if (git(root, ['status', '--porcelain', '--untracked-files=no']) !== '') {
    return refuse('tracked files have uncommitted changes; undo would discard them');
  }

  // The reset writes the files of HEAD~1 over the working tree: an untracked file at one of those paths would be lost.
  // Ignored files count too: the reset writes over them as well.
  // On a case-insensitive repository (core.ignorecase=true) names that differ only in case are one file: they are compared folded.
  let ignoreCase = false;
  try {
    ignoreCase = git(root, ['config', '--bool', '--get', 'core.ignorecase']) === 'true';
  } catch {
    // Unset: names are compared as they are.
  }
  const fold = (path: string) => (ignoreCase ? path.toLowerCase() : path);
  const untracked = new Set(git(root, ['ls-files', '--others', '-z']).split('\0').filter(Boolean).map(fold));
  // Directories above untracked files: a file of HEAD~1 at such a path would replace the directory.
  const untrackedDirs = new Set<string>();
  for (const path of untracked) {
    for (let slash = path.indexOf('/'); slash > 0; slash = path.indexOf('/', slash + 1)) untrackedDirs.add(path.slice(0, slash));
  }
  let previous: string[];
  try {
    previous = git(root, ['ls-tree', '-r', '-z', '--name-only', 'HEAD~1']).split('\0').filter(Boolean);
  } catch {
    return refuse('HEAD has no parent commit to return to; undo refused');
  }
  const overwritten = previous.filter((path) => untracked.has(fold(path)) || untrackedDirs.has(fold(path)) || hasUntrackedAncestor(fold(path), untracked));
  if (overwritten.length > 0) {
    return refuse(`untracked file(s) would be overwritten by undo: ${overwritten.join(', ')}`);
  }

  const short = sha.slice(0, 12);
  if (!options.yes) {
    return { code: 0, message: `Would undo ${short} "${subject}" (${files.length} file(s)). Re-run with --yes to undo.` };
  }

  const checkpoint = createCheckpoint(root, 'pre-undo');
  git(root, ['reset', '--hard', '--no-recurse-submodules', 'HEAD~1']);
  return { code: 0, message: `Undid ${short} "${subject}". Pre-undo checkpoint: ${checkpoint}.` };
}

/** `omc undo [--yes]`: undo the last automatic turn commit. */
export function undoCommand(): Command {
  return new Command('undo')
    .description('Undo the last automatic turn commit (a pre-undo checkpoint is kept first)')
    .option('--yes', 'Perform the undo; without it only the commit is shown', false)
    .action((options: { yes: boolean }) => {
      try {
        const result = undoLastAutoCommit(process.cwd(), { yes: options.yes });
        if (result.code === 0) {
          console.log(result.message);
        } else {
          console.error(chalk.red(`Error: ${result.message}`));
        }
        process.exitCode = result.code;
      } catch (error) {
        console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
        process.exitCode = 1;
      }
    });
}
