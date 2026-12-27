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
  accessSync, appendFileSync, constants, existsSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { listTeamWorktrees } from './git-worktree.js';
import { shellQuote } from './tmux-session.js';

const BRANCH_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9/_.-]*$/;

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
 * Idempotent: re-registers the driver (a no-op set) and only appends
 * attribute lines that are not already present.
 */
export function configureHarnessMergeAttributes(repoRoot: string): void {
  // Register the trivial "ours" merge driver. `true` always succeeds and
  // leaves the current (HEAD-side) content in place.
  execFileSync('git', ['config', 'merge.ours.driver', 'true'], {
    cwd: repoRoot,
    stdio: 'pipe',
    windowsHide: true,
  });

  const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  }).trim();
  const resolvedCommonDir = isAbsolute(commonDir) ? commonDir : join(repoRoot, commonDir);
  const infoDir = join(resolvedCommonDir, 'info');
  mkdirSync(infoDir, { recursive: true });

  const attrPath = join(infoDir, 'attributes');
  let existing = '';
  try {
    existing = readFileSync(attrPath, 'utf-8');
  } catch {
    // No attributes file yet — start fresh.
  }
  const existingLines = new Set(existing.split('\n').map((l) => l.trim()));
  const missing = HARNESS_MERGE_PATHS.map((p) => `${p} merge=ours`).filter(
    (line) => !existingLines.has(line),
  );
  if (missing.length === 0) return;

  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  appendFileSync(attrPath, `${prefix}${missing.join('\n')}\n`, 'utf-8');
}

export interface MergeResult {
  workerName: string;
  branch: string;
  success: boolean;
  conflicts: string[];
  mergeCommit?: string;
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

function mergeConfigArgs(settings: string[] = []): string[] {
  return settings.flatMap(setting => ['-c', setting]);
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
  mergeConfig?: string[],
): string[] {
  validateBranchName(workerBranch);
  validateBranchName(baseBranch);

  // Try git merge-tree --write-tree (Git 2.38+) for accurate conflict detection
  try {
    execFileSync(
      'git', [...mergeConfigArgs(mergeConfig), 'merge-tree', '--write-tree', baseBranch, workerBranch],
      { cwd: repoRoot, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    // Exit code 0 means no conflicts
    return [];
  } catch (err: unknown) {
    const error = err as { status?: number; stdout?: string };
    if (error.status === 1 && typeof error.stdout === 'string') {
      // Exit code 1 means conflicts — parse conflicting file paths from output
      const lines = error.stdout.split('\n');
      const conflicts: string[] = [];
      for (const line of lines) {
        const match = CONFLICT_PATH_RES.map((re) => line.match(re)).find((m) => m);
        if (match) {
          conflicts.push(...match.slice(1).map((path) => path.trim()));
        } else {
          // Conflict kinds without a pattern keep the previous parse.
          const legacy = line.match(/^CONFLICT\s.*?:\s+.*?\s+in\s+(.+)$/);
          if (legacy) conflicts.push(legacy[1].trim());
        }
      }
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
  mergeConfig?: string[];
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
    const mergeConfig = mergeConfigArgs(target?.mergeConfig);
    // Abort if working tree has uncommitted changes to tracked files to prevent clobbering.
    // Uses diff-index which ignores untracked files (e.g. .omc/ worktree metadata).
    try {
      execFileSync('git', [...mergeConfig, 'diff-index', '--quiet', 'HEAD', '--'], {
        cwd: repoRoot, stdio: 'pipe', windowsHide: true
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

      if (target.mergeOptions) mergeConfig.push('-c', `branch.HEAD.mergeOptions=${target.mergeOptions}`);
      const postMerge = execFileSync('git', [...mergeConfig, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/post-merge'], {
        cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe', windowsHide: true
      }).trim();
      if (existsSync(postMerge)) {
        // Only publication runs post-merge. Forward other hooks at their original
        // paths so validators can still find siblings relative to $0.
        candidateHooks = mkdtempSync(join(tmpdir(), 'omc-merge-hooks-'));
        const hooksDir = dirname(postMerge);
        for (const name of readdirSync(hooksDir)) {
          if (name === 'post-merge' || !/^[a-z-]+$/.test(name)) continue;
          const hook = join(hooksDir, name);
          const stat = statSync(hook, { throwIfNoEntry: false });
          if (!stat?.isFile() || (process.platform !== 'win32' && !(stat.mode & 0o111))) continue;
          const wrapper = join(candidateHooks, name);
          // Drop only the final -c override so child Git commands see the original hooksPath.
          writeFileSync(wrapper, [
            '#!/bin/sh',
            `GIT_CONFIG_PARAMETERS=\${GIT_CONFIG_PARAMETERS%"'core.hooksPath'="*}`,
            `exec ${shellQuote(hook)} "$@"\n`,
          ].join('\n'), { mode: 0o700 });
          accessSync(wrapper, constants.X_OK); // Fail closed if the temporary directory is mounted noexec.
        }
        mergeConfig.push('-c', `core.hooksPath=${candidateHooks}`);
      }
    }
    mergeStarted = true;
    execFileSync('git', [...mergeConfig, 'merge', '--no-ff', '-m', `Merge ${workerBranch} into ${baseBranch}`, workerTip], {
      cwd: repoRoot, stdio: 'pipe', windowsHide: true,
      env: target ? { ...process.env, OMC_TEAM_MERGE_TARGET_BRANCH: baseBranch } : process.env,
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
  } catch (_err) {
    // Abort only a merge this call started; a refusal before it must not touch a merge the user has in progress
    if (mergeStarted) {
      try {
        execFileSync('git', ['merge', '--abort'], { cwd: repoRoot, stdio: 'pipe', windowsHide: true });
      } catch { /* may not be in merge state */ }
    }

    // Try to detect conflicting files
    const conflicts = checkMergeConflicts(workerTip, target?.leaderSha ?? baseBranch, repoRoot);

    return {
      workerName,
      branch: workerBranch,
      success: false,
      conflicts,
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
  configureHarnessMergeAttributes(repoRoot);

  const results: MergeResult[] = [];

  for (const wt of worktrees) {
    const result = mergeWorkerBranch(wt.branch, base, repoRoot);
    results.push(result);

    // Stop on first failure to prevent cascading issues
    if (!result.success) break;
  }

  return results;
}
