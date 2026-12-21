/**
 * git calls for the instruction branch. Every call takes an argument array (no shell).
 */

import { spawnSync } from 'child_process';
import { InstructionsError } from './file.js';

export const INSTRUCTIONS_BRANCH = 'omc/instructions';
export const BOT_EMAIL = 'omc-instructions@users.noreply.github.com';

/** Author and committer of the commits this module makes. */
export const BOT_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: 'omc-instructions',
  GIT_AUTHOR_EMAIL: BOT_EMAIL,
  GIT_COMMITTER_NAME: 'omc-instructions',
  GIT_COMMITTER_EMAIL: BOT_EMAIL,
};

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  /** Return the result even when git exits non-zero. */
  allowFailure?: boolean;
}

export function runGit(cwd: string, args: readonly string[], options: GitOptions = {}): { status: number; stdout: string } {
  const result = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: options.env ? { ...process.env, ...options.env } : process.env,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new InstructionsError(1, `git could not run: ${result.error.message}`);
  const status = result.status ?? 1;
  if (status !== 0 && !options.allowFailure) {
    throw new InstructionsError(1, `git ${args[0]} failed: ${result.stderr.trim().slice(0, 400)}`);
  }
  return { status, stdout: result.stdout };
}

export function hasOrigin(root: string): boolean {
  return runGit(root, ['remote', 'get-url', 'origin'], { allowFailure: true }).status === 0;
}

/** The default branch name: from origin/HEAD when it is set, else `main`. */
export function defaultBranch(root: string): string {
  const result = runGit(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { allowFailure: true });
  const ref = result.stdout.trim();
  return result.status === 0 && ref.startsWith('origin/') ? ref.slice('origin/'.length) : 'main';
}

/** Fetch `branch` of origin into refs/remotes/origin/<branch>. */
export function fetchBranch(root: string, branch: string): void {
  runGit(root, ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
}

/** Whether origin has the instruction branch. When it does, its remote-tracking ref is fetched. */
export function fetchInstructionBranch(root: string): boolean {
  const remote = runGit(root, ['ls-remote', '--heads', 'origin', `refs/heads/${INSTRUCTIONS_BRANCH}`]);
  if (remote.stdout.trim() === '') return false;
  fetchBranch(root, INSTRUCTIONS_BRANCH);
  return true;
}

/**
 * The bytes of `path` at `rev`, or null when the path does not exist there. Bytes, not text: a file that is not
 * UTF-8 must reach the caller as it is, so it can be refused instead of being rewritten with replacement characters.
 */
export function showFile(root: string, rev: string, path: string): Buffer | null {
  const result = spawnSync('git', ['cat-file', '-p', `${rev}:${path}`], {
    cwd: root,
    env: process.env,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new InstructionsError(1, `git could not run: ${result.error.message}`);
  return result.status === 0 ? result.stdout : null;
}

export function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  return runGit(root, ['merge-base', '--is-ancestor', ancestor, descendant], { allowFailure: true }).status === 0;
}

export interface BlameLine {
  /** The author e-mail as git writes it, in angle brackets. */
  authorMail: string;
  /** The line's text, without the newline. */
  text: string;
}

/**
 * The lines of `path` at `rev` in file order, each with the author of the commit that last wrote it. Empty when the
 * path does not exist at `rev`.
 */
export function blameLines(root: string, rev: string, path: string): BlameLine[] {
  const result = runGit(root, ['blame', '--line-porcelain', rev, '--', path], { allowFailure: true });
  if (result.status !== 0) return [];
  const lines: BlameLine[] = [];
  let authorMail = '';
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('author-mail ')) authorMail = line.slice('author-mail '.length);
    else if (line.startsWith('\t')) lines.push({ authorMail, text: line.slice(1) });
  }
  return lines;
}
