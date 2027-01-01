/**
 * The host side of stopping a remote worker: worker_stop. `keep` stops the agent and leaves the copy on this host. `remove` stops the
 * agent, then clears the copy: its worktree, its branch and ref, and its directory. A copy is removed only when nothing in it is still
 * needed. When something is, the copy stays, and the answer names the directory and the first reason found. When the state of the copy
 * cannot be read, it counts as needed.
 */
import { execFileSync } from 'child_process';
import { existsSync, readdirSync, realpathSync, rmdirSync, rmSync } from 'fs';
import { join } from 'path';
import { GRANT_PATTERN, RemoteError } from '../../scripts/lib/remote-runs.mjs';
import { unlockExternalPushGuards } from './external-push-guard.js';
import { fileVersion } from './remote-files.js';
import { VERDICT_FILE } from './remote-protocol.js';
import { stopWorkerProcess, workerDrained, workerState } from './remote-host-run.js';
import {
  readDelivered,
  readGrantSpec,
  remoteWorkerDir,
  withWorkerLock,
  workerBranch,
  workerRef,
  workerStateRoot,
  type StoredWorkerSpec,
} from './remote-host-store.js';

export type StopMode = 'keep' | 'remove';

/** Why a copy is kept: the first of these that holds. */
export type KeptReason = 'dirty' | 'not_fetched' | 'undelivered' | 'files_not_sent';

export interface WorkerStopInput {
  grant: string;
  worker_id: string;
  mode: StopMode;
  /** The head of the worker the leader has fetched. A copy whose head or branch differs from it is kept. */
  fetched_head?: string;
}

/**
 * The answer to worker_stop. `missing` is set when the worker has no stored spec of this grant. `kept` and `reason` are set when the
 * copy stays on this host; `kept` is its directory.
 */
export interface WorkerStopped {
  event: 'stopped';
  missing?: true;
  kept?: string;
  reason?: KeptReason;
}

function bad(message: string): RemoteError {
  return new RemoteError('bad_request', message);
}

/** Git in one repository. A failure is thrown, so a caller never takes a failed step for a done one. */
function git(repo: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
}

/** Runs one git step. A failure is reported as `code`, with `message`, and nothing after it runs. */
function gitStep(repo: string, args: readonly string[], code: string, message: string): void {
  try {
    git(repo, args);
  } catch {
    throw new RemoteError(code, message);
  }
}

/** The commit a ref points at, or null when the ref does not exist. */
function refTip(repo: string, ref: string): string | null {
  try {
    return git(repo, ['rev-parse', '--verify', '--quiet', ref]).trim();
  } catch {
    return null;
  }
}

/** The repository of a spec, as a real path, or null when it is no longer there. */
function repoOf(spec: StoredWorkerSpec): string | null {
  return existsSync(spec.repo) ? realpathSync(spec.repo) : null;
}

/**
 * A worker with no spec of this grant. When a spec of another grant is there, the worker is not touched at all. Otherwise only the
 * bundle of this grant is dropped, then the directory when nothing else is left in it.
 */
function dropStrayBundle(workerId: string, grant: string): WorkerStopped {
  const dir = remoteWorkerDir(workerId);
  if (existsSync(join(dir, 'spec.json'))) return { event: 'stopped', missing: true };
  rmSync(join(dir, `in-${grant}.bundle`), { force: true });
  if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
  return { event: 'stopped', missing: true };
}

/**
 * Whether a file or a verdict the worker sent is rejected at its current version. The leader has an answer for it, but has not taken it.
 * An accepted verdict has no rejection, so it does not keep the copy.
 */
function filesNotSent(workerId: string, spec: StoredWorkerSpec): boolean {
  const stateRoot = workerStateRoot(workerId, spec.team);
  const prefix = `workers/${spec.worker}/`;
  for (const [path, entry] of Object.entries(readDelivered(workerId))) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    if (!rest.startsWith('files/out/') && !VERDICT_FILE.test(rest)) continue;
    if (entry.rejected === undefined || entry.sha256 === null) continue;
    if (fileVersion(join(stateRoot, path)) === entry.sha256) return true;
  }
  return false;
}

