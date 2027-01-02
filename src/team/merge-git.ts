// Git calls that the automatic merge shares: output, configuration values, and the state of a checkout.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { safeRealpath } from '../lib/safe-realpath.js';
import { asciiLowerCase } from './merge-config.js';


export const OBJECT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const HEX_SHA = /^[0-9a-f]+$/;
export const GIT_OUTPUT_MAX_BUFFER = 256 * 1024 * 1024;

/** Merger checkouts, from this team or an older build's. They never take the leader's files. */
const MERGER_CHECKOUT = /[\\/]team[\\/][^\\/]+[\\/]merger$/;

export function gitOutputRaw(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
    maxBuffer: GIT_OUTPUT_MAX_BUFFER,
  });
}

export function gitOutput(cwd: string, ...args: string[]): string {
  return gitOutputRaw(cwd, ...args).trim();
}

export function gitConfigValue(cwd: string, key: string): string {
  const output = gitOutputRaw(cwd, 'config', '--null', '--default', '', '--get', key);
  return output.endsWith('\0') ? output.slice(0, -1) : output;
}

export function gitOutputWithEnv(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
    maxBuffer: GIT_OUTPUT_MAX_BUFFER,
    env,
  }).trim();
}

export function isDetachedHead(cwd: string): boolean {
  try {
    gitOutput(cwd, 'symbolic-ref', '--quiet', 'HEAD');
    return false;
  } catch {
    return true;
  }
}

export function currentBranch(cwd: string): string | undefined {
  try {
    return gitOutput(cwd, 'branch', '--show-current') || undefined;
  } catch {
    return undefined;
  }
}

export const HOOKS_PATH_KEY = 'core.hookspath';
export const OPTIONAL_PATH_PREFIX = ':(optional)';

/** The leader is being rebased or several worktrees hold it, as opposed to a failed read. */
export class NoSingleLeaderCheckoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoSingleLeaderCheckoutError';
  }
}

export function gitRevParseHead(repoRoot: string, branch: string): string {
  const sha = gitOutput(repoRoot, 'rev-parse', `refs/heads/${branch}`);
  if (!sha) throw new Error(`Could not resolve branch ${branch}`);
  return sha;
}


export function rebaseStateDir(worktreePath: string): string | undefined {
  const gitDir = gitOutput(worktreePath, 'rev-parse', '--absolute-git-dir');
  if (!gitDir) throw new Error('Could not resolve worktree Git directory');
  const mergeDir = join(gitDir, 'rebase-merge');
  if (statSync(mergeDir, { throwIfNoEntry: false })?.isDirectory()) return mergeDir;
  const applyDir = join(gitDir, 'rebase-apply');
  // git am uses the same directory with an applying marker.
  return statSync(join(applyDir, 'rebasing'), { throwIfNoEntry: false }) ? applyDir : undefined;
}

interface Checkout {
  path: string;
  branch?: string;
}

function listCheckouts(repoRoot: string): Checkout[] {
  const checkouts: Checkout[] = [];
  for (const line of gitOutput(repoRoot, 'worktree', 'list', '--porcelain').split('\n')) {
    if (line.startsWith('worktree ')) {
      checkouts.push({ path: line.slice('worktree '.length).trim() });
    } else if (line.startsWith('branch ') && checkouts.length > 0) {
      checkouts[checkouts.length - 1].branch = line.slice('branch '.length).trim();
    }
  }
  // A worktree whose directory was deleted but not pruned holds no checkout.
  return checkouts.filter((checkout) => existsSync(checkout.path) && !MERGER_CHECKOUT.test(checkout.path));
}

/** Branch that a rebase in the worktree at `worktreePath` is finishing, or undefined when none runs there. */
function rebaseBranch(worktreePath: string): string | undefined {
  const stateDir = rebaseStateDir(worktreePath);
  if (!stateDir) return undefined;
  try {
    return readFileSync(join(stateDir, 'head-name'), 'utf-8').trim();
  } catch {
    return undefined;
  }
}

/**
 * Worktree that takes the leader branch's files and index, or undefined when no worktree checks it out.
 * The repository's own worktree wins when it holds the branch. Throws when the branch is being rebased (its
 * worktree then has a detached HEAD) or when several other worktrees hold it.
 */
export function leaderWorktreePath(repoRoot: string, leaderBranch: string): string | undefined {
  const branchRef = `refs/heads/${leaderBranch}`;
  const checkouts = listCheckouts(repoRoot);
  for (const checkout of checkouts) {
    if (rebaseBranch(checkout.path) === branchRef) {
      throw new NoSingleLeaderCheckoutError(`${leaderBranch} is being rebased in ${checkout.path}`);
    }
  }
  const holders = checkouts.filter((checkout) => checkout.branch === branchRef);
  if (holders.length === 0) return undefined;
  const root = safeRealpath(repoRoot);
  const own = holders.find((checkout) => safeRealpath(checkout.path) === root);
  if (own) return own.path;
  if (holders.length === 1) return holders[0].path;
  throw new NoSingleLeaderCheckoutError(`${leaderBranch} is checked out in several worktrees: ${holders.map((h) => h.path).join(', ')}`);
}

/**
 * Resolve a `git rev-parse` path report to an absolute path. Git 2.30 and
 * older lack `--path-format=absolute` (Git 2.31) and print `--git-path`
 * relative to the command's cwd, so resolve that against the cwd.
 */
export function resolveGitReportedPath(cwd: string, reported: string): string {
  if (!reported) return reported;
  return isAbsolute(reported) ? reported : resolve(cwd, reported);
}

/**
 * Shell Git for Windows uses to run a hook: Git's bundled sh.exe under the
 * install root derived from `git --exec-path` first, then PATH.
 */
export function findGitShell(cwd: string, execPath: string, envPath: string): string | undefined {
  let dir = isAbsolute(execPath) ? execPath : resolve(cwd, execPath);
  for (;;) {
    for (const candidate of [join(dir, 'usr', 'bin', 'sh.exe'), join(dir, 'bin', 'sh.exe')]) {
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const entry of envPath.split(delimiter)) {
    if (!entry) continue;
    for (const name of ['sh.exe', 'sh']) {
      const candidate = join(entry, name);
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    }
  }
  // Git 2.42+ reports the shell it runs hooks with; older Git lacks the variable.
  try {
    const reported = gitOutput(cwd, 'var', 'GIT_SHELL_PATH');
    if (reported && isAbsolute(reported) && statSync(reported, { throwIfNoEntry: false })?.isFile()
      && (process.platform !== 'win32' || asciiLowerCase(basename(reported)) === 'sh.exe')) {
      return reported;
    }
  } catch {
    // Fall back to Git's compiled default below.
  }
  // Git compiled on POSIX uses /bin/sh when GIT_SHELL_PATH is unavailable.
  if (process.platform !== 'win32' && statSync('/bin/sh', { throwIfNoEntry: false })?.isFile()) return '/bin/sh';
  return undefined;
}
