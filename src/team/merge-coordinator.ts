// src/team/merge-coordinator.ts

/**
 * Merge coordinator for team worker branches.
 *
 * Provides conflict detection and branch merging for worker worktrees.
 * All merge operations use --no-ff for clear history.
 * Failed merges are always aborted to prevent leaving the repo dirty.
 */

import { execFileSync } from 'node:child_process';
import {
  appendFileSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { withFileLockSync } from '../lib/file-lock.js';
import { atomicWriteJson } from './fs-utils.js';
import { listTeamWorktrees } from './git-worktree.js';
import { createPostMergeSuppressedHookDir, mergeConfigArgs, postMergeHookConfigOverrides, type GitConfigSetting, type HookSource } from './merge-config.js';

const BRANCH_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9/_.-]*$/;

/** Git's sane isspace(): space, tab, LF and CR only (sane_ctype.h). */
export function isGitSpace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

const GIT_MERGE_OUTPUT_LIMIT = 256 * 1024 * 1024;

/**
 * Validate branch name to prevent flag injection in git commands.
 * Exported so other modules (e.g. merge-orchestrator) can guard branch names
 * before passing them to `git fetch/reset/rebase/rev-parse`.
 */
export function validateBranchName(branch: string): void {
  if (!BRANCH_NAME_RE.test(branch)) {
    throw new Error(`Invalid branch name: "${branch}" — must match ${BRANCH_NAME_RE}`);
  }
}

/**
 * Harness overlay files that OMC writes into every worker worktree
 * (AGENTS.md and the .claude/ settings overlay). They are infrastructure,
 * not task output, and differ per worker — so the auto-merge / auto-rebase
 * fan-out collides on them (`UU AGENTS.md`) even when the actual task files
 * are disjoint. See issue #3224.
 */
export const HARNESS_MERGE_PATHS = ['AGENTS.md', '.claude/**'] as const;

/**
 * Configure a trivial `merge=ours` driver for harness overlay files so the
 * team auto-merge / auto-rebase never conflicts on infrastructure (#3224).
 *
 * Registers the built-in-style `ours` driver (`true` keeps the current
 * version and exits 0) and writes `<path> merge=ours` lines into the repo's
 * shared `info/attributes`. Both apply across every linked worktree because
 * worktrees share the common git dir, so a single call from a team merge
 * entry point covers the merger worktree and all worker worktrees.
 *
 * Returns the lease to pass to `removeHarnessMergeAttributes`. The attributes stay until the last lease is released.
 */
/** Ledger in the shared git dir of what OMC added, so every team in the repo works from one record. */
const HARNESS_MERGE_LEDGER = 'omc-harness-merge.json';
/** Guards the ledger, the repo's merge driver and its attributes against other teams. Held for one ledger edit, not for a whole merge. */
const HARNESS_MERGE_LOCK = 'omc-harness-merge.lock';
const HARNESS_MERGE_LOCK_OPTS = { timeoutMs: 5_000 };

interface HarnessMergeLedger {
  /** Lease tokens (`<pid>:<seq>`) of the calls that still need the attributes. */
  leases: string[];
  /** `merge.ours.driver` before OMC set it, null when it was unset. */
  driver: string | null;
  /** Attribute lines OMC appended. Lines the user already had are not listed. */
  lines: string[];
}

let harnessLeaseSeq = 0;

function gitCommonDirOf(repoRoot: string): string {
  const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  }).trim();
  return isAbsolute(commonDir) ? commonDir : join(repoRoot, commonDir);
}

