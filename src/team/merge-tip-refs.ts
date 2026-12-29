// src/team/merge-tip-refs.ts
//
// Private refs that keep recorded merged worker tips reachable from Git GC.
// They live under refs/omc/team-merge/<team>/<sha>, outside refs/heads and
// refs/tags, so branches, tags, and normal pushes do not include them.

import { execFileSync } from 'node:child_process';

import { sanitizeName } from './team-name.js';

const MERGED_TIP_REF_PREFIX = 'refs/omc/team-merge/';
const MERGED_TIP_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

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

/**
 * Lists recorded merged tip SHAs from their private refs. Throws when Git cannot list
 * or inspect them, so callers fail closed. A ref whose object is missing drops only that record.
 */
export function listMergedTips(repoRoot: string, teamName: string): string[] {
  const prefix = mergedTipRefPrefix(teamName);
  const refs = gitOutput(repoRoot, 'for-each-ref', '--format=%(refname)', prefix)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const shas: string[] = [];
  for (const ref of refs) {
    if (!ref.startsWith(prefix)) continue;
    const sha = ref.slice(prefix.length);
    if (MERGED_TIP_SHA.test(sha)) shas.push(sha);
  }
  if (shas.length === 0) return [];
  const checked = execFileSync('git', ['cat-file', '--batch-check'], {
    cwd: repoRoot,
    input: shas.map((sha) => `${sha}\n`).join(''),
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  }).trim().split('\n');
  const present: string[] = [];
  for (let i = 0; i < shas.length; i += 1) {
    const sha = shas[i]!;
    const parts = (checked[i] ?? '').split(' ');
    if (parts[0] !== sha) throw new Error(`merged_tip_object_check_failed:${sha}`);
    if (parts[1] === 'missing') {
      unpinMergedTip(repoRoot, teamName, sha);
      continue;
    }
    present.push(sha);
  }
  return present;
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
