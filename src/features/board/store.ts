/**
 * Board store: a task list under the omc state root, claimed and finished through the team task functions.
 *
 * Files live in `<omc root>/state/board/tasks/task-<id>.json`. The team functions run unchanged; the board supplies its own
 * storage, claim lock and callbacks. Expired or failed attempts go back to pending, and the third one blocks the task.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { TASK_ID_SAFE_PATTERN, canTransitionTeamTaskStatus, isTerminalTeamTaskStatus } from '../../team/contracts.js';
import type { TeamTaskStatus } from '../../team/contracts.js';
import { withProcessIdentityFileLock } from '../../team/process-identity-lock.js';
import { claimTask, createTaskRecord, releaseTaskClaim, renewTaskClaim, transitionTaskStatus } from '../../team/state/tasks.js';
import type {
  RenewTaskClaimResult,
  ReleaseTaskClaimResult,
  TeamTask,
  TeamTaskV2,
  TransitionTaskResult,
} from '../../team/types.js';
import { runGit } from '../integration-branch/git.js';

/** Lease a claim gets when the caller does not pass one. */
const BOARD_DEFAULT_LEASE_MS = 4 * 60 * 60 * 1000;
/** Failed or expired attempts after which a task is blocked. */
const BOARD_MAX_FAILED_ATTEMPTS = 3;
/** How long a lock waits for its holder before the operation is refused. */
const LOCK_TIMEOUT_MS = 5_000;
/** Team name the team functions receive. The board keeps nothing under it. */
const BOARD_TEAM_NAME = 'board';

export interface BoardOptions {
  leaseMs?: number;
}

/** Proof of a claim: the worker that holds the task and the token claim returned. */
export interface BoardLease {
  worker: string;
  token: string;
}

export interface AddTaskInput {
  subject: string;
  description: string;
  depends_on?: string[];
  /** Verify command kept for later; the board stores it in metadata.verify and never runs it. */
  verify?: string;
}

export type BoardClaimResult =
  | { ok: true; task: TeamTaskV2; claimToken: string }
  | {
    ok: false;
    error: 'task_not_found' | 'claim_conflict' | 'blocked_dependency' | 'not_pending';
    /** With not_pending: the status that refused the claim. */
    status?: TeamTaskStatus;
    /** With blocked_dependency: the unfinished dependencies. */
    dependencies?: string[];
  };

export type BoardRetryResult =
  | { ok: true; task: TeamTaskV2 }
  | {
    ok: false;
    error: 'task_not_found' | 'not_blocked' | 'claim_conflict';
    /** With not_blocked: the status that refused the retry. */
    status?: TeamTaskStatus;
  };

export interface Board {
  addTask(input: AddTaskInput): Promise<TeamTaskV2>;
  getTask(taskId: string): Promise<TeamTaskV2 | null>;
  claim(taskId: string, worker: string): Promise<BoardClaimResult>;
  done(taskId: string, lease: BoardLease, result?: string): Promise<TransitionTaskResult>;
  fail(taskId: string, lease: BoardLease, reason: string): Promise<TransitionTaskResult>;
  renew(taskId: string, lease: BoardLease): Promise<RenewTaskClaimResult>;
  release(taskId: string, lease: BoardLease): Promise<ReleaseTaskClaimResult>;
  /** Puts a blocked task back to pending with its attempts and error cleared. Any other status is refused. */
  retry(taskId: string): Promise<BoardRetryResult>;
}

interface BoardPaths {
  cwd: string;
  root: string;
  tasks: string;
  locks: string;
}

type LockResult<T> = { ok: true; value: T } | { ok: false };

function boardPaths(cwd: string): BoardPaths {
  const root = join(getOmcRoot(cwd), 'state', 'board');
  return { cwd, root, tasks: join(root, 'tasks'), locks: join(root, 'locks') };
}

function assertTaskId(taskId: string): void {
  if (!TASK_ID_SAFE_PATTERN.test(taskId)) throw new Error(`invalid_task_id:${taskId}`);
}

function taskFilePath(paths: BoardPaths, taskId: string): string {
  return join(paths.tasks, `task-${taskId}.json`);
}

function claimLockPath(paths: BoardPaths, taskId: string): string {
  return join(paths.locks, `claim-${taskId}.lock`);
}

/** The board is refused when git lists a file under it. Outside a repository nothing is tracked. */
function boardTrackedByGit(paths: BoardPaths): boolean {
  // git lists files by their real path, so a board folder reached through a symlink is given its real path.
  const root = existsSync(paths.root) ? realpathSync(paths.root) : paths.root;
  const run = runGit(paths.cwd, ['ls-files', '-z', '--', root]);
  return run.status === 0 && run.stdout.length > 0;
}

async function withBoardLock<T>(lockPath: string, fn: () => Promise<T>): Promise<LockResult<T>> {
  try {
    return { ok: true, value: await withProcessIdentityFileLock(lockPath, fn, LOCK_TIMEOUT_MS) };
  } catch (error) {
    if (error instanceof Error && error.message === 'process_identity_lock_timeout') return { ok: false };
    throw error;
  }
}