function readHarnessMergeLedger(ledgerPath: string): HarnessMergeLedger | undefined {
  let raw: string;
  try {
    raw = readFileSync(ledgerPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return JSON.parse(raw) as HarnessMergeLedger;
  } catch (error) {
    // An unreadable record is not an absent one: starting over would keep OMC's driver and attribute lines for good.
    throw new Error(`harness merge ledger ${ledgerPath} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A lease whose process has exited belongs to a crashed run; it must not keep the attributes forever. */
function isLiveLease(lease: string): boolean {
  try {
    process.kill(Number(lease.split(':')[0]), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readMergeOursDriver(repoRoot: string): string | null {
  try {
    const output = execFileSync('git', ['config', '--local', '--get', 'merge.ours.driver'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    if (output.endsWith('\r\n')) return output.slice(0, -2);
    return output.endsWith('\n') ? output.slice(0, -1) : output;
  } catch {
    // Exit status 1: the key is not set.
    return null;
  }
}

export function configureHarnessMergeAttributes(repoRoot: string): string {
  const commonDir = gitCommonDirOf(repoRoot);
  const ledgerPath = join(commonDir, HARNESS_MERGE_LEDGER);
  harnessLeaseSeq += 1;
  const lease = `${process.pid}:${harnessLeaseSeq}`;
  return withFileLockSync(join(commonDir, HARNESS_MERGE_LOCK), () => {
    const stored = readHarnessMergeLedger(ledgerPath);
    // A recorded ledger keeps the driver and lines from before OMC touched the repo, even when only dead leases remain. The current
    // config is read only when nothing is recorded, because OMC has already overwritten it.
    const ledger: HarnessMergeLedger = stored
      ? { ...stored, leases: [...stored.leases.filter(isLiveLease), lease] }
      : { leases: [lease], driver: readMergeOursDriver(repoRoot), lines: [] };
    const attrPath = join(commonDir, 'info', 'attributes');
    let existing = '';
    try {
      existing = readFileSync(attrPath, 'utf-8');
    } catch {
      // No attributes file yet — start fresh.
    }
    const existingLines = new Set(existing.split('\n').map((l) => l.trim()));
    const missing = HARNESS_MERGE_PATHS.map((p) => `${p} merge=ours`).filter((line) => !existingLines.has(line));
    ledger.lines = [...new Set([...ledger.lines, ...missing])];
    // The record goes down before the repo changes, so a crash in between leaves it for the next run to restore.
    atomicWriteJson(ledgerPath, ledger);

    // Register the trivial "ours" merge driver where the repo has none. `true` always succeeds and keeps the current version.
    if (readMergeOursDriver(repoRoot) === null) {
      execFileSync('git', ['config', '--local', 'merge.ours.driver', 'true'], {
        cwd: repoRoot,
        stdio: 'pipe',
        windowsHide: true,
      });
    }
    if (missing.length > 0) {
      mkdirSync(join(commonDir, 'info'), { recursive: true });
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      appendFileSync(attrPath, `${prefix}${missing.join('\n')}\n`, 'utf-8');
    }
    return lease;
  }, HARNESS_MERGE_LOCK_OPTS);
}

/**
 * Release a lease from `configureHarnessMergeAttributes`. When the last lease goes, restore the `ours` driver to its value before OMC
 * and drop only the attribute lines OMC appended. A driver or line the user set stays.
 */
export function removeHarnessMergeAttributes(repoRoot: string, lease: string): void {
  const commonDir = gitCommonDirOf(repoRoot);
  const ledgerPath = join(commonDir, HARNESS_MERGE_LEDGER);
  withFileLockSync(join(commonDir, HARNESS_MERGE_LOCK), () => {
    const ledger = readHarnessMergeLedger(ledgerPath);
    if (!ledger) return;
    const leases = ledger.leases.filter((held) => held !== lease && isLiveLease(held));
    if (leases.length > 0) {
      atomicWriteJson(ledgerPath, { ...ledger, leases });
      return;
    }

    // The record keeps the driver and lines until the restore is done, and is removed last, so a crash before that is picked up by the next run.
    atomicWriteJson(ledgerPath, { ...ledger, leases: [] });
    if (ledger.driver === null) {
      // OMC set the driver to `true`. A value the user has set since then is theirs and stays.
      if (readMergeOursDriver(repoRoot) === 'true') {
        execFileSync('git', ['config', '--local', '--unset', 'merge.ours.driver'], {
          cwd: repoRoot,
          stdio: 'pipe',
          windowsHide: true,
        });
      }
    } else if (readMergeOursDriver(repoRoot) === 'true') {
      // The pre-OMC driver goes back only while the value is still the `true` that OMC left. Any other value is the user's and stays.
      execFileSync('git', ['config', '--local', 'merge.ours.driver', ledger.driver], {
        cwd: repoRoot,
        stdio: 'pipe',
        windowsHide: true,
      });
    }

    const attrPath = join(commonDir, 'info', 'attributes');
    let existing = '';
    try {
      existing = readFileSync(attrPath, 'utf-8');
    } catch {
      // No attributes file: nothing to drop.
    }
    const added = new Set(ledger.lines);
    const lines = existing.split('\n');
    const kept = lines.filter((line) => !added.has(line.trim()));
    if (kept.length !== lines.length) writeFileSync(attrPath, kept.join('\n'), 'utf-8');
    unlinkSync(ledgerPath);
  }, HARNESS_MERGE_LOCK_OPTS);
}

/** Error text from a Git call, keeping stdout for messages Git writes there. */
function commandErrorText(err: unknown): string {
  const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
  const stdout = String((err as { stdout?: unknown }).stdout ?? '').trim();
  return [stderr, stdout].filter(Boolean).join('\n') || (err instanceof Error ? err.message : String(err));
}

export interface MergeResult {
  workerName: string;
  branch: string;
  success: boolean;
  conflicts: string[];
  mergeCommit?: string;
  error?: string;
}

/**
 * Conflicting paths in one `git merge-tree --write-tree` CONFLICT line. Each
 * conflict kind words the path differently; content and add/add conflicts
 * use "Merge conflict in <path>". A pattern captures every path left in the tree.
 */
const CONFLICT_PATH_RES = [
  /^CONFLICT \([^)]*\): Merge conflict in (.+)$/,
  /^CONFLICT \(modify\/delete\): (.+?) deleted in /,
  /^CONFLICT \(file\/directory\): directory in the way of (.+?) from /,
  /^CONFLICT \(rename\/delete\): .+? renamed to (.+?) in /,
  /^CONFLICT \(rename\/rename\): .+? renamed to (.+?) in .+? and to (.+?) in /,
];

function legacyMergeTreeConflictPaths(output: string): string[] {
  const conflicts: string[] = [];
  for (const line of output.split('\n')) {
    const match = CONFLICT_PATH_RES.map((re) => line.match(re)).find((m) => m);
    if (match) {
      conflicts.push(...match.slice(1).map((path) => path.trim()));
    } else {
      // Conflict kinds without a pattern keep the previous parse.
      const legacy = line.match(/^CONFLICT\s.*?:\s+.*?\s+in\s+(.+)$/);
      if (legacy) conflicts.push(legacy[1].trim());
    }
  }
  return conflicts;
}

/**
 * Parse `git merge-tree --write-tree -z` conflict records. The path lists and
 * the stable CONFLICT types are locale-independent, unlike the human wording
 * that legacyMergeTreeConflictPaths() reads.
 */
function structuredMergeTreeConflictPaths(output: string): string[] {
  const tokens = output.split('\0');
  let index = 1;
  while (index < tokens.length && tokens[index] !== '') index += 1;
  index += 1;
  const conflicts: string[] = [];
  while (index < tokens.length) {
    const countText = tokens[index];
    if (!countText) {
      index += 1;
      continue;
    }
    if (!/^\d+$/.test(countText)) break;
    const count = Number(countText);
    index += 1;
    if (index + count + 1 >= tokens.length) break;
    const paths = tokens.slice(index, index + count);
    const type = tokens[index + count]!;
    index += count + 2;
    if (!type.startsWith('CONFLICT')) continue;
    if (type === 'CONFLICT (file/directory)' && paths.length > 1) {
      conflicts.push(paths[1]!);
    } else if (type === 'CONFLICT (rename/rename)' && paths.length > 1) {
      conflicts.push(...paths.slice(1));
    } else if (paths.length > 0) {
      conflicts.push(paths[0]!);
    }
  }
  return conflicts;
}

function mergeTreeConflictPaths(output: string): string[] {
  return output.includes('\0')
    ? structuredMergeTreeConflictPaths(output)
    : legacyMergeTreeConflictPaths(output);
}

/**
 * Check for merge conflicts between a worker branch and the base branch.
 * Does NOT actually merge — uses `git merge-tree --write-tree` (Git 2.38+)
 * for non-destructive three-way merge simulation.
 * Falls back to file-overlap heuristic on older Git versions.
 * Returns list of conflicting file paths, empty if clean.
 */
export function checkMergeConflicts(
  workerBranch: string,
  baseBranch: string,
  repoRoot: string,
  mergeConfig?: GitConfigSetting[],
): string[] {
  validateBranchName(workerBranch);
  validateBranchName(baseBranch);

  // Try git merge-tree --write-tree (Git 2.38+) for accurate conflict detection
  try {
    const config = mergeConfigArgs(repoRoot, mergeConfig);
    execFileSync(
      'git', [...config.args, 'merge-tree', '--write-tree', '-z', baseBranch, workerBranch],
      {
        cwd: repoRoot,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...config.env },
      }
    );
    // Exit code 0 means no conflicts
    return [];
  } catch (err: unknown) {
    const error = err as { status?: number; stdout?: string };
    if (error.status === 1 && typeof error.stdout === 'string') {
      const conflicts = mergeTreeConflictPaths(error.stdout);
      return conflicts.length > 0 ? conflicts : ['(merge-tree reported conflicts)'];
    }
    // If merge-tree --write-tree is not supported, fall back to overlap heuristic
  }

  // Fallback: file-overlap heuristic for Git < 2.38
  const mergeBase = execFileSync(
    'git', ['merge-base', baseBranch, workerBranch],
    { cwd: repoRoot, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  ).trim();

  const baseDiff = execFileSync(
    'git', ['diff', '--name-only', mergeBase, baseBranch],
    { cwd: repoRoot, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  ).trim();
  const workerDiff = execFileSync(
    'git', ['diff', '--name-only', mergeBase, workerBranch],
    { cwd: repoRoot, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  ).trim();

  if (!baseDiff || !workerDiff) {
    return [];
  }

  const baseFiles = new Set(baseDiff.split('\n').filter(f => f));
  const workerFiles = workerDiff.split('\n').filter(f => f);

  return workerFiles.filter(f => baseFiles.has(f));
}

interface PinnedMergeTarget {
  workerSha: string;
  leaderSha: string;
  mergeOptions?: string;
  mergeConfig?: GitConfigSetting[];
  hookSource?: HookSource;
  canMerge: () => boolean;
}

/**
 * Merge a worker's branch back to the base branch.
 * Uses --no-ff to preserve merge history.
 * On failure, aborts the merge this call started to prevent leaving repo dirty.
 * A pinned merge returns undefined when it can no longer use the checked snapshot.
 */
export function mergeWorkerBranch(workerBranch: string, baseBranch: string, repoRoot: string): MergeResult;
export function mergeWorkerBranch(
  workerBranch: string,
  baseBranch: string,
  repoRoot: string,
  target: PinnedMergeTarget,
): MergeResult | undefined;
export function mergeWorkerBranch(
  workerBranch: string,
  baseBranch: string,
  repoRoot: string,
  target?: PinnedMergeTarget,
): MergeResult | undefined {
  const workerTip = target?.workerSha ?? workerBranch;
  validateBranchName(workerBranch);
  validateBranchName(baseBranch);
  validateBranchName(workerTip);

  const workerName = workerBranch.split('/').pop() || workerBranch;
  let mergeStarted = false;
  let candidateHooks: string | undefined;

  try {
    // Check smudged files with the same clean filters as the candidate merge.
    // Abort if working tree has uncommitted changes to tracked files to prevent clobbering.
    // Uses diff-index which ignores untracked files (e.g. .omc/ worktree metadata).
    const dirtyConfig = mergeConfigArgs(repoRoot, target?.mergeConfig ?? []);
    const dirtyEnv = { ...process.env, ...dirtyConfig.env };
    // A post-checkout hook can touch a tracked file without changing it, leaving stale
    // stat data that diff-index reports as an edit. Refresh first; a non-zero exit means
    // real changes exist, which diff-index below still reports.
    try {
      execFileSync('git', [...dirtyConfig.args, 'update-index', '-q', '--refresh'], {
        cwd: repoRoot, stdio: 'pipe', windowsHide: true, env: dirtyEnv
      });
    } catch { /* real changes remain for diff-index */ }
    try {
      execFileSync('git', [...dirtyConfig.args, 'diff-index', '--quiet', 'HEAD', '--'], {
        cwd: repoRoot, stdio: 'pipe', windowsHide: true, env: dirtyEnv
      });
    } catch {
      throw new Error('Working tree has uncommitted changes — commit or stash before merging');
    }

    // A merge the user has in progress is not ours: refuse before checkout, which clears MERGE_HEAD,
    // and never let the abort below discard it.
    let userMergeInProgress = true;
    try {
      execFileSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
        cwd: repoRoot, stdio: 'pipe', windowsHide: true
      });
    } catch {
      userMergeInProgress = false;
    }
    if (userMergeInProgress) {
      throw new Error('A merge is already in progress: conclude or abort it before merging');
    }

    // The orchestrator already detached at the pinned base for conflict preview.
    if (!target) {
      execFileSync('git', ['checkout', baseBranch], {
        cwd: repoRoot, stdio: 'pipe', windowsHide: true
      });
    } else {
      try {
        // Checkout can run a hook that changes the leader ref or starts a worker rebase.
        const head = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe', windowsHide: true
        }).trim();
        if (head !== target.leaderSha || !target.canMerge()) return undefined;
      } catch {
        return undefined;
      }

      // Always install the wrapper directory so the candidate never runs
      // post-merge, including when the merge adds it under a versioned
      // core.hooksPath; publication runs it once. Repositories with no hooks
      // pay for the temporary directory, one executable wrapper per candidate
      // hook name, and a wrapper `git rev-parse` lookup for each hook Git consults.
      candidateHooks = createPostMergeSuppressedHookDir({ source: target.hookSource });
    }
    mergeStarted = true;
    const mergeConfig = mergeConfigArgs(repoRoot, [
      ...(target?.mergeConfig ?? []),
      ...(target?.mergeOptions ? [{ key: 'branch.HEAD.mergeOptions', value: target.mergeOptions }] : []),
    ]);
    // The merger worktree is a scratch checkout: never let merge or abort recurse into submodules there.
    if (target) mergeConfig.args.push('-c', 'submodule.recurse=false');
    let mergeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...mergeConfig.env,
      ...(target ? { OMC_TEAM_MERGE_TARGET_BRANCH: baseBranch } : {}),
    };
    if (candidateHooks) {
      // Config-defined hooks (hook.<name>.event) are not under core.hooksPath.
      // Remove only their post-merge event so other events still run.
      const hookOverrides = postMergeHookConfigOverrides(repoRoot, mergeConfig);
      mergeConfig.args.push(...hookOverrides.args);
      if (Object.keys(hookOverrides.env).length > 0) {
        mergeEnv = { ...mergeEnv, ...hookOverrides.env };
      }
      // Keep our own override last so the hook wrapper can drop only it.
      mergeConfig.args.push('-c', `core.hooksPath=${candidateHooks}`);
    }
    // The leader's merge options can have --no-commit, which would leave the merge open here without any error, or --edit, which
    // would wait for an editor that nobody sees. Git refuses --squash together with --no-ff, and the leader needs a real merge.
    execFileSync('git', [...mergeConfig.args, 'merge', '--no-ff', '--no-squash', '--commit', '--no-edit', '-m', `Merge ${workerBranch} into ${baseBranch}`, workerTip], {
      cwd: repoRoot, stdio: 'pipe', windowsHide: true,
      maxBuffer: GIT_MERGE_OUTPUT_LIMIT,
      env: mergeEnv,
    });

    // Get merge commit hash
    const mergeCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe', windowsHide: true
    }).trim();

    return {
      workerName,
      branch: workerBranch,
      success: true,
      conflicts: [],
      mergeCommit,
    };
  } catch (err) {
    const error = commandErrorText(err);
    // Abort only a merge this call started; a refusal before it must not touch a merge the user has in progress
    if (mergeStarted) {
      try {
        execFileSync('git', [...(target ? ['-c', 'submodule.recurse=false'] : []), 'merge', '--abort'], {
          cwd: repoRoot, stdio: 'pipe', windowsHide: true
        });
      } catch { /* may not be in merge state */ }
    }

    // Try to detect conflicting files
    const conflicts = checkMergeConflicts(workerTip, target?.leaderSha ?? baseBranch, repoRoot);

    return {
      workerName,
      branch: workerBranch,
      success: false,
      conflicts,
      error,
    };
  } finally {
    if (candidateHooks) rmSync(candidateHooks, { recursive: true, force: true });
  }
}

/**
 * Merge all completed worker branches for a team.
 * Processes worktrees in order.
 *
 * @deprecated No replacement; removal in the next major.
 */
export function mergeAllWorkerBranches(
  teamName: string,
  repoRoot: string,
  baseBranch?: string
): MergeResult[] {
  const worktrees = listTeamWorktrees(teamName, repoRoot);
  if (worktrees.length === 0) return [];

  // Determine base branch
  const base = baseBranch || execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe', windowsHide: true
  }).trim();

  validateBranchName(base);

  // Keep harness overlay files (AGENTS.md, .claude/**) from blocking the merge
  // fan-out on infrastructure that has nothing to do with the task (#3224).
  const lease = configureHarnessMergeAttributes(repoRoot);
  const results: MergeResult[] = [];
  try {
    for (const wt of worktrees) {
      const result = mergeWorkerBranch(wt.branch, base, repoRoot);
      results.push(result);

      // Stop on first failure to prevent cascading issues
      if (!result.success) break;
    }
  } finally {
    removeHarnessMergeAttributes(repoRoot, lease);
  }

  return results;
}
