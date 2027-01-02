/**
 * Brings the commits of a remote worker into the leader. The worker's branch on the host is held in refs/omc/remote/<worker_id>,
 * and the leader's worker branch moves to it only by a fast-forward. Every git call runs without prompts and without hooks,
 * so no hook that a commit of the worker could add runs here.
 */
import { execFile } from 'child_process';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { SshHost } from '../lib/ssh-hosts.js';
import { REMOTE_BUNDLE_MAX_BYTES, REMOTE_WORKER_ID_PATTERN } from './remote-protocol.js';
import { transfer } from './remote-transfer.js';

const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BUNDLE_TIMEOUT_MS = 10 * 60 * 1000;
/** The hooks path of every git call here. No file is found there, so no hook of the repository runs. */
const NO_HOOKS_PATH = '/dev/null';

export interface RemoteBranchSpec {
  /** The host the remote worker runs on. */
  host: SshHost;
  /** The id of the remote worker. Its branch on the host is omc-remote/<worker_id>. */
  workerId: string;
  /** The leader's repository, where the worker branch and refs/omc/remote/<worker_id> live. */
  repo: string;
  /** The leader's copy of the worker, with the worker branch checked out. */
  worktree: string;
  /** The leader's worker branch, omc-team/<team>/<worker>. */
  branch: string;
  /** The head fetched last time, or null before the first fetch. The bundle asks for the commits after it. */
  fetchedHead: string | null;
  /** Stores the head once refs/omc/remote/<worker_id> holds it. */
  saveFetchedHead: (head: string) => Promise<void>;
}

export type RemoteBranchErrorCode =
  | 'remote_result_not_fetched'
  | 'remote_branch_switched'
  | 'remote_history_rewritten'
  | 'remote_merge_failed';

export interface RemoteBranchError {
  code: RemoteBranchErrorCode;
  message: string;
}

export interface RemoteBranchResult {
  /** The head the leader holds: the new one, or the previous one when the host's head could not be fetched. */
  fetched_head: string | null;
  /** Why the worker branch does not hold the new head. Absent when it does. */
  error?: RemoteBranchError;
}