/**
 * The first reason that keeps the copy of a stopped worker, or undefined when the copy can be removed. The head of the copy and the
 * tip of the branch must both be the fetched head; a copy that is gone is judged by its branch alone.
 */
function keepReason(workerId: string, grant: string, spec: StoredWorkerSpec, fetchedHead: string | undefined): KeptReason | undefined {
  const state = workerState(workerId, grant);
  if (state.dirty === true) return 'dirty';
  const repo = repoOf(spec);
  const tips: string[] = [];
  if (state.head !== undefined) tips.push(state.head);
  const branchTip = repo === null ? null : refTip(repo, `refs/heads/${workerBranch(workerId)}`);
  if (branchTip !== null) tips.push(branchTip);
  if (tips.some((tip) => tip !== fetchedHead)) return 'not_fetched';
  if (!workerDrained(workerId, spec, false)) return 'undelivered';
  return filesNotSent(workerId, spec) ? 'files_not_sent' : undefined;
}

/**
 * Removes the copy of a stopped worker: its worktree, its branch and ref, then its directory. A step whose object is already gone is
 * skipped, so a removal that was interrupted runs to the end when it is repeated.
 */
function removeCopy(workerId: string, spec: StoredWorkerSpec): void {
  const dir = remoteWorkerDir(workerId);
  const worktree = join(dir, 'worktree');
  unlockExternalPushGuards(workerStateRoot(workerId, spec.team));
  const repo = repoOf(spec);
  if (repo === null) {
    if (existsSync(worktree)) throw new RemoteError('worktree_failed', 'the repository of this worker is gone; its copy is kept');
  } else {
    if (existsSync(worktree)) gitStep(repo, ['worktree', 'remove', '--force', worktree], 'worktree_failed', 'git could not remove the worktree of this worker');
    gitStep(repo, ['worktree', 'prune'], 'worktree_failed', 'git could not clear the old worktrees of this repository');
    if (refTip(repo, `refs/heads/${workerBranch(workerId)}`) !== null) {
      gitStep(repo, ['branch', '-D', workerBranch(workerId)], 'worktree_failed', 'git could not delete the branch of this worker');
    }
    if (refTip(repo, workerRef(workerId)) !== null) {
      gitStep(repo, ['update-ref', '-d', workerRef(workerId)], 'ref_failed', 'git could not delete the ref of this worker');
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Stops a worker and, for `remove`, clears its copy. The agent must be gone before anything is decided: a live agent, or one whose
 * identity cannot be read, fails with worker_conflict and nothing is removed. A worker of another grant is reported as missing.
 */
export async function workerStop(input: WorkerStopInput): Promise<WorkerStopped> {
  const { grant, worker_id: workerId, mode, fetched_head: fetchedHead } = input;
  if (!GRANT_PATTERN.test(grant)) throw bad('grant is not a grant name');
  if (mode !== 'keep' && mode !== 'remove') throw bad('mode must be keep or remove');
  if (fetchedHead !== undefined && typeof fetchedHead !== 'string') throw bad('fetched_head must be a string');
  return withWorkerLock<WorkerStopped>(workerId, async () => {
    const spec = readGrantSpec(workerId, grant);
    if (spec === null) return dropStrayBundle(workerId, grant);
    await stopWorkerProcess(workerId);
    if (workerState(workerId, grant).alive) {
      throw new RemoteError('worker_conflict', 'the agent of this worker is still running or its identity cannot be read');
    }
    if (mode === 'keep') return { event: 'stopped' };
    const reason = keepReason(workerId, grant, spec, fetchedHead);
    if (reason !== undefined) return { event: 'stopped', kept: remoteWorkerDir(workerId), reason };
    removeCopy(workerId, spec);
    return { event: 'stopped' };
  });
}