function normalizeBoardTask(task: TeamTask): TeamTaskV2 {
  return { ...task, version: task.version ?? 1 };
}

async function readBoardTask(paths: BoardPaths, taskId: string): Promise<TeamTaskV2 | null> {
  let raw: string;
  try {
    raw = await readFile(taskFilePath(paths, taskId), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return normalizeBoardTask(JSON.parse(raw) as TeamTask);
}

async function writeFileAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(tmp, data, 'utf8');
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

async function writeBoardTask(paths: BoardPaths, task: TeamTaskV2): Promise<void> {
  await writeFileAtomic(taskFilePath(paths, task.id), JSON.stringify(task, null, 2));
}

/** One above the highest task number on disk; numbers are never reused while the highest file exists. */
async function nextTaskId(tasksDir: string): Promise<string> {
  let names: string[];
  try {
    names = await readdir(tasksDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '1';
    throw error;
  }
  let highest = 0;
  for (const name of names) {
    const match = /^task-(\d+)\.json$/.exec(name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return String(highest + 1);
}

function leaseExpired(task: TeamTaskV2): boolean {
  const leasedUntil = Date.parse(task.claim?.leased_until ?? '');
  return !Number.isFinite(leasedUntil) || leasedUntil <= Date.now();
}

/** The task is in progress and the owner and token of its claim match. Expiry is the caller's concern. */
function ownsLease(task: TeamTaskV2, lease: BoardLease): boolean {
  return task.status === 'in_progress' && task.owner === lease.worker
    && task.claim !== undefined && task.claim.owner === lease.worker && task.claim.token === lease.token;
}

function countFailedAttempts(metadata: Record<string, unknown> | undefined): number {
  const count = metadata?.failed_attempts;
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

/** An attempt that ended without completing: pending again, or blocked once the limit is reached. */
function recordFailedAttempt(task: TeamTaskV2, reason: string): TeamTaskV2 {
  const failedAttempts = countFailedAttempts(task.metadata) + 1;
  return {
    ...task,
    status: failedAttempts >= BOARD_MAX_FAILED_ATTEMPTS ? 'blocked' : 'pending',
    owner: undefined,
    claim: undefined,
    error: reason,
    metadata: { ...(task.metadata ?? {}), failed_attempts: failedAttempts },
    version: task.version + 1,
  };
}

/**
 * Extends the lease of an expired claim while the owner and token still match, so the owner may finish after the window
 * as long as nobody took the task over. Returns false when the claim lock is busy.
 */
async function extendExpiredLease(paths: BoardPaths, leaseMs: number, taskId: string, lease: BoardLease): Promise<boolean> {
  const lock = await withBoardLock(claimLockPath(paths, taskId), async () => {
    const current = await readBoardTask(paths, taskId);
    if (!current || !current.claim || !ownsLease(current, lease) || !leaseExpired(current)) return;
    await writeBoardTask(paths, {
      ...current,
      claim: { ...current.claim, leased_until: new Date(Date.now() + leaseMs).toISOString() },
    });
  });
  return lock.ok;
}

/** Returns a task whose lease ran out to pending, or to blocked, and counts the attempt. Returns false when the lock is busy. */
async function reclaimExpiredClaim(paths: BoardPaths, taskId: string): Promise<boolean> {
  const lock = await withBoardLock(claimLockPath(paths, taskId), async () => {
    const current = await readBoardTask(paths, taskId);
    if (!current || current.status !== 'in_progress' || !leaseExpired(current)) return;
    await writeBoardTask(paths, recordFailedAttempt(current, 'lease_expired'));
  });
  return lock.ok;
}

async function createBoardTask(paths: BoardPaths, input: AddTaskInput): Promise<TeamTaskV2> {
  const lock = await withBoardLock(join(paths.locks, 'create.lock'), async () => {
    const record = createTaskRecord(await nextTaskId(paths.tasks), {
      subject: input.subject,
      description: input.description,
      status: 'pending',
      depends_on: input.depends_on,
      metadata: input.verify === undefined ? undefined : { verify: input.verify },
    });
    for (const dependencyId of record.depends_on ?? []) {
      if (!await readBoardTask(paths, dependencyId)) throw new Error(`unknown_dependency:${dependencyId}`);
    }
    await writeBoardTask(paths, record);
    return record;
  });
  if (!lock.ok) throw new Error('board_busy');
  return lock.value;
}

/** Callbacks the team functions take. Storage and lock are the board's own; event, marker and outcome callbacks do nothing. */
function teamDeps(paths: BoardPaths, leaseMs: number, worker: string) {
  return {
    teamName: BOARD_TEAM_NAME,
    cwd: paths.cwd,
    leaseMs,
    readTeamConfig: async () => ({ workers: [{ name: worker }] }),
    readTask: async (_teamName: string, taskId: string) => readBoardTask(paths, taskId),
    withTaskClaimLock: <T>(_teamName: string, taskId: string, _cwd: string, fn: () => Promise<T>) =>
      withBoardLock(claimLockPath(paths, taskId), fn),
    normalizeTask: normalizeBoardTask,
    isTerminalTaskStatus: isTerminalTeamTaskStatus,
    canTransitionTaskStatus: canTransitionTeamTaskStatus,
    taskFilePath: (_teamName: string, taskId: string) => taskFilePath(paths, taskId),
    writeAtomic: writeFileAtomic,
    appendTeamEvent: async () => undefined,
    markTaskCompleted: async () => undefined,
    recordOutcome: async () => undefined,
  };
}

/** Opens the board for `cwd`. Refuses a board whose files git tracks. */
export function openBoard(cwd: string, options: BoardOptions = {}): Board {
  const paths = boardPaths(cwd);
  if (boardTrackedByGit(paths)) throw new Error('board_tracked_by_git');
  const leaseMs = options.leaseMs ?? BOARD_DEFAULT_LEASE_MS;
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error('invalid_board_lease');

  return {
    async addTask(input) {
      return createBoardTask(paths, input);
    },

    async getTask(taskId) {
      assertTaskId(taskId);
      return readBoardTask(paths, taskId);
    },

    async claim(taskId, worker) {
      assertTaskId(taskId);
      if (!await reclaimExpiredClaim(paths, taskId)) return { ok: false, error: 'claim_conflict' };
      // claimGate runs under the claim lock: only a pending task may be claimed.
      const gate: { status?: TeamTaskStatus } = {};
      const result = await claimTask(taskId, worker, null, {
        ...teamDeps(paths, leaseMs, worker),
        claimGate: async (task) => {
          gate.status = task.status;
          return task.status === 'pending';
        },
      });
      if (result.ok) return { ok: true, task: result.task, claimToken: result.claimToken };
      if (gate.status !== undefined && gate.status !== 'pending') return { ok: false, error: 'not_pending', status: gate.status };
      if (result.error === 'blocked_dependency') return { ok: false, error: 'blocked_dependency', dependencies: result.dependencies };
      return { ok: false, error: result.error === 'task_not_found' ? 'task_not_found' : 'claim_conflict' };
    },

    async done(taskId, lease, result) {
      assertTaskId(taskId);
      if (!await extendExpiredLease(paths, leaseMs, taskId, lease)) return { ok: false, error: 'claim_conflict' };
      return transitionTaskStatus(
        taskId,
        'in_progress',
        'completed',
        lease.token,
        result === undefined ? undefined : { result },
        teamDeps(paths, leaseMs, lease.worker),
      );
    },

    async fail(taskId, lease, reason) {
      assertTaskId(taskId);
      const lock = await withBoardLock(claimLockPath(paths, taskId), async (): Promise<TransitionTaskResult> => {
        const current = await readBoardTask(paths, taskId);
        if (!current) return { ok: false, error: 'task_not_found' };
        if (isTerminalTeamTaskStatus(current.status)) return { ok: false, error: 'already_terminal' };
        if (current.status !== 'in_progress') return { ok: false, error: 'invalid_transition' };
        // An expired lease whose owner and token still match is recorded here as the owner's failed attempt.
        if (!ownsLease(current, lease)) return { ok: false, error: 'claim_conflict' };
        const updated = recordFailedAttempt(current, reason);
        await writeBoardTask(paths, updated);
        return { ok: true, task: updated };
      });
      return lock.ok ? lock.value : { ok: false, error: 'claim_conflict' };
    },

    async renew(taskId, lease) {
      assertTaskId(taskId);
      if (!await extendExpiredLease(paths, leaseMs, taskId, lease)) return { ok: false, error: 'claim_conflict' };
      return renewTaskClaim(taskId, lease.token, lease.worker, teamDeps(paths, leaseMs, lease.worker));
    },

    async release(taskId, lease) {
      assertTaskId(taskId);
      if (!await extendExpiredLease(paths, leaseMs, taskId, lease)) return { ok: false, error: 'claim_conflict' };
      return releaseTaskClaim(taskId, lease.token, lease.worker, teamDeps(paths, leaseMs, lease.worker));
    },

    async retry(taskId) {
      assertTaskId(taskId);
      const lock = await withBoardLock(claimLockPath(paths, taskId), async (): Promise<BoardRetryResult> => {
        const current = await readBoardTask(paths, taskId);
        if (!current) return { ok: false, error: 'task_not_found' };
        if (current.status !== 'blocked') return { ok: false, error: 'not_blocked', status: current.status };
        const metadata = { ...(current.metadata ?? {}) };
        delete metadata.failed_attempts;
        const updated: TeamTaskV2 = {
          ...current,
          status: 'pending',
          owner: undefined,
          claim: undefined,
          error: undefined,
          metadata,
          version: current.version + 1,
        };
        await writeBoardTask(paths, updated);
        return { ok: true, task: updated };
      });
      return lock.ok ? lock.value : { ok: false, error: 'claim_conflict' };
    },
  };
}