interface GitRun {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Fetches the worker's `head` from the host and moves the leader's worker branch to it. The head the leader already holds for the worker is
 * taken without the host. The branch moves only by a fast-forward; a head that does not continue the branch is reported.
 */
export async function fetchRemoteBranch(spec: RemoteBranchSpec, head: string): Promise<RemoteBranchResult> {
  let held: RemoteBranchError | undefined;
  try {
    held = await holdCommit(spec, head);
  } catch (error) {
    return { fetched_head: spec.fetchedHead, error: failure('remote_result_not_fetched', messageOf(error)) };
  }
  if (held !== undefined) return { fetched_head: spec.fetchedHead, error: held };
  await spec.saveFetchedHead(head);
  const error = await moveBranch(spec, head);
  return error === undefined ? { fetched_head: head } : { fetched_head: head, error };
}

/**
 * Puts the commit into refs/omc/remote/<worker_id>: when the ref holds it already, else from a bundle of the host. Returns
 * why the host's worker branch does not hold the commit when it does not; a transfer that breaks throws.
 */
async function holdCommit(spec: RemoteBranchSpec, head: string): Promise<RemoteBranchError | undefined> {
  if (!REMOTE_WORKER_ID_PATTERN.test(spec.workerId)) throw new Error('the worker id is not a remote worker id');
  if (!COMMIT_PATTERN.test(head)) throw new Error('the host sent no valid head');
  const leaderRef = leaderRefOf(spec.workerId);
  // Only the head the ref already holds is taken without the host. Another commit the repository has may lie on another branch of the
  // host, so the host's worker branch is asked for it.
  const held = await runGit(spec.repo, ['rev-parse', '--verify', '-q', `${leaderRef}^{commit}`]);
  if (held.status === 0 && held.stdout.trim() === head) return undefined;
  const dir = await mkdtemp(join(tmpdir(), 'omc-remote-branch-'));
  try {
    const bundle = join(dir, 'worker.bundle');
    const request: Record<string, unknown> = { op: 'worker_get', worker_id: spec.workerId, kind: 'bundle' };
    if (spec.fetchedHead !== null) request.since = spec.fetchedHead;
    const reply = await transfer(spec.host, request, { sink: bundle, maxBytes: REMOTE_BUNDLE_MAX_BYTES, timeoutMs: BUNDLE_TIMEOUT_MS });
    if (reply.event === 'error') throw new Error(`the host could not send the bundle: ${String(reply.code)}`);
    // The host's worker branch is at head and has no commit to send: head lies in the history the leader has, so the leader's ref takes it.
    if (reply.event === 'file' && reply.missing === true && reply.head === head) {
      await gitText(spec.repo, ['update-ref', leaderRef, head]);
      return undefined;
    }
    if (reply.event !== 'file' || reply.missing === true) return branchSwitched(spec.workerId);
    await gitText(spec.repo, ['fetch', '--no-tags', bundle, `+${hostBranchRef(spec.workerId)}:${leaderRef}`]);
    const fetched = (await gitText(spec.repo, ['rev-parse', '--verify', `${leaderRef}^{commit}`])).trim();
    if (fetched === head) return undefined;
    // The host's branch went on after it reported head, so the bundle holds newer commits. head is accepted when they continue it.
    const ancestor = await runGit(spec.repo, ['merge-base', '--is-ancestor', head, fetched]);
    if (ancestor.status !== 0) return branchSwitched(spec.workerId);
    await gitText(spec.repo, ['update-ref', leaderRef, head]);
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Moves the worker branch to the head when that is a fast-forward. Reports a history that does not continue the branch, and a leader
 * copy that does not have the worker branch checked out: the merge moves whatever branch the copy holds, so it runs only on the worker branch.
 */
async function moveBranch(spec: RemoteBranchSpec, head: string): Promise<RemoteBranchError | undefined> {
  try {
    const local = (await gitText(spec.repo, ['rev-parse', '--verify', `refs/heads/${spec.branch}^{commit}`])).trim();
    if (local === head) return undefined;
    const ancestor = await runGit(spec.repo, ['merge-base', '--is-ancestor', local, head]);
    if (ancestor.status === 1) {
      // The name takes the first 12 characters of the commit, so each commit the leader keeps gets a branch of its own.
      const keepBranch = `${spec.branch}-leader-${local.slice(0, 12)}`;
      return failure(
        'remote_history_rewritten',
        `The leader committed ${local} on ${spec.branch} in its copy of the worker, but it is not in the history of the host's worker branch, so the branch was not moved. If the host checked out another branch, run git switch omc-remote/${spec.workerId} on the host. If the host holds ${local} and its history was rewritten, run git reset --soft ${local} on the host, then commit the result. To keep the leader's commit, run git branch ${keepBranch} ${local}, then run git reset --keep ${leaderRefOf(spec.workerId)} on ${spec.branch} in that copy, because that ref holds the host's commits.`,
      );
    }
    if (ancestor.status !== 0) throw new Error(ancestor.stderr.trim() || 'git could not compare the worker branch with the head');
    const current = await runGit(spec.worktree, ['symbolic-ref', '-q', 'HEAD']);
    if (current.status !== 0 || current.stdout.trim() !== `refs/heads/${spec.branch}`) {
      return failure(
        'remote_merge_failed',
        `The leader's copy of the worker does not have ${spec.branch} checked out, so the branch was not moved. Check out ${spec.branch} in that copy. Or, on ${spec.branch}, run git merge --ff-only ${leaderRefOf(spec.workerId)} to move it by hand.`,
      );
    }
    await gitText(spec.worktree, ['merge', '--ff-only', head]);
    return undefined;
  } catch (error) {
    return failure(
      'remote_merge_failed',
      `The branch was not moved (${messageOf(error)}). In the leader's copy of the worker, fix what stops git merge --ff-only ${leaderRefOf(spec.workerId)} on ${spec.branch}.`,
    );
  }
}

/** The ref of the worker's branch on the host, as the host's bundle names it. */
function hostBranchRef(workerId: string): string {
  return `refs/heads/omc-remote/${workerId}`;
}

/** The ref that keeps the worker's commits on the leader, outside every branch. */
function leaderRefOf(workerId: string): string {
  return `refs/omc/remote/${workerId}`;
}

function failure(code: RemoteBranchErrorCode, message: string): RemoteBranchError {
  return { code, message };
}

/** The host's worker branch does not hold the worker's commits: another branch is checked out there, or the head is detached. */
function branchSwitched(workerId: string): RemoteBranchError {
  return failure(
    'remote_branch_switched',
    `The host's worker branch does not hold the worker's commits. On the host, run git switch omc-remote/${workerId}.`,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether `head` continues `older`: `older` is `head` or one of its ancestors. Both are commits of the repository. A commit that git cannot
 * compare counts as not continued.
 */
export async function continuesHead(repo: string, older: string, head: string): Promise<boolean> {
  return (await runGit(repo, ['merge-base', '--is-ancestor', older, head])).status === 0;
}

/** Runs git with no prompt and no hooks, and resolves with its exit status. Rejects only when git cannot be started. */
function runGit(cwd: string, args: readonly string[]): Promise<GitRun> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', `core.hooksPath=${NO_HOOKS_PATH}`, ...args],
      { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ status: 0, stdout, stderr });
          return;
        }
        const code: unknown = error.code;
        if (typeof code !== 'number') {
          reject(error);
          return;
        }
        resolve({ status: code, stdout, stderr });
      },
    );
  });
}

/** The output of a git call that must succeed. A failure carries the text git wrote to stderr. */
async function gitText(cwd: string, args: readonly string[]): Promise<string> {
  const run = await runGit(cwd, args);
  if (run.status !== 0) throw new Error(run.stderr.trim() || `git ${args[0] ?? ''} exited with status ${run.status}`);
  return run.stdout;
}
