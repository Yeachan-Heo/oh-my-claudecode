// src/team/merge-tip-refs.ts
//
// Private refs that keep recorded merged worker tips reachable from Git GC.
// They live under refs/omc/team-merge/<team>/<sha>, outside refs/heads and
// refs/tags, so branches, tags, and normal pushes do not include them.

import { execFileSync } from 'node:child_process';

import { sanitizeName } from './tmux-session.js';

const MERGED_TIP_REF_PREFIX = 'refs/omc/team-merge/';

function gitOutput(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  }).trim();
}

function mergedTipRefPrefix(teamName: string): string {
  return `${MERGED_TIP_REF_PREFIX}${sanitizeName(teamName)}/`;
}

export function mergedTipRef(teamName: string, sha: string): string {
  return `${mergedTipRefPrefix(teamName)}${sha}`;
}

/** Returns false when Git refuses the ref; the caller keeps the record rather than dropping protection. */
export function pinMergedTip(repoRoot: string, teamName: string, sha: string): boolean {
  try {
    gitOutput(repoRoot, 'update-ref', '-m', 'omc auto-merge merged tip', mergedTipRef(teamName, sha), sha);
    return true;
  } catch {
    return false;
  }
}

export function unpinMergedTip(repoRoot: string, teamName: string, sha: string): void {
  try {
    gitOutput(repoRoot, 'update-ref', '-d', mergedTipRef(teamName, sha));
  } catch {
    // Best effort: an already absent ref is left alone.
  }
}

/** Remove every private merged-tip ref for a team once its auto-merge state is removed for good. */
export function removeMergedTipRefs(repoRoot: string, teamName: string): void {
  let refs: string[];
  try {
    refs = gitOutput(repoRoot, 'for-each-ref', '--format=%(refname)', mergedTipRefPrefix(teamName))
      .split('\n')
      .filter(Boolean);
  } catch {
    return;
  }
  for (const ref of refs) {
    try {
      gitOutput(repoRoot, 'update-ref', '-d', ref);
    } catch {
      // Best effort: an undeletable ref pins objects but cannot change merge eligibility.
    }
  }
}
