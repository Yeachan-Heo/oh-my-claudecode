// src/team/merge-orchestrator.ts
//
// Auto-merge / auto-rebase orchestrator for v2 team runtime.
//
// Responsibilities:
//   - Watch each registered worker branch HEAD (commit watcher).
//   - On observed SHA change: drive auto-merge from a dedicated "merger" worktree
//     on a detached HEAD (mutex-serialised, with pre-flight reset). The merge commit
//     then moves the leader branch through the leader's own worktree (`merge --ff-only`),
//     so the leader's files and index follow the ref.
//   - On clean merge: fan-out auto-rebase to every other registered worker, with
//     the M1 existing-rebase short-circuit, sentinel pause/resume, and M4 dirty
//     audit on resolution.
//   - Persist last-observed SHAs for diagnostics and reconcile live tips on restart.
//   - On stop: drain pending merges within drainTimeoutMs and emit a teardown
//     audit row + leader-inbox audit message for any worker we couldn't merge.
//
// Hardening flags wired in:
//   M1: existing rebase short-circuit (gitdir-aware).
//   M3: refuse main/master leader branch.
//   M4: dirty-tree audit on rebase resolution.
//   M5: v2 gate via default-on runtime-v2 flag semantics.
//   M6: persisted SHA state + restart recovery.
//
// All git invocations go through `execFileSync` (sync) so vitest can mock the
// node:child_process module via `vi.mock(...)` without spawning real processes.
//
// ## Plan divergences
//
// The implementation diverges from the original design plan in three places.
// These are intentional and known; flagged here so future readers don't try to
// "fix" them by aligning with the plan:
//
//   1. Events are written to a dedicated `orchestrator-events.jsonl` log under
//      `.omc/state/team/{team}/`, NOT to the shared `events.jsonl` used by the
//      rest of the runtime. This keeps orchestrator-internal state isolated and
//      avoids interleaving with worker/leader event streams that have different
//      consumers and retention rules.
//
//   2. The leader inbox is written on conflict (merge or rebase), when the
//      leader cannot take a merge (blocked), when a worker still carries
//      commits undone on the leader (withdrawn), and on teardown (drain audit)
//      — NOT on every merge success. Successful merges are recorded in
//      `orchestrator-events.jsonl` and don't need to page the leader. This
//      keeps the leader inbox actionable instead of a noisy log.
//
//   3. `extendLeaderBootstrapPrompt` produces a directive that is appended to
//      the leader inbox file at startup; it is NOT injected into a leader-pane
//      spawn prompt because v2 has no leader-pane prompt hook. The v2 leader
//      runs in the parent Claude Code session and discovers the inbox via the
//      file path that gets written into the leader inbox itself.
//
//   4. Sentinel forgeability: `.hook-paused` is a plain file in the worktree
//      root that any process inside the worktree can create or remove. This is
//      a deliberate trade-off — workers and the orchestrator both need
//      synchronous, lock-free coordination, and the worktree is already a
//      trust boundary owned by the worker process. A worker that forges or
//      deletes the sentinel is already inside the trust boundary.

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { mkdir, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import { atomicWriteJson, ensureDirWithMode, validateResolvedPath } from './fs-utils.js';
import { safeRealpath } from '../lib/safe-realpath.js';
import { isRuntimeV2Enabled } from './runtime-flags.js';
import { sanitizeName } from './tmux-session.js';
import { teamOmcRoot } from './state-paths.js';
import { untrustedWorktreeGit, listTeamWorktrees, getWorktreePath, getBranchName } from './git-worktree.js';
import { checkMergeConflicts, mergeWorkerBranch, validateBranchName, configureHarnessMergeAttributes, removeHarnessMergeAttributes } from './merge-coordinator.js';
import { appendToInbox } from './worker-bootstrap.js';
import { INBOX_SECTION_DELIMITER, REBASE_RESOLVED_NOTICE } from './worker-inbox.js';
import { appendToLeaderInbox, ensureLeaderInbox } from './leader-inbox.js';
import {
  formatMergeConflictForLeader,
  formatRebaseConflictForWorker,
} from './conflict-mailbox.js';
import {
  isHookPaused,
  pauseHookViaSentinel,
  resumeHookViaSentinel,
} from './worker-commit-cadence.js';
import { keepsModeChangeOf, keepsRemovalOf } from './kept-removals.js';
import {
  carryingTipAt, loadCarriedCommits, loadCarryingTip, loadDroppedLeaderCommits, loadHeldWorkers, loadMergedTips, loadWithdrawnCommits, mergedTipRef, pinCarriedCommits,
  pinCarryingTip, pinDroppedLeaderCommits, pinHeldWorker, pinMergedTip, pinPendingMergedTip, pinWithdrawnCommits, unpinCarriedCommits, unpinHeldWorker,
  unpinMergedTip,
} from './merge-tip-refs.js';
import { leaderHasChangesOf, sameInPathsOf } from './restored-changes.js';
import { copiesLinesOf, keepsEditedLinesOf } from './copied-lines.js';
import {
  addsAnything, addsLinesOf, addsOnlyLinesOf, dropsLinesOf, editsPlaceOf, keepsAddedLinesOf, keepsLinesOf, keepsOpaqueFileOf, movesLinesOf, remerge, renamedAfterRestore, tookVersionOf,
} from './undone-change.js';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface OrchestratorConfig {
  teamName: string;
  repoRoot: string;
  leaderBranch: string;
  cwd: string;
  /** Polling interval for both the commit watcher and rebase resolver. Defaults to 1000ms. */
  pollIntervalMs?: number;
  /** Bound on `drainAndStop`. Defaults to 10000ms. */
  drainTimeoutMs?: number;
  /** Persistent owner generation; stale attempts must not tear down its services. */
  serviceGeneration?: number;
  serviceAttemptId?: string;
}

export interface OrchestratorHandle {
  /** Reconcile live tips, with an optional base from a worktree created by this startup. */
  registerWorker(workerName: string, freshWorktreeBaseSha?: string): Promise<void>;
  /** Stop tracking a worker. Idempotent. */
  unregisterWorker(workerName: string): Promise<void>;
  /**
   * Stop polling and reconcile every worker's live branch. Bounded by drainTimeoutMs.
   */
  /** `handOff`: the work moves to another owner, so unmerged work is not reported as left at shutdown. */
  drainAndStop(options?: { handOff?: boolean }): Promise<{ unmerged: Array<{ workerName: string; reason: string }> }>;
  /** Holds merges (polls) while the team state cannot be read. Registration and drain still run. */
  setPaused(paused: boolean): void;
  /** Run one poll cycle immediately (testing / debugging). */
  pollOnce(): Promise<void>;
  /** Inspect in-memory state (testing / debugging). */
  getState(): {
    workers: string[];
    lastShas: Record<string, string>;
    mergerWorktreePath: string;
  };
}

// ---------------------------------------------------------------------------
// Internal types & state
// ---------------------------------------------------------------------------

/**
 * What the leader was already told about a held worker: the base that was rewritten and the commit that looks undone.
 * `tipSha` is the worker tip at that time.
 */
interface HeldNotice {
  baseSha?: string;
  lookalikeSha?: string;
  tipSha?: string;
}

interface PersistedState {
  lastShas: Record<string, string>;
  /** Notices about held workers that the leader already has, by worker name. */
  heldNotices?: Record<string, HeldNotice>;
  service?: { generation: number; attemptId: string };
}

const OBJECT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEX_SHA = /^[0-9a-f]+$/;

const liveServiceOwners = new Map<string, { generation: number; attemptId: string }>();

interface WorkerEntry {
  workerName: string;
  workerBranch: string;
  workerWorktreePath: string;
  /** Most recent observation of the named branch. */
  lastObservedSha: string;
  /** The leader tip checked against the last observation. */
  lastCheckedLeaderSha?: string;
  /** Verified against live refs during this registration. */
  baseSha?: string;
  /** Upstream seen during our own rebase, which the worker did not contribute. */
  rebaseBaseSha?: string;
  rebase?: { originalSha: string; onto?: string };
  /** `${leaderSha}:${workerSha}` of the last leader-sync refusal reported to the leader inbox. */
  leaderBlockedKey?: string;
  /** Whether the leader was told this worker still carries commits undone on the leader. */
  withdrawnReported?: boolean;
  /** Leader tip remembered while this worker is held for undone work, for recovery onto it. */
  withdrawnBaseSha?: string;
  /** Base given at registration when it was no longer on the leader. Used only for the message, never to merge. */
  reportBaseSha?: string;
  /** Former base the leader was already told about after the leader was rewritten. */
  rewrittenBaseReported?: string;
  /** A worker commit that makes the same edit as an undone one, but between other lines. */
  lookalike?: Lookalike;
  /** Worker commit of the last lookalike reported to the leader. */
  lookalikeReported?: string;
  /**
   * Worker tip at the time the leader was told about the hold. Once the leader contains it, the leader accepted it by
   * hand and it becomes the base. It is dropped then: an accepted tip kept across restarts could release later work.
   */
  heldTipSha?: string;
  /** The last message about this held worker could not be written and is still owed to the leader. */
  noticeOwed?: boolean;
  consecutiveFailures: number;
}

interface Lookalike {
  workerCommit: string;
  undoneCommit: string;
}

interface WorkerTips {
  workerSha: string;
  leaderSha: string;
}

type PendingReason = 'worker-base-unknown' | 'rebase-in-progress' | 'merge-conflict' | 'leader-blocked' | 'drain-timeout';

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_DRAIN_TIMEOUT_MS = 10000;

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function mergerWorktreePathFor(repoRoot: string, teamName: string): string {
  return join(teamOmcRoot(repoRoot), 'team', sanitizeName(teamName), 'merger');
}

function persistedStatePath(repoRoot: string, teamName: string): string {
  return join(
    teamOmcRoot(repoRoot),
    'state',
    'team',
    sanitizeName(teamName),
    'auto-merge-state.json',
  );
}

function teardownAuditPath(repoRoot: string, teamName: string): string {
  return join(
    teamOmcRoot(repoRoot),
    'state',
    'team',
    sanitizeName(teamName),
    'teardown-audit.jsonl',
  );
}

function orchestratorEventLogPath(repoRoot: string, teamName: string): string {
  return join(
    teamOmcRoot(repoRoot),
    'state',
    'team',
    sanitizeName(teamName),
    'orchestrator-events.jsonl',
  );
}

// ---------------------------------------------------------------------------
// Guards (M3, M5)
// ---------------------------------------------------------------------------

function assertLeaderBranchAllowed(leaderBranch: string): void {
  const stripped = leaderBranch.replace(/^refs\/heads\//i, '').toLowerCase();
  if (stripped === 'main' || stripped === 'master') {
    throw new Error('auto-merge refuses main/master leader branch — use a feature branch');
  }
}

function assertRuntimeV2Gate(): void {
  if (!isRuntimeV2Enabled()) {
    throw new Error('auto-merge requires runtime v2 (OMC_RUNTIME_V2 is explicitly disabled).');
  }
}

// ---------------------------------------------------------------------------
// Event emission (orchestrator-local JSONL)
// ---------------------------------------------------------------------------

export type OrchestratorEventType =
  | 'commit_observed'
  | 'merge_attempted'
  | 'merge_succeeded'
  | 'merge_conflict'
  | 'leader_blocked'
  | 'worker_withdrawn'
  | 'worker_base_rewritten'
  | 'rebase_triggered'
  | 'rebase_skipped_in_progress'
  | 'rebase_succeeded'
  | 'rebase_conflict'
  | 'rebase_start_failed'
  | 'rebase_resolved'
  | 'restart_recovery';

interface OrchestratorEvent {
  ts: string;
  team: string;
  type: OrchestratorEventType;
  worker?: string;
  reason?: string;
  data?: Record<string, unknown>;
}

async function appendEvent(
  repoRoot: string,
  teamName: string,
  event: Omit<OrchestratorEvent, 'ts' | 'team'>,
): Promise<void> {
  const path = orchestratorEventLogPath(repoRoot, teamName);
  await mkdir(dirname(path), { recursive: true });
  const full: OrchestratorEvent = {
    ts: new Date().toISOString(),
    team: teamName,
    ...event,
  };
  await appendFile(path, `${JSON.stringify(full)}\n`, 'utf-8');
}

// ---------------------------------------------------------------------------
// Mutex (chained-Promise serialisation)
// ---------------------------------------------------------------------------

function createMutex(): <T>(fn: () => Promise<T>) => Promise<T> {
  let lock: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    // Swallow rejections in the chain so a failed merge doesn't poison the lock.
    lock = next.catch(() => undefined);
    return next as Promise<T>;
  };
}

// ---------------------------------------------------------------------------
// Git helpers (all sync; mockable via vi.mock('node:child_process'))
// ---------------------------------------------------------------------------

function gitOutput(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
    maxBuffer: PATCH_BUFFER_SIZE,
  }).trim();
}

// Patch ids compare changes rather than commit ids, so a rebased or cherry-picked
// copy of an undone commit is recognised. Force the diff format with command-line
// options so the user's Git configuration cannot change which commits match.
const PATCH_LOG_OPTIONS = [
  '--no-merges',
  '--root',
  '-p',
  '--binary',
  '--full-index',
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-show-signature',
  '--no-decorate',
  '--no-notes',
  '--no-relative',
  '--diff-algorithm=myers',
  '--no-indent-heuristic',
  '--inter-hunk-context=0',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--format=commit %H',
];
const PATCH_BUFFER_SIZE = 64 * 1024 * 1024;

interface PatchSet {
  byCommit: Map<string, string>;
  ids: Set<string>;
}

/** Commits with this patch id, newest first. */
function commitsWithPatch(patches: PatchSet, patchId: string): string[] {
  return Array.from(patches.byCommit).filter(([, id]) => id === patchId).map(([sha]) => sha);
}

// Context lines change when a rebase passes an edited neighbouring line. Context 0 keeps the id stable and is only
// used to find such copies. Context 3 decides everything that can release a worker.
function computePatchSet(cwd: string, include: string, exclude: string, contextLines: 0 | 3): PatchSet {
  return readPatchSet(cwd, [`--unified=${contextLines}`, include, `^${exclude}`]);
}

/** Runs Git with its standard output written to `output`, and standard input read from `input` when given. */
function gitToFile(cwd: string, args: string[], output: string, input?: string): void {
  const out = openSync(output, 'w');
  const inFd = input === undefined ? undefined : openSync(input, 'r');
  try {
    execFileSync('git', args, { cwd, stdio: [inFd ?? 'ignore', out, 'pipe'], windowsHide: true });
  } finally {
    closeSync(out);
    if (inFd !== undefined) closeSync(inFd);
  }
}

function readPatchSet(cwd: string, args: string[]): PatchSet {
  const byCommit = new Map<string, string>();
  const ids = new Set<string>();
  // A diff can outgrow any fixed buffer, so Git writes it to a file that patch-id reads from disk.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-patch-')));
  try {
    const diffPath = join(dir, 'diff.patch');
    const idsPath = join(dir, 'patch-ids.txt');
    gitToFile(cwd, ['log', ...PATCH_LOG_OPTIONS, ...args], diffPath);
    if (statSync(diffPath).size === 0) return { byCommit, ids };
    gitToFile(cwd, ['patch-id', '--stable'], idsPath, diffPath);
    for (const line of readFileSync(idsPath, 'utf-8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length !== 2 || !HEX_SHA.test(parts[0]!) || !HEX_SHA.test(parts[1]!)) {
        throw new Error('patch_id_parse_failed');
      }
      byCommit.set(parts[1]!, parts[0]!);
      ids.add(parts[0]!);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { byCommit, ids };
}

function gitRevParseHead(repoRoot: string, branch: string): string {
  const sha = gitOutput(repoRoot, 'rev-parse', `refs/heads/${branch}`);
  if (!sha) throw new Error(`Could not resolve branch ${branch}`);
  return sha;
}


function rebaseStateDir(worktreePath: string): string | undefined {
  const gitDir = gitOutput(worktreePath, 'rev-parse', '--absolute-git-dir');
  if (!gitDir) throw new Error('Could not resolve worktree Git directory');
  const mergeDir = join(gitDir, 'rebase-merge');
  if (statSync(mergeDir, { throwIfNoEntry: false })?.isDirectory()) return mergeDir;
  const applyDir = join(gitDir, 'rebase-apply');
  // git am uses the same directory with an applying marker.
  return statSync(join(applyDir, 'rebasing'), { throwIfNoEntry: false }) ? applyDir : undefined;
}

function isWorktreeRegistered(repoRoot: string, wtPath: string): boolean {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    // git lists canonical paths; compare resolved paths so symlinked state dirs match.
    const wanted = safeRealpath(wtPath);
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) {
        if (safeRealpath(line.slice('worktree '.length).trim()) === wanted) return true;
      }
    }
  } catch {
    // best-effort
  }
  return false;
}

// The merger never holds the leader branch. A branch checked out in two worktrees
// lets a merge move its ref without refreshing the leader's files and index, so
// the leader's next commit would revert the merged work. The merger stays on a
// detached HEAD; the merge commit reaches the leader through its own worktree.
function ensureMergerWorktree(repoRoot: string, mergerPath: string, leaderBranch: string): void {
  ensureDirWithMode(dirname(mergerPath));
  if (existsSync(mergerPath) && isWorktreeRegistered(repoRoot, mergerPath)) {
    // A merger left on the leader branch by an older build would move that ref.
    // Detaching moves no ref.
    let attached = true;
    try {
      gitOutput(mergerPath, 'symbolic-ref', '--quiet', 'HEAD');
    } catch {
      attached = false; // detached HEAD: symbolic-ref --quiet exits 1
    }
    if (attached) {
      try {
        execFileSync('git', ['checkout', '--force', '--detach'], {
          cwd: mergerPath,
          stdio: 'pipe',
          windowsHide: true,
        });
      } catch (err) {
        const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
        throw new Error(`Could not detach merger worktree ${mergerPath}: ${stderr || String(err)}`);
      }
    }
    return; // reuse
  }
  // --detach: the leader branch may already be checked out in the leader's worktree.
  execFileSync('git', ['worktree', 'add', '--force', '--detach', mergerPath, leaderBranch], {
    cwd: repoRoot,
    stdio: 'pipe',
    windowsHide: true,
  });
}

/** Merger checkouts, from this team or an older build's. They never take the leader's files. */
const MERGER_CHECKOUT = /[\\/]team[\\/][^\\/]+[\\/]merger$/;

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
function leaderWorktreePath(repoRoot: string, leaderBranch: string): string | undefined {
  const branchRef = `refs/heads/${leaderBranch}`;
  const checkouts = listCheckouts(repoRoot);
  for (const checkout of checkouts) {
    if (rebaseBranch(checkout.path) === branchRef) {
      throw new Error(`${leaderBranch} is being rebased in ${checkout.path}`);
    }
  }
  const holders = checkouts.filter((checkout) => checkout.branch === branchRef);
  if (holders.length === 0) return undefined;
  const root = safeRealpath(repoRoot);
  const own = holders.find((checkout) => safeRealpath(checkout.path) === root);
  if (own) return own.path;
  if (holders.length === 1) return holders[0].path;
  throw new Error(`${leaderBranch} is checked out in several worktrees: ${holders.map((h) => h.path).join(', ')}`);
}

/**
 * The leader's hooks directory as an absolute path, or undefined when the leader sets no core.hooksPath.
 * A relative core.hooksPath is relative to the worktree that runs the hook. The merger is a separate worktree
 * without the leader's untracked hook files, so the merge passes this path instead. The leader worktree also
 * resolves any symlink in that path. Refusals of the leader branch are left to advanceLeader.
 */
function leaderHooksPath(repoRoot: string, leaderBranch: string): string | undefined {
  let leaderWt: string | undefined;
  try {
    leaderWt = leaderWorktreePath(repoRoot, leaderBranch);
  } catch {
    return undefined;
  }
  const base = leaderWt ?? repoRoot;
  let configured: string;
  try {
    configured = execFileSync('git', ['config', '--type=path', '--get', 'core.hooksPath'], {
      cwd: base,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    }).trim();
  } catch (err) {
    // Exit status 1: the key is not set. Any other failure stops the merge rather than skipping the hooks.
    if ((err as { status?: number }).status === 1) return undefined;
    throw err;
  }
  if (!configured) return undefined;
  return isAbsolute(configured) ? configured : join(base, configured);
}

/** Outcome of moving the leader branch. Only `advanced` moves it. */
type LeaderAdvance =
  | { status: 'advanced'; recordSettled: boolean }
  | { status: 'moved' }
  | { status: 'blocked'; worktreePath?: string; detail: string };

function gitErrorText(err: unknown): string {
  const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
  return stderr || (err instanceof Error ? err.message : String(err));
}

/**
 * Move the leader branch from `leaderSha` to `mergeCommit`, or move nothing.
 * `moved`: the branch no longer points at `leaderSha` (it was reset or moved during the merge), or the
 * compare-and-swap lost a race. `blocked`: the leader cannot take the commit. With a leader worktree,
 * `merge --ff-only` refuses when local changes overlap the merge or when HEAD is not an ancestor of
 * `mergeCommit`; the leader branch is also blocked while it is being rebased or several worktrees hold it.
 * With a leader worktree, `merge --ff-only` also refreshes its files and index. Without one, the ref
 * moves alone through a compare-and-swap.
 */
function advanceLeader(
  repoRoot: string,
  leaderBranch: string,
  leaderSha: string,
  mergeCommit: string,
  record?: { tip: string; ref: string; oldTarget: string },
): LeaderAdvance {
  let leaderWt: string | undefined;
  try {
    leaderWt = leaderWorktreePath(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  // Read the ref again right before the update: a reset during the merge must not be carried forward.
  if (gitRevParseHead(repoRoot, leaderBranch) !== leaderSha) return { status: 'moved' };
  const recordAlreadySettled = record !== undefined && record.oldTarget === record.tip;
  try {
    if (leaderWt) {
      gitOutput(leaderWt, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--quiet', mergeCommit);
    } else if (record) {
      // Without a leader worktree the branch moves by a ref update, so move it and
      // settle the pending merged-tip record in one atomic ref transaction.
      execFileSync('git', ['update-ref', '--stdin'], {
        cwd: repoRoot,
        input: [
          `update refs/heads/${leaderBranch} ${mergeCommit} ${leaderSha}`,
          `update ${record.ref} ${record.tip} ${record.oldTarget}`,
          '',
        ].join('\n'),
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true,
      });
    } else {
      gitOutput(repoRoot, 'update-ref', '-m', 'omc auto-merge', `refs/heads/${leaderBranch}`, mergeCommit, leaderSha);
    }
  } catch (err) {
    if (!leaderWt) {
      // A failed transaction may have lost the compare-and-swap race; a failure
      // while the branch still points at `leaderSha` is a real Git failure.
      if (gitRevParseHead(repoRoot, leaderBranch) !== leaderSha) return { status: 'moved' };
      throw err;
    }
    return { status: 'blocked', worktreePath: leaderWt, detail: gitErrorText(err) };
  }
  return {
    status: 'advanced',
    recordSettled: recordAlreadySettled || (!leaderWt && record !== undefined),
  };
}

function formatLeaderBlockedMessage(input: {
  workerName: string;
  workerBranch: string;
  leaderBranch: string;
  worktreePath?: string;
  detail: string;
}): string {
  const where = input.worktreePath
    ? `your worktree at \`${input.worktreePath}\` refused the update`
    : 'the leader branch could not take the update';
  return [
    `## Auto-merge waiting: ${input.workerName} is not in your branch yet`,
    '',
    `\`${input.workerBranch}\` is ready to merge into \`${input.leaderBranch}\`, but ${where}:`,
    '',
    '```',
    input.detail,
    '```',
    '',
    'Nothing was changed. The merge is retried with a growing delay and lands once the blocker is gone.',
  ].join('\n');
}

function formatWorkerWithdrawnMessage(input: {
  workerName: string;
  workerBranch: string;
  leaderBranch: string;
}): string {
  return [
    `## Auto-merge held: ${input.workerName} still contains commits undone on the leader`,
    '',
    `\`${input.workerBranch}\` still contains commits or changes that were merged into or committed on \`${input.leaderBranch}\` and then undone on the leader.`,
    'New commits on this branch are not being merged while it still contains them.',
    '',
    'To resolve it, either:',
    `- restore the undone commits on \`${input.leaderBranch}\` (a cherry-pick or rebased copy with a new id counts), or`,
    `- move ${input.workerName}'s own newer commits onto the current \`${input.leaderBranch}\` without the undone commits:`,
    `  \`git rebase --onto ${input.leaderBranch} <last undone commit>\``,
    `  A plain \`git rebase\` onto \`${input.leaderBranch}\` copies the undone commits to new ids and keeps this worker held.`,
    `- if a commit on \`${input.workerBranch}\` combines dropped leader work with its own changes (for example after \`git reset --soft\`), remove the dropped work from that branch before merging.`,
    '',
    `To get the undone change back through ${input.workerName} on purpose, restore it on \`${input.leaderBranch}\`; merging then resumes without dropping it from the worker branch.`,
    '',
    'Merging resumes for this worker once the undone work is restored on the leader or its branch no longer contains it.',
  ].join('\n');
}

function formatWorkerBaseRewrittenMessage(input: {
  workerName: string;
  workerBranch: string;
  leaderBranch: string;
  /** Newest former leader commit the worker branch still contains, if any. */
  staleBaseSha?: string;
}): string {
  const steps = [
    ...(input.staleBaseSha
      ? [`In the worker's worktree, run \`git rebase --onto ${input.leaderBranch} ${input.staleBaseSha} ${input.workerBranch}\`. It keeps only the commits made after the old leader commit. A plain \`git rebase\` can copy commits the leader dropped.`]
      : ['Remove commits the leader dropped on purpose from the worker branch, if it has any.']),
    `Check \`git log ${input.leaderBranch}..${input.workerBranch}\`: it must not list commits dropped from \`${input.leaderBranch}\` on purpose.`,
    `In the leader's worktree, run \`git merge ${input.workerBranch}\`. Automatic merging of ${input.workerName} resumes after that; until then the worker should not commit.`,
  ];
  return [
    `## Auto-merge held: ${input.workerName} is based on a commit the leader no longer has`,
    '',
    `\`${input.leaderBranch}\` was rewritten (rebase, amend or reset), so it no longer has some commits that the work of ${input.workerName} is based on.`,
    `Commits on \`${input.workerBranch}\` are not merged automatically, because that could bring back work the leader dropped.`,
    '',
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    `If \`${input.leaderBranch}\` lost those commits by mistake, bring the original commits back there instead (a merge, or a reset only if the branch has no newer commits; not a cherry-pick).`,
  ].join('\n');
}

function formatWorkerLookalikeMessage(input: {
  workerName: string;
  workerBranch: string;
  leaderBranch: string;
  lookalike: Lookalike;
}): string {
  return [
    `## Auto-merge held: ${input.workerName} may carry work that was undone on the leader`,
    '',
    `Commit ${input.lookalike.workerCommit} on \`${input.workerBranch}\` makes the same edit as ${input.lookalike.undoneCommit}, which was merged and then undone on \`${input.leaderBranch}\`. The lines around it differ, so it can be a rebased copy or a separate change.`,
    '',
    `1. If it is an unwanted copy, remove that commit from \`${input.workerBranch}\`. Keep it if it is a separate change or the edit is wanted again.`,
    `2. Check \`git log ${input.leaderBranch}..${input.workerBranch}\`: it must not list other commits dropped from \`${input.leaderBranch}\` on purpose.`,
    `3. If ${input.workerName} is still not merged, run \`git merge ${input.workerBranch}\` in the leader's worktree. Automatic merging resumes after that.`,
  ].join('\n');
}

function fetchLeaderBranch(worktreePath: string, leaderBranch: string): void {
  try {
    gitOutput(worktreePath, 'fetch', '--no-tags', 'origin', leaderBranch);
  } catch {
    // Offline repositories can still merge and rebase against local refs.
  }
}

// Every unmerged status `git status --porcelain` can report, including
// modify/delete (UD, DU) and add conflicts (AU, UA).
const UNMERGED_STATUS = /^(?:DD|AU|UD|UA|DU|AA|UU) /;

function parseUUFiles(porcelainOutput: string): string[] {
  const files: string[] = [];
  for (const line of porcelainOutput.split('\n')) {
    if (UNMERGED_STATUS.test(line)) {
      files.push(line.slice(3).trim());
    }
  }
  return files;
}

// ---------------------------------------------------------------------------
// startMergeOrchestrator
// ---------------------------------------------------------------------------

export async function startMergeOrchestrator(
  config: OrchestratorConfig,
): Promise<OrchestratorHandle> {
  assertRuntimeV2Gate();
  assertLeaderBranchAllowed(config.leaderBranch);
  // Refuse leader branch names that could be misread as flags by git
  // (e.g. `--upload-pack=evil`, `-e/payload`).
  validateBranchName(config.leaderBranch);

  const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const drainTimeoutMs = config.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const mergerPath = mergerWorktreePathFor(config.repoRoot, config.teamName);
  const leaderBranchName = config.leaderBranch.replace(/^refs\/heads\//, '');

  // Validate paths stay under the shared OMC team root (defence-in-depth).
  // mergerPath lives under teamOmcRoot(...)/team, which in a .omc-workspace
  // layout is ABOVE repoRoot — validating against repoRoot would false-positive.
  validateResolvedPath(mergerPath, join(teamOmcRoot(config.repoRoot), 'team'));

  // Bootstrap merger worktree + leader inbox.
  ensureMergerWorktree(config.repoRoot, mergerPath, leaderBranchName);
  await ensureLeaderInbox(config.teamName, config.cwd);

  // Merged tips are recorded only as private refs; settle and load them before taking service ownership.
  const mergedTips = new Set<string>(loadMergedTips(config.repoRoot, config.teamName, leaderBranchName));
  // Their tip is in the leader again, so mergedTips no longer shows that the leader withdrew them.
  const withdrawnCommits = new Set<string>(loadWithdrawnCommits(config.repoRoot, config.teamName));
  // Dropped leader commits recorded when a worker was held for carrying them, so the hold outlives the leader reflog.
  const recordedDroppedCommits = new Set<string>(loadDroppedLeaderCommits(config.repoRoot, config.teamName));
  // The recorded dropped commits that each held worker branch had, so the hold outlives the worker reflog.
  const carriedByBranch = loadCarriedCommits(config.repoRoot, config.teamName);
  // Workers held for withdrawn work until they are released, by sanitized name, and whether that is saved as a ref.
  const heldWorkers = new Map<string, boolean>(loadHeldWorkers(config.repoRoot, config.teamName).map((name) => [name, true]));
  const persistedPath = persistedStatePath(config.repoRoot, config.teamName);
  const service = config.serviceGeneration === undefined || config.serviceAttemptId === undefined
    ? undefined : { generation: config.serviceGeneration, attemptId: config.serviceAttemptId };
  const live = liveServiceOwners.get(config.teamName);
  if (service && live && (live.generation > service.generation || (live.generation === service.generation && live.attemptId !== service.attemptId))) {
    throw new Error('auto_merge_service_owned_by_live_generation');
  }
  if (service) liveServiceOwners.set(config.teamName, service);
  const ownsService = (): boolean => !service || liveServiceOwners.get(config.teamName)?.generation === service.generation
    && liveServiceOwners.get(config.teamName)?.attemptId === service.attemptId;

  const workers = new Map<string, WorkerEntry>();
  const mutex = createMutex();
  let stopped = false;
  let polling = false;
  let paused = false;

  // Notices of the previous owner for workers that have not registered here yet. Registration saves the state, so they
  // must stay in it until their own worker takes them over.
  const savedNotices = new Map<string, HeldNotice>();
  try {
    const { heldNotices } = JSON.parse(readFileSync(persistedPath, 'utf-8')) as PersistedState;
    for (const [name, notice] of Object.entries(heldNotices ?? {})) {
      if (notice && typeof notice === 'object') savedNotices.set(name, notice);
    }
  } catch {
    // Without readable state a notice can repeat, which is better than losing it.
  }

  function persistState(): void {
    const heldNotices: Record<string, HeldNotice> = Object.fromEntries(savedNotices);
    for (const worker of workers.values()) {
      const { rewrittenBaseReported: baseSha, lookalikeReported: lookalikeSha, heldTipSha: tipSha } = worker;
      if (baseSha || lookalikeSha || tipSha) heldNotices[worker.workerName] = { baseSha, lookalikeSha, tipSha };
    }
    const payload: PersistedState = {
      lastShas: Object.fromEntries(
        Array.from(workers.values()).map((w) => [w.workerName, w.lastObservedSha]),
      ),
      ...(Object.keys(heldNotices).length > 0 ? { heldNotices } : {}),
      ...(service ? { service } : {}),
    };
    try {
      atomicWriteJson(persistedPath, payload);
    } catch {
      // Observations on disk are diagnostic. A write failure cannot change eligibility.
    }
  }

  function logEvent(event: Omit<OrchestratorEvent, 'ts' | 'team'>): Promise<void> {
    return appendEvent(config.repoRoot, config.teamName, event).catch(() => undefined);
  }

  /** Writes a message about a held worker. A failed write is owed, so the next poll tries again. */
  async function tellLeader(entry: WorkerEntry, message: string): Promise<boolean> {
    try {
      await appendToLeaderInbox(config.teamName, message, config.cwd);
      entry.consecutiveFailures = 0;
      return true;
    } catch {
      entry.noticeOwed = true;
      entry.consecutiveFailures += 1; // back off while the inbox cannot be written
      return false;
    }
  }

  /** Tells the leader once why a worker without a usable base is not merged. */
  async function reportUnknownBase(entry: WorkerEntry, tips: WorkerTips): Promise<void> {
    entry.noticeOwed = false;
    const { lookalike } = entry;
    const baseSha = entry.baseSha ?? entry.reportBaseSha;
    if (lookalike) {
      if (entry.lookalikeReported === lookalike.workerCommit) return;
      const told = await tellLeader(entry, formatWorkerLookalikeMessage({
        workerName: entry.workerName,
        workerBranch: entry.workerBranch,
        leaderBranch: config.leaderBranch,
        lookalike,
      }));
      if (!told) return;
      entry.lookalikeReported = lookalike.workerCommit;
      // Both messages end in the same manual merge, so removing the copy must not send the other one.
      entry.rewrittenBaseReported = baseSha;
      await logEvent({ type: 'worker_withdrawn', worker: entry.workerName, reason: 'same_edit_other_context' });
      persistState();
      return;
    }
    if (baseSha && entry.rewrittenBaseReported === baseSha) return;
    let staleBaseSha: string | undefined;
    try {
      // A tip that was merged before has nothing new, also when the leader now has it only as a copy.
      if (Array.from(mergedTips).some((tip) => isAncestor(tips.workerSha, tip))) return;
      staleBaseSha = formerLeaderCommit(tips) ?? droppedLeaderCommit(tips);
      if (!staleBaseSha && (!baseSha || isAncestor(baseSha, tips.leaderSha))) return;
    } catch {
      // Git could not tell; the message is owed until a later check can.
      entry.noticeOwed = true;
      entry.consecutiveFailures += 1;
      return;
    }
    // The branch still ends at a former leader commit: there is no worker commit to hold yet.
    if (staleBaseSha === tips.workerSha) return;
    const reported = baseSha ?? staleBaseSha;
    if (entry.rewrittenBaseReported === reported) return;
    const told = await tellLeader(entry, formatWorkerBaseRewrittenMessage({
      workerName: entry.workerName,
      workerBranch: entry.workerBranch,
      leaderBranch: config.leaderBranch,
      staleBaseSha,
    }));
    if (!told) return;
    entry.rewrittenBaseReported = reported;
    await logEvent({ type: 'worker_base_rewritten', worker: entry.workerName });
    persistState();
  }

  /** Keeps the dropped leader commits that a held worker has, so the hold outlasts the leader's reflog. False if Git refused: that is owed. */
  function recordCarriedCommits(entry: WorkerEntry, commits: string[], { workerSha, leaderSha }: WorkerTips): boolean {
    const hadCommits = carriedByBranch.get(entry.workerBranch) ?? new Set<string>();
    const carriedDropped = commits.filter((sha) => !recordedDroppedCommits.has(sha) || !hadCommits.has(sha));
    if (carriedDropped.length > 0) {
      try {
        pinDroppedLeaderCommits(config.repoRoot, config.teamName, carriedDropped);
        for (const sha of carriedDropped) recordedDroppedCommits.add(sha);
        pinCarriedCommits(config.repoRoot, config.teamName, entry.workerBranch, carriedDropped);
        carriedByBranch.set(entry.workerBranch, new Set([...hadCommits, ...carriedDropped]));
      } catch {
        entry.noticeOwed = true; // the next poll records the evidence, although nothing moved
        return false;
      }
    }
    try {
      // After a rewrite, only the history of the tip before leads from a dropped line to an edited one, so the record has both.
      if (commits.length > 0) {
        const saved = loadCarryingTip(config.repoRoot, config.teamName, entry.workerBranch);
        const tip = carryingTipAt(config.repoRoot, saved, workerSha, leaderSha);
        if (tip !== saved) pinCarryingTip(config.repoRoot, config.teamName, entry.workerBranch, tip);
      }
    } catch {
      entry.noticeOwed = true;
      return false;
    }
    return true;
  }

  /**
   * Forgets the dropped commits that a worker was held for: all of them once its work is in the leader. Before that, those whose change
   * the leader has again stay: the merge can still fail, and the leader can drop the change once more. One that only takes something out or changes a mode
   * stays while the worker keeps a part of that against the merge base. A commit that Git has pruned can no longer be compared.
   */
  function releaseCarriedCommits(entry: WorkerEntry, tips?: WorkerTips): void {
    const hadCommits = Array.from(carriedByBranch.get(entry.workerBranch) ?? []);
    const keepsPart = (sha: string, { workerSha, leaderSha }: WorkerTips): boolean => {
      const saved = loadCarryingTip(config.repoRoot, config.teamName, entry.workerBranch);
      const bases = mergeBases(workerSha, leaderSha);
      if (saved === undefined || bases.length === 0) return false;
      const tip = carryingTipAt(config.repoRoot, saved, workerSha, leaderSha);
      return keepsRemovalOf(config.repoRoot, sha, tip, bases, bases[0]!) || keepsModeChangeOf(config.repoRoot, sha, tip, bases, bases[0]!);
    };
    const released = hadCommits.filter((sha) => tips === undefined || isMissingObject(sha) || isDroppedLeaderCommit(sha, tips.leaderSha)
      || (!addsAnything(config.repoRoot, sha) && !keepsPart(sha, tips)));
    if (released.length === 0) return;
    const kept = hadCommits.filter((sha) => !released.includes(sha));
    if (kept.length > 0) carriedByBranch.set(entry.workerBranch, new Set(kept));
    else carriedByBranch.delete(entry.workerBranch);
    unpinCarriedCommits(config.repoRoot, config.teamName, entry.workerBranch, released, kept.length === 0);
  }

  async function applyWithdrawnStatus(
    entry: WorkerEntry,
    status: 'integrated' | 'inherited' | 'withdrawn' | 'eligible' | 'unknown',
    tips: WorkerTips,
  ): Promise<void> {
    if (status !== 'unknown') {
      const changed = entry.rewrittenBaseReported !== undefined || entry.lookalikeReported !== undefined
        || entry.heldTipSha !== undefined;
      if (entry.noticeOwed && status !== 'withdrawn') entry.consecutiveFailures = 0;
      entry.rewrittenBaseReported = undefined;
      entry.lookalikeReported = undefined;
      entry.heldTipSha = undefined;
      entry.noticeOwed = false;
      if (changed) persistState();
    }
    if (status !== 'withdrawn') {
      entry.withdrawnReported = false;
      entry.withdrawnBaseSha = undefined;
      if (status !== 'unknown' && heldWorkers.delete(sanitizeName(entry.workerName))) {
        unpinHeldWorker(config.repoRoot, config.teamName, entry.workerName);
      }
      if (status !== 'unknown') releaseCarriedCommits(entry, status === 'integrated' ? undefined : tips);
      if (status === 'unknown') {
        // The leader may be merging the tip it was told about while the worker commits more, so keep that tip
        // unless the worker rewrote its branch.
        const told = entry.rewrittenBaseReported !== undefined || entry.lookalikeReported !== undefined;
        if (!told || !entry.heldTipSha || !isAncestor(entry.heldTipSha, tips.workerSha)) {
          const changed = entry.heldTipSha !== tips.workerSha;
          entry.heldTipSha = tips.workerSha;
          if (changed) persistState();
        }
        // The worker's base can be one that both still have. Without this record it would count again once the reflog has expired.
        const recorded = recordCarriedCommits(entry, droppedCommitsToRecord(entry.workerBranch, tips), tips);
        await reportUnknownBase(entry, tips);
        if (!recorded) entry.noticeOwed = true; // the message does not settle the evidence
      }
      return;
    }
    entry.withdrawnBaseSha = tips.leaderSha;
    const heldName = sanitizeName(entry.workerName);
    if (!heldWorkers.get(heldName)) {
      const saved = pinHeldWorker(config.repoRoot, config.teamName, entry.workerName, tips.workerSha);
      heldWorkers.set(heldName, saved);
      if (!saved) entry.noticeOwed = true; // the next poll checks the worker again, although nothing moved
    }
    recordCarriedCommits(entry, droppedCommitsToRecord(entry.workerBranch, tips), tips);
    if (entry.withdrawnReported) return;
    const told = await tellLeader(entry, formatWorkerWithdrawnMessage({
      workerName: entry.workerName,
      workerBranch: entry.workerBranch,
      leaderBranch: config.leaderBranch,
    }));
    if (!told) return;
    entry.withdrawnReported = true;
    await logEvent({ type: 'worker_withdrawn', worker: entry.workerName });
  }

  function isCurrentWorker(entry: WorkerEntry): boolean {
    return ownsService() && workers.get(entry.workerName) === entry;
  }

  function canProcess(entry: WorkerEntry, deadline?: number): boolean {
    return isCurrentWorker(entry) && (deadline === undefined ? !stopped : Date.now() < deadline);
  }

  /**
   * Adopts a rebase that Git has paused in a worker worktree and this process did not start: one left across a
   * hand-off, or one the worker started itself. Its resolution then sets the base as for a rebase this process
   * started. `onto` counts only when it is an ancestor of the leader, because the worker's Git state is not trusted.
   */
  function adoptRebase(entry: WorkerEntry, rebaseDir: string): void {
    if (entry.rebase) return;
    let originalSha = entry.lastObservedSha;
    let onto: string | undefined;
    try {
      originalSha = readFileSync(join(rebaseDir, 'orig-head'), 'utf-8').trim() || originalSha;
      const candidate = readFileSync(join(rebaseDir, 'onto'), 'utf-8').trim();
      if (candidate && isAncestor(candidate, gitRevParseHead(config.repoRoot, leaderBranchName))) onto = candidate;
    } catch {
      // Without Git's files the rebase still resolves; its base stays unknown.
    }
    entry.rebase = { originalSha, onto };
  }

  function isAncestor(ancestor: string, descendant: string): boolean {
    try {
      gitOutput(config.repoRoot, 'merge-base', '--is-ancestor', '--', ancestor, descendant);
      return true;
    } catch (err) {
      if ((err as { status?: number }).status === 1) return false;
      throw err;
    }
  }

  function readTips(entry: WorkerEntry): WorkerTips {
    return {
      workerSha: gitRevParseHead(config.repoRoot, entry.workerBranch),
      leaderSha: gitRevParseHead(config.repoRoot, leaderBranchName),
    };
  }

  function tipsMatch(entry: WorkerEntry, tips: WorkerTips): boolean {
    const current = readTips(entry);
    return current.workerSha === tips.workerSha && current.leaderSha === tips.leaderSha;
  }

  function observeTip(entry: WorkerEntry, workerSha: string): boolean {
    if (entry.lastObservedSha === workerSha) return false;
    entry.lastObservedSha = workerSha;
    entry.lastCheckedLeaderSha = undefined;
    persistState();
    return true;
  }

  function isMissingObject(sha: string): boolean {
    return execFileSync('git', ['cat-file', '--batch-check'], {
      cwd: config.repoRoot,
      input: sha + '\n',
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    }).trim() === sha + ' missing';
  }

  function isInheritedTip(entry: WorkerEntry, workerSha: string): boolean {
    const inheritedSha = entry.rebaseBaseSha;
    if (!inheritedSha) return false;
    try {
      return isAncestor(workerSha, inheritedSha);
    } catch (err) {
      // A reset to a newly verified base can leave the previous rebase target unreachable.
      if (!isMissingObject(inheritedSha)) throw err;
      entry.rebaseBaseSha = undefined;
      if (entry.baseSha === inheritedSha) entry.baseSha = undefined;
      return false;
    }
  }

  function mergeBases(tip: string, other: string): string[] {
    try {
      return gitOutput(config.repoRoot, 'merge-base', '--all', '--', tip, other)
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => OBJECT_SHA.test(line));
    } catch (err) {
      if ((err as { status?: number }).status === 1) return [];
      throw err;
    }
  }

  /**
   * The newest commit the leader branch no longer has but the worker still contains, from the leader's reflog.
   * Undefined when Git finds none or more than one.
   */
  function formerLeaderCommit(tips: WorkerTips): string | undefined {
    try {
      const sha = gitOutput(config.repoRoot, 'merge-base', '--fork-point', `refs/heads/${leaderBranchName}`, tips.workerSha);
      return isAncestor(sha, tips.leaderSha) ? undefined : sha;
    } catch (err) {
      if ((err as { status?: number }).status === 1) return undefined;
      throw err;
    }
  }

  /**
   * The commits the leader branch no longer has but the worker still contains, from the leader's reflog and the records
   * kept for held workers, without those that another one contains. --fork-point alone finds only the newest shared commit, which is the leader's tip once
   * the worker merged the leader again.
   */
  function formerLeaderTips(tips: WorkerTips): string[] {
    const shas = (...args: string[]): string[] => gitOutput(config.repoRoot, ...args).split('\n').filter((sha) => OBJECT_SHA.test(sha));
    const outside = new Set(shas('rev-list', tips.workerSha, `^${tips.leaderSha}`));
    const former = new Set(shas('log', '-g', '--format=%H', `refs/heads/${leaderBranchName}`, '--').filter((sha) => outside.has(sha)));
    for (const sha of recordedDroppedCommits) if (outside.has(sha)) former.add(sha);
    const forkPoint = formerLeaderCommit(tips);
    if (forkPoint) former.add(forkPoint);
    return former.size > 1 ? shas('merge-base', '--independent', ...former) : Array.from(former);
  }

  /** A dropped leader commit whose changes the worker would bring back. */
  function droppedLeaderCommit(tips: WorkerTips): string | undefined {
    return formerLeaderTips(tips).find((tip) => bringsBack(tip, tips));
  }

  /**
   * The dropped leader commits to record for a held worker: all of them, because it can take out the work of one and keep that of another.
   * With each tip go the commits below it that the worker kept. A squash takes the tip out of its history, and the tip alone can be a removal.
   */
  function droppedCommitsToRecord(workerBranch: string, tips: WorkerTips): string[] {
    return Array.from(new Set([
      ...formerLeaderTips(tips).flatMap((tip) => {
        const kept = Array.from(broughtBack(tip, tips));
        return kept.length > 0 ? [tip, ...kept] : [];
      }),
      ...carriedDroppedLeaderCommits(workerBranch, tips),
    ]));
  }

  /** Whether the worker would bring back changes of this dropped leader commit, judged from file contents. */
  function bringsBack(tip: string, tips: WorkerTips): boolean {
    return !broughtBack(tip, tips).next().done;
  }

  /** The commits up to this dropped one whose changes the worker would bring back; only `tip` where they cannot be told apart. */
  function* broughtBack(tip: string, tips: WorkerTips): Generator<string, void> {
    const { workerSha, leaderSha } = tips;
    const { repoRoot } = config;
    const bases = mergeBases(tip, leaderSha);
    if (bases.length === 0) return yield tip;
    const missing = gitOutput(repoRoot, 'rev-list', '--parents', tip, `^${leaderSha}`).split('\n').filter(Boolean)
      .map((line) => line.split(' ') as [string, string?])
      .filter(([sha, parent]) => !parent || !leaderHasChangesOf(repoRoot, sha, [parent], leaderSha));
    const workerBases = mergeBases(workerSha, leaderSha);
    // The worker can have kept what one commit changed although a later one undid it, which the result does not show.
    const keepsUndone = (sha: string, parent: string): boolean => {
      const renamed = renamedAfterRestore(repoRoot, sha, tip, workerSha);
      return editsPlaceOf(repoRoot, sha, tip, leaderSha, workerSha)
        || (remerge(repoRoot, sha, parent, leaderSha) === 'same' && remerge(repoRoot, sha, parent, workerSha, renamed) === 'altered')
        || workerBases.some((base) => dropsLinesOf(repoRoot, sha, base, leaderSha, workerSha, renamed)
          || keepsLinesOf(repoRoot, sha, base, leaderSha, workerSha) || copiesLinesOf(repoRoot, sha, base, leaderSha, workerSha));
    };
    if (leaderHasChangesOf(repoRoot, tip, bases, leaderSha)) {
      // The leader has the result again. Text that one of these commits added and a later one removed is not in that
      // result, so a worker that kept a part of it or moved it to another file would bring it back, unless the leader
      // took both again.
      const copies = patchSetNotIn(leaderSha, tip).ids;
      const patches = patchSetNotIn(tip, leaderSha).byCommit;
      for (const [sha, parent] of missing) {
        if (parent && !copies.has(patches.get(sha) ?? '')
          && ((movesLinesOf(repoRoot, sha, leaderSha, workerSha)
            // Where the leader renamed the file, lines that the worker shares with it look new. A merge adds none of them.
            && (workerBases.length === 0 || workerBases.some((base) => movesLinesOf(repoRoot, sha, base, workerSha))))
            || keepsUndone(sha, parent))) yield sha;
      }
      return;
    }
    if (missing.some(([, parent]) => !parent)) return yield tip;
    // The worker can have taken the commits out together, where one of them alone would conflict.
    // Or it merged the leader again and took the leader's version where the two conflicted. Without such a merge, a conflict shows an edit.
    const tookOut = (base: string): boolean => remerge(repoRoot, tip, base, workerSha) === 'same';
    const dropped = missing.map(([sha]) => sha);
    if ((bases.every(tookOut)
      || (workerBases.some((base) => !isAncestor(base, tip)) && workerBases.every((base) => tookVersionOf(repoRoot, dropped, tip, base, workerSha))))
      && !workerBases.some((base) => addsOnlyLinesOf(repoRoot, dropped, base, workerSha)
        || dropped.some((sha) => movesLinesOf(repoRoot, sha, base, workerSha)))
      && !missing.some(([sha, parent]) => keepsUndone(sha, parent!))) return;
    for (const [sha, parent] of missing) {
      // Where the worker's files are the leader's, a merge changes nothing; only moved lines could still come back.
      if (sameInPathsOf(repoRoot, parent!, sha, leaderSha, workerSha)
        ? addsLinesOf(repoRoot, [sha], leaderSha, workerSha)
        : stillInWorker([sha], tips)) yield sha;
    }
  }

  /** True when the leader lacks the change of a commit that is not reachable from it. */
  function lacksLeaderCommitChange(sha: string, leaderSha: string): boolean {
    let parent: string;
    try {
      parent = gitOutput(config.repoRoot, 'rev-parse', '--verify', '--quiet', `${sha}^`).trim();
    } catch (err) {
      if ((err as { status?: number }).status === 1 || isMissingObject(sha)) return false;
      throw err;
    }
    if (!OBJECT_SHA.test(parent)) return false;
    return remerge(config.repoRoot, parent, sha, leaderSha) !== 'same';
  }

  /**
   * True when a recorded dropped leader commit's change is still missing from the leader. The commit can be reachable
   * again without its change, for example when the leader merged a branch with the commit followed by its revert.
   */
  function isDroppedLeaderCommit(sha: string, leaderSha: string): boolean {
    return OBJECT_SHA.test(sha) && sha !== leaderSha && lacksLeaderCommitChange(sha, leaderSha);
  }

  /**
   * Reflog tips the leader does not contain. One `rev-list` call checks every tip, rather than one
   * `merge-base --is-ancestor` process per tip. Missing objects are filtered out first so a pruned tip cannot fail
   * the batch.
   */
  function unreachableLeaderTips(tips: string[], leaderSha: string): Set<string> {
    if (tips.length === 0) return new Set<string>();
    const checked = execFileSync('git', ['cat-file', '--batch-check'], {
      cwd: config.repoRoot,
      input: `${tips.join('\n')}\n`,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      maxBuffer: PATCH_BUFFER_SIZE,
    });
    const existing = new Set<string>();
    for (const line of checked.split('\n')) {
      const [sha, type] = line.trim().split(/\s+/);
      if (sha && type === 'commit' && OBJECT_SHA.test(sha)) existing.add(sha);
    }
    const commits = tips.filter((sha) => existing.has(sha));
    if (commits.length === 0) return new Set<string>();
    const out = execFileSync('git', ['rev-list', '--no-walk', '--stdin', '--not', leaderSha], {
      cwd: config.repoRoot,
      input: `${commits.join('\n')}\n`,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      maxBuffer: PATCH_BUFFER_SIZE,
    });
    return new Set(out.split('\n').map((line) => line.trim()).filter((line) => OBJECT_SHA.test(line)));
  }

  /**
   * Commits that were leader tips in its reflog and are no longer reachable from the leader branch, whose change the
   * leader no longer has. The worker can carry such a change under a new commit id, for example after
   * `git reset --soft <old base>` or a forced rebase.
   */
  function droppedLeaderCommits(leaderSha: string): string[] {
    // A failed read is not an empty reflog: an empty list would let dropped work come back, so the error propagates.
    const reflog = execFileSync('git', ['reflog', 'show', '--format=%H', `refs/heads/${leaderBranchName}`], {
      cwd: config.repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      maxBuffer: PATCH_BUFFER_SIZE,
    }).trim();
    const key = `${leaderSha}\n${reflog}`;
    if (droppedLeaderCache?.key === key) return droppedLeaderCache.commits;
    const candidates: string[] = [];
    const seen = new Set<string>();
    for (const line of reflog.split('\n')) {
      const sha = line.trim();
      if (!OBJECT_SHA.test(sha) || sha === leaderSha || seen.has(sha)) continue;
      seen.add(sha);
      candidates.push(sha);
    }
    const unreachable = unreachableLeaderTips(candidates, leaderSha);
    const commits: string[] = [];
    for (const sha of candidates) {
      if (!unreachable.has(sha) || !lacksLeaderCommitChange(sha, leaderSha)) continue;
      commits.push(sha);
    }
    droppedLeaderCache = { key, commits };
    return commits;
  }

  /** Dropped leader commits from the reflog and from the records kept when a worker was held for carrying them. */
  function droppedLeaderEvidence(leaderSha: string): string[] {
    const commits = new Set(droppedLeaderCommits(leaderSha));
    for (const sha of recordedDroppedCommits) {
      if (!commits.has(sha) && isDroppedLeaderCommit(sha, leaderSha)) commits.add(sha);
    }
    return Array.from(commits);
  }

  /**
   * True when the leader took a dropped change back and removed it later, and the worker added it again on top of that.
   * A commit of the worker that has the change, or adds lines of it, without that history still carries it from before.
   */
  function addedAgainAfterRemoval(sha: string, bases: string[], { workerSha, leaderSha }: WorkerTips): boolean {
    const hasChange = (commit: string): boolean => remerge(config.repoRoot, `${sha}^`, sha, commit) === 'same';
    const list = (...args: string[]): string[] => gitOutput(config.repoRoot, 'rev-list', ...args).split('\n').filter((line) => OBJECT_SHA.test(line));
    const paths = gitOutput(config.repoRoot, 'diff-tree', '-r', '-z', '--name-only', '--no-commit-id', '--no-renames', `${sha}^`, sha)
      .split('\0').filter(Boolean).map((path) => `:(top,literal)${path}`);
    return bases.every((base) => {
      // Without --full-history, Git leaves out a branch that had the change and its revert.
      const restored = list('--full-history', base, `^${sha}^`, '--', ...paths).find(hasChange);
      if (!restored) return false;
      const later = new Set(list('--ancestry-path', `${restored}..${workerSha}`));
      const addsLines = new Set(list('--min-parents=1', '--max-parents=1', workerSha, `^${leaderSha}`)
        .filter((commit) => !later.has(commit) && addsLinesOf(config.repoRoot, [sha], `${commit}^`, commit)));
      return !list(workerSha, `^${leaderSha}`).some((commit) => !later.has(commit) && (addsLines.has(commit) || hasChange(commit)));
    });
  }

  /** Whether the worker was held for this commit, or a tip in its branch's reflog contained it. */
  function workerOnceHad(workerBranch: string, sha: string): boolean {
    if (carriedByBranch.get(workerBranch)?.has(sha)) return true;
    // A long worker reflog is larger than the default 1 MiB output buffer, so the listing gets the patch buffer.
    const tips = execFileSync('git', ['log', '-g', '--format=%H', `refs/heads/${workerBranch}`, '--'], {
      cwd: config.repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      maxBuffer: PATCH_BUFFER_SIZE,
    }).split('\n');
    return Array.from(new Set(tips)).some((tip) => OBJECT_SHA.test(tip) && isAncestor(sha, tip));
  }

  /**
   * Whether the worker still has a part of a dropped commit that it had when it was held, although it rewrote its branch since: an edited line,
   * a file without telling lines, or the removal of a line.
   */
  function keepsEditedWorkOfHeldTip(sha: string, bases: string[], workerBranch: string, { workerSha, leaderSha }: WorkerTips): boolean {
    const saved = loadCarryingTip(config.repoRoot, config.teamName, workerBranch);
    if (saved === undefined || !isAncestor(sha, saved) || isAncestor(sha, workerSha)) return false;
    const tip = carryingTipAt(config.repoRoot, saved, workerSha, leaderSha);
    return keepsOpaqueFileOf(config.repoRoot, sha, leaderSha, tip) || keepsRemovalOf(config.repoRoot, sha, tip, bases, leaderSha)
      || keepsModeChangeOf(config.repoRoot, sha, tip, bases, leaderSha) || keepsEditedLinesOf(config.repoRoot, sha, tip, bases, leaderSha, workerSha);
  }

  /**
   * Whether the worker still adds a part of a dropped commit that it once had: it edited the work, which then conflicts
   * with the commit, or kept or moved only some of it. A worker that never had the commit wrote such lines itself.
   */
  function addsEditedDroppedWork(sha: string, inWorker: 'altered' | 'conflict', bases: string[], workerBranch: string, workerSha: string): boolean {
    return bases.some((base) => (inWorker === 'conflict' && keepsAddedLinesOf(config.repoRoot, sha, base, workerSha))
      || movesLinesOf(config.repoRoot, sha, base, workerSha)) && workerOnceHad(workerBranch, sha);
  }

  /**
   * Commits the leader dropped whose change the worker has under any commit id, whole or edited, and still adds to the merge base.
   * Merging it again would bring back work the leader removed. With `underNewIds`, commits that the worker still contains
   * are left out: droppedLeaderCommit() judges those by what the worker's files have of them.
   */
  function carriedDroppedLeaderCommits(workerBranch: string, tips: WorkerTips, underNewIds = false): string[] {
    const { workerSha, leaderSha } = tips;
    const dropped = droppedLeaderEvidence(leaderSha);
    if (dropped.length === 0) return [];
    const carried: string[] = [];
    let bases: string[] | undefined;
    for (const sha of dropped) {
      if (underNewIds && isAncestor(sha, workerSha)) continue;
      const inWorker = remerge(config.repoRoot, `${sha}^`, sha, workerSha);
      bases ??= mergeBases(workerSha, leaderSha);
      if (inWorker !== 'same') {
        if ((addsEditedDroppedWork(sha, inWorker, bases, workerBranch, workerSha) || keepsEditedWorkOfHeldTip(sha, bases, workerBranch, tips))
          && !addedAgainAfterRemoval(sha, bases, tips)) carried.push(sha);
        continue;
      }
      // Work already in the merge base is not added again by merging the worker.
      if (bases.length === 0 || (bases.some((base) => remerge(config.repoRoot, `${sha}^`, sha, base) !== 'same')
        && !addedAgainAfterRemoval(sha, bases, tips))) {
        carried.push(sha);
      }
    }
    return carried;
  }

  function carriesDroppedLeaderWork(workerBranch: string, tips: WorkerTips, underNewIds = false): boolean {
    return carriedDroppedLeaderCommits(workerBranch, tips, underNewIds).length > 0;
  }

  // The dropped leader commits for the last reflog content seen.
  let droppedLeaderCache: { key: string; commits: string[] } | undefined;

  // Patch ids are keyed by the two tips they relate, so an unchanged pair costs no Git work.
  const patchSets = new Map<string, PatchSet>();
  function patchSetNotIn(include: string, exclude: string, contextLines: 0 | 3 = 3): PatchSet {
    const key = `${include}:${exclude}:${contextLines}`;
    const cached = patchSets.get(key);
    if (cached) return cached;
    const computed = computePatchSet(config.repoRoot, include, exclude, contextLines);
    if (patchSets.size >= 128) {
      const oldest = patchSets.keys().next().value;
      if (oldest !== undefined) patchSets.delete(oldest);
    }
    patchSets.set(key, computed);
    return computed;
  }

  /**
   * True when merging one of these commits again would bring its change back, although the leader has a copy in its history.
   * A later recorded commit can have undone it on purpose, so nothing counts as undone while the leader has the recorded
   * work as a whole. A conflict there proves nothing: the leader can have undone the change and edited lines near it.
   */
  function copyWasUndone(commits: string[], mergedSha: string, leaderSha: string): boolean {
    return commits.some((sha) => remerge(config.repoRoot, `${sha}^`, sha, leaderSha) === 'altered')
      && mergeBases(mergedSha, leaderSha).some((base) => remerge(config.repoRoot, base, mergedSha, leaderSha) !== 'same');
  }

  /**
   * True when the worker still has the change of one of its commits: taking it out would alter the worker or conflict, or
   * the worker would add its lines to the leader from another file, where it moved them. One of its lines is enough for
   * that, also when the worker reverted the commit: it can have put a part of the lines back in another file.
   */
  function stillInWorker(commits: string[], { workerSha, leaderSha }: WorkerTips): boolean {
    if (commits.some((sha) => remerge(config.repoRoot, sha, `${sha}^`, workerSha) !== 'same')) return true;
    const bases = mergeBases(workerSha, leaderSha);
    if (bases.length === 0) return true;
    return bases.some((base) => addsLinesOf(config.repoRoot, commits, base, workerSha));
  }

  /**
   * True when the worker carries a change from a recorded tip that is not in the leader.
   * Commits already shared by id are checked first; patch ids then catch rebased or
   * cherry-picked copies with new commit ids. A change present on the leader again as a
   * copied commit counts as restored and does not hold the worker, unless the leader undid that copy too.
   * A change that the worker took out itself does not hold it either.
   */
  function carriesWithdrawnWork(
    outsideLeader: Array<{ sha: string; sharedBases: string[] }>,
    workerSha: string,
    leaderSha: string,
  ): boolean {
    let workerPatches: PatchSet | undefined;
    for (const { sha: mergedSha, sharedBases } of outsideLeader) {
      const recordedPatches = patchSetNotIn(mergedSha, leaderSha);
      if (recordedPatches.ids.size > 0) {
        workerPatches ??= patchSetNotIn(workerSha, leaderSha);
        let leaderPatches: PatchSet | undefined;
        for (const patchId of recordedPatches.ids) {
          if (!workerPatches.ids.has(patchId)) continue;
          leaderPatches ??= patchSetNotIn(leaderSha, mergedSha);
          const gone = !leaderPatches.ids.has(patchId)
            || copyWasUndone(commitsWithPatch(recordedPatches, patchId), mergedSha, leaderSha);
          if (gone && stillInWorker(commitsWithPatch(workerPatches, patchId), { workerSha, leaderSha })) return true;
        }
      }
      // Merge and empty commits have no patch id; keep the id-based hold for them.
      for (const base of sharedBases) {
        if (!recordedPatches.byCommit.has(base)) return true;
      }
    }
    return false;
  }

  /**
   * Withdrawn commits that this merge brings back into the leader's history while the result lacks their change: the
   * worker reverted them. Another worker that still starts from them would then look like it only adds new lines.
   */
  function withdrawnCommitsMergedWithoutChange(workerSha: string, leaderSha: string, mergeCommit: string): string[] {
    const commits = new Set<string>();
    for (const mergedSha of mergedTips) {
      if (isAncestor(mergedSha, leaderSha)) continue;
      const workerPatches = patchSetNotIn(workerSha, leaderSha);
      for (const patchId of patchSetNotIn(mergedSha, leaderSha).ids) {
        for (const sha of commitsWithPatch(workerPatches, patchId)) commits.add(sha);
      }
    }
    return Array.from(commits).filter((sha) => remerge(config.repoRoot, `${sha}^`, sha, mergeCommit) !== 'same');
  }

  /**
   * True when merging the worker would add lines of a withdrawn commit that is in the leader's history without its change.
   * Only a worker that starts from the change, or that is held already, can carry it. Any other worker writes such a line anew.
   */
  function movesWithdrawnLines(entry: WorkerEntry, { workerSha, leaderSha }: WorkerTips): boolean {
    let bases: string[] | undefined;
    for (const sha of withdrawnCommits) {
      if (!isAncestor(sha, leaderSha) || remerge(config.repoRoot, `${sha}^`, sha, leaderSha) === 'same') continue;
      bases ??= mergeBases(workerSha, leaderSha);
      const carried = bases.some((base) => (
        (heldWorkers.has(sanitizeName(entry.workerName))
          || (isAncestor(sha, base) && remerge(config.repoRoot, `${sha}^`, sha, base) === 'same'))
        && movesLinesOf(config.repoRoot, sha, base, workerSha)
      ));
      // The leader can have restored the lines in an edited form, or in the file where the worker has them.
      if (carried && movesLinesOf(config.repoRoot, sha, leaderSha, workerSha)) return true;
    }
    return false;
  }

  /**
   * Settle a tip that reached the leader. The private ref written before the merge landed is
   * the durable record; the in-memory set stays an ancestry antichain: an existing tip is
   * dropped when the new tip contains it, and a missing object drops only its record.
   */
  function recordMergedTip(tip: string, settled: boolean, existed: boolean): void {
    let keepTip = true;
    let pruneError: unknown;
    const superseded: string[] = [];
    const missing: string[] = [];
    for (const existing of Array.from(mergedTips)) {
      if (existing === tip) continue;
      try {
        if (isAncestor(existing, tip)) {
          superseded.push(existing);
          continue;
        }
        if (keepTip && isAncestor(tip, existing)) keepTip = false;
      } catch (err) {
        if (!isMissingObject(existing)) {
          pruneError = err;
          break;
        }
        missing.push(existing);
      }
    }
    // The pending ref written before the leader moved is already durable. Settling
    // it to the tip can fail; it then stays pending with the same protection and a
    // later start settles it from Git's evidence.
    if (pruneError !== undefined) {
      mergedTips.add(tip);
      if (!settled) pinMergedTip(config.repoRoot, config.teamName, tip);
      throw pruneError;
    }
    if (!keepTip) {
      // A record that already existed for this tip stays as it was before this attempt.
      if (!existed) unpinMergedTip(config.repoRoot, config.teamName, tip);
      for (const sha of missing) dropMergedTip(sha);
      return;
    }
    if (!settled && !pinMergedTip(config.repoRoot, config.teamName, tip)) {
      // The pending ref (pointing at the merge commit) still pins this merge.
      mergedTips.add(tip);
      return;
    }
    for (const sha of [...superseded, ...missing]) dropMergedTip(sha);
    mergedTips.add(tip);
  }

  function dropMergedTip(sha: string): void {
    mergedTips.delete(sha);
    unpinMergedTip(config.repoRoot, config.teamName, sha);
  }

  /**
   * Finds a worker commit that makes the same edit as an undone commit between other lines: a rebase past an edited
   * neighbouring line leaves such a copy, but a separate change can look the same. It only ever holds the worker.
   */
  function findLookalike(undoneTips: string[], workerSha: string, leaderSha: string): Lookalike | undefined {
    for (const undoneTip of undoneTips) {
      const undone = patchSetNotIn(undoneTip, leaderSha, 0);
      if (undone.byCommit.size === 0) continue;
      const workerPatches = patchSetNotIn(workerSha, leaderSha, 0);
      for (const [undoneCommit, patchId] of undone.byCommit) {
        const copies = commitsWithPatch(workerPatches, patchId);
        const workerCommit = copies[0];
        if (!workerCommit) continue;
        const exactId = patchSetNotIn(undoneTip, leaderSha).byCommit.get(undoneCommit);
        // A copy in the leader counts as restored, unless the leader undid it. The worker's own commit is checked too,
        // because an edit near the undone lines can make the recorded one conflict.
        if (exactId && patchSetNotIn(leaderSha, undoneTip).ids.has(exactId)
          && !copyWasUndone([undoneCommit, ...copies], undoneTip, leaderSha)) continue;
        if (!stillInWorker(copies, { workerSha, leaderSha })) continue;
        return { workerCommit, undoneCommit };
      }
    }
    return undefined;
  }

  function workerStatus(
    entry: WorkerEntry,
    tips: WorkerTips,
    freshWorktreeBaseSha?: string,
  ): 'integrated' | 'inherited' | 'withdrawn' | 'eligible' | 'unknown' {
    const { workerSha, leaderSha } = tips;
    if (isAncestor(workerSha, leaderSha)) {
      entry.baseSha = workerSha;
      entry.consecutiveFailures = 0;
      return 'integrated';
    }
    const outsideLeader: Array<{ sha: string; sharedBases: string[] }> = [];
    for (const mergedSha of Array.from(mergedTips)) {
      let mergedInLeader: boolean;
      try {
        mergedInLeader = isAncestor(mergedSha, leaderSha);
      } catch (err) {
        // A rewritten branch and Git GC can remove a recorded tip; no live worker can carry it.
        // Only delete the record when the object is really gone; other Git failures stop the check.
        if (!isMissingObject(mergedSha)) throw err;
        dropMergedTip(mergedSha);
        continue;
      }
      if (mergedInLeader) continue;
      let bases: string[];
      try {
        bases = mergeBases(mergedSha, workerSha);
      } catch (err) {
        if (!isMissingObject(mergedSha)) throw err;
        dropMergedTip(mergedSha);
        continue;
      }
      // Every commit reachable from a recorded tip was merged, so a shared commit outside the
      // leader means the worker still carries withdrawn work even if its branch was rewound.
      const sharedBases = bases.filter((base) => !isAncestor(base, leaderSha));
      outsideLeader.push({ sha: mergedSha, sharedBases });
    }
    if ((outsideLeader.length > 0 && carriesWithdrawnWork(outsideLeader, workerSha, leaderSha)) || movesWithdrawnLines(entry, tips)) {
      return 'withdrawn';
    }
    if (isInheritedTip(entry, workerSha)) {
      entry.lookalike = undefined;
      return 'inherited';
    }
    entry.lookalike = findLookalike(outsideLeader.map(({ sha }) => sha), workerSha, leaderSha);
    if (entry.lookalike) return 'unknown';
    if (entry.heldTipSha && isMissingObject(entry.heldTipSha)) entry.heldTipSha = undefined;
    const baseCandidates = [freshWorktreeBaseSha ?? entry.baseSha, entry.withdrawnBaseSha];
    if (entry.heldTipSha) baseCandidates.push(entry.heldTipSha);
    // After a held worker is released by a restored (copied) change, its old base can be the
    // common ancestor rather than the tip remembered while it was held.
    // The saved hold and the recorded merged work that both share show this also after a restart.
    if (heldWorkers.has(sanitizeName(entry.workerName)) || outsideLeader.some(({ sharedBases }) => sharedBases.length > 0)) baseCandidates.push(...mergeBases(workerSha, leaderSha));
    for (let i = 0; i < baseCandidates.length; i += 1) {
      const baseSha = baseCandidates[i];
      if (!baseSha) continue;
      if (isAncestor(baseSha, workerSha) && isAncestor(baseSha, leaderSha)) {
        // The worker may have picked up a later leader commit that the leader dropped since.
        if (droppedLeaderCommit(tips)) {
          // A withdrawn worker's commits are recorded, so the hold outlasts the leader's reflog.
          if (!formerLeaderCommit(tips) && carriesDroppedLeaderWork(entry.workerBranch, tips)) return 'withdrawn';
          continue;
        }
        if (carriesDroppedLeaderWork(entry.workerBranch, tips, true)) return 'withdrawn';
        entry.baseSha = baseSha;
        entry.withdrawnBaseSha = undefined;
        return 'eligible';
      }
    }
    return 'unknown';
  }

  async function fanOutRebase(triggeringWorker: string): Promise<void> {
    for (const other of workers.values()) {
      if (stopped || !ownsService()) return;
      if (other.workerName === triggeringWorker) continue;
      const wtPath = other.workerWorktreePath;
      const foreign = untrustedWorktreeGit(config.repoRoot, wtPath);
      if (foreign) {
        console.warn(`[team] rebase skipped for ${other.workerName}: ${wtPath}/.git names ${foreign}, not ${config.repoRoot}`);
        continue;
      }
      let pausedHere = false;
      let rebaseActive = false;
      try {
        if (rebaseStateDir(wtPath)) {
          await logEvent({
            type: 'rebase_skipped_in_progress',
            worker: other.workerName,
            reason: 'rebase-already-in-progress',
          });
          continue;
        }
        if (other.rebase || isHookPaused(wtPath)) continue;

        const tips = readTips(other);
        const status = workerStatus(other, tips);
        await applyWithdrawnStatus(other, status, tips);
        if (status !== 'integrated' && status !== 'eligible') continue;
        await logEvent({ type: 'rebase_triggered', worker: other.workerName });

        if (!canProcess(other) || isHookPaused(wtPath) || rebaseStateDir(wtPath)) continue;
        await pauseHookViaSentinel(wtPath);
        pausedHere = true;
        if (!canProcess(other)) continue;
        fetchLeaderBranch(wtPath, leaderBranchName);
        if (!canProcess(other) || !isHookPaused(wtPath) || rebaseStateDir(wtPath) || !tipsMatch(other, tips)
            || gitOutput(wtPath, 'symbolic-ref', '--quiet', 'HEAD') !== `refs/heads/${other.workerBranch}`) {
          continue;
        }

        try {
          // pre-rebase hooks receive the upstream name. Verify against its snapshot afterward.
          gitOutput(wtPath, 'rebase', leaderBranchName);
        } catch (err) {
          const stateDir = rebaseStateDir(wtPath);
          rebaseActive = Boolean(stateDir);
          if (!stateDir) {
            // git refused to start the rebase (e.g. dirty worktree): no conflict to report.
            const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
            await logEvent({
              type: 'rebase_start_failed',
              worker: other.workerName,
              reason: stderr || String(err),
            });
            continue;
          }
          let onto: string | undefined;
          if (stateDir) {
            other.rebase = { originalSha: tips.workerSha };
            try {
              onto = readFileSync(join(stateDir, 'onto'), 'utf-8').trim();
              const originalSha = readFileSync(join(stateDir, 'orig-head'), 'utf-8').trim();
              if (onto === tips.leaderSha && originalSha === tips.workerSha) {
                other.rebase.onto = onto;
              }
            } catch {
              // A failed or incomplete rebase may not have written both files.
            }
          }
          let conflictingFiles: string[];
          try {
            conflictingFiles = parseUUFiles(gitOutput(wtPath, 'status', '--porcelain'));
          } catch {
            conflictingFiles = ['(rebase status unavailable)'];
          }
          const message = formatRebaseConflictForWorker({
            workerName: other.workerName,
            workerBranch: other.workerBranch,
            leaderBranch: config.leaderBranch,
            conflictingFiles,
            baseSha: onto || tips.leaderSha,
            worktreePath: wtPath,
            observedAt: Date.now(),
          });
          await appendToInbox(config.teamName, other.workerName, message, config.cwd).catch(() => undefined);
          await logEvent({ type: 'rebase_conflict', worker: other.workerName, data: { conflictingFiles } });
          continue;
        }

        other.baseSha = undefined;
        const rebased = readTips(other);
        if (rebased.leaderSha === tips.leaderSha && isAncestor(tips.leaderSha, rebased.workerSha)) {
          other.baseSha = tips.leaderSha;
          other.rebaseBaseSha = tips.leaderSha;
        }
        observeTip(other, rebased.workerSha);
        other.lastCheckedLeaderSha = undefined;
        await logEvent({ type: 'rebase_succeeded', worker: other.workerName });
      } catch {
        // A ref, worktree, or sentinel check failed. Continue with the other workers.
      } finally {
        if (pausedHere && !rebaseActive && canProcess(other)) {
          try {
            if (!rebaseStateDir(wtPath)) await resumeHookViaSentinel(wtPath);
          } catch {
            // Leave cadence paused when Git's phase is unknown.
          }
        }
      }
    }
  }

  async function reportMergeConflict(
    entry: WorkerEntry,
    conflictingFiles: string[],
    mergeBaseSha: string,
  ): Promise<void> {
    entry.consecutiveFailures += 1;
    const message = formatMergeConflictForLeader({
      workerName: entry.workerName,
      workerBranch: entry.workerBranch,
      leaderBranch: config.leaderBranch,
      conflictingFiles,
      mergeBaseSha,
      observedAt: Date.now(),
    });
    await appendToLeaderInbox(config.teamName, message, config.cwd).catch(() => undefined);
    await logEvent({
      type: 'merge_conflict',
      worker: entry.workerName,
      data: { conflictingFiles, mergeBaseSha },
    });
  }

  // Workers whose refusal was already logged; the warning is printed once per worker, not per cycle.
  const refusedWorkers = new Set<string>();
  async function processWorker(entry: WorkerEntry, deadline?: number): Promise<PendingReason | undefined> {
    // Each attempt holds its own lease, so a merge the drain timeout left running keeps the attributes until it ends.
    const lease = configureHarnessMergeAttributes(config.repoRoot);
    try {
      return await processWorkerLocked(entry, deadline);
    } finally {
      removeHarnessMergeAttributes(config.repoRoot, lease);
    }
  }

  async function processWorkerLocked(entry: WorkerEntry, deadline?: number): Promise<PendingReason | undefined> {
    return mutex(async () => {
      if (!canProcess(entry, deadline)) return 'drain-timeout';
      // The worker can rewrite its .git file; host git in its worktree would then read a foreign repository's config and hooks.
      const foreign = untrustedWorktreeGit(config.repoRoot, entry.workerWorktreePath);
      if (foreign) {
        if (!refusedWorkers.has(entry.workerName)) {
          refusedWorkers.add(entry.workerName);
          console.warn(`[team] git refused for ${entry.workerName}: ${entry.workerWorktreePath}/.git names ${foreign}, not ${config.repoRoot}`);
        }
        return 'worker-base-unknown';
      }
      // The worker can be read again: a later refusal is a new one and is logged again.
      refusedWorkers.delete(entry.workerName);
      const draining = deadline !== undefined;
      const wtPath = entry.workerWorktreePath;
      let workerSha: string;
      try {
        workerSha = gitRevParseHead(config.repoRoot, entry.workerBranch);
      } catch (err) {
        entry.consecutiveFailures += 1;
        await logEvent({
          type: 'commit_observed',
          worker: entry.workerName,
          reason: `rev_parse_failed:${err instanceof Error ? err.message : String(err)}`,
        });
        return 'worker-base-unknown';
      }

      const wasPaused = entry.rebase !== undefined || isHookPaused(wtPath);
      const idle = !draining && workerSha === entry.lastObservedSha && !wasPaused;
      try {
        const tips = { workerSha, leaderSha: gitRevParseHead(config.repoRoot, leaderBranchName) };
        if (idle && !entry.noticeOwed && tips.leaderSha === entry.lastCheckedLeaderSha) return;

        if (observeTip(entry, workerSha)) {
          await logEvent({ type: 'commit_observed', worker: entry.workerName, data: { sha: workerSha } });
          if (!canProcess(entry, deadline)) return 'drain-timeout';
          if (!tipsMatch(entry, tips)) return 'worker-base-unknown';
        }

        const rebaseDir = rebaseStateDir(wtPath);
        if (rebaseDir) {
          adoptRebase(entry, rebaseDir);
          if (isAncestor(workerSha, tips.leaderSha) || isInheritedTip(entry, workerSha)) {
            entry.withdrawnReported = false;
            entry.withdrawnBaseSha = undefined;
            return;
          }
          return 'rebase-in-progress';
        }
        if (wasPaused) {
          await handleRebaseResolution(entry, workerSha, deadline);
          if (!canProcess(entry, deadline)) return 'drain-timeout';
          if (!tipsMatch(entry, tips)) return 'worker-base-unknown';
          if (isHookPaused(wtPath) || rebaseStateDir(wtPath)) return 'rebase-in-progress';
        }

        const status = workerStatus(entry, tips);
        await applyWithdrawnStatus(entry, status, tips);
        if (status === 'withdrawn') {
          entry.lastCheckedLeaderSha = tips.leaderSha;
          return 'worker-base-unknown';
        }
        if (status === 'integrated' || status === 'inherited' || (status === 'unknown' && !draining)) {
          entry.lastCheckedLeaderSha = tips.leaderSha;
          return status === 'unknown' ? 'worker-base-unknown' : undefined;
        }

        if (status === 'eligible') {
          await logEvent({ type: 'merge_attempted', worker: entry.workerName, data: { targetSha: workerSha } });
          if (!tipsMatch(entry, tips)) return 'worker-base-unknown';
        }
        if (!canProcess(entry, deadline)) return 'drain-timeout';

        // The conflict preview reads attributes from the merger worktree.
        if (status === 'eligible') {
          gitOutput(mergerPath, 'reset', '--hard', tips.leaderSha);
        } else {
          // Refresh the scratch index and files without writing the shared leader ref.
          gitOutput(mergerPath, 'read-tree', '--reset', '-u', tips.leaderSha);
        }

        // Check the same commits even for unknown work, so drain can hand off actual conflicts.
        const conflicts = checkMergeConflicts(workerSha, tips.leaderSha, mergerPath);
        if (conflicts.length > 0) {
          if (!tipsMatch(entry, tips)) return 'worker-base-unknown';
          if (status === 'eligible' && rebaseStateDir(wtPath)) return 'rebase-in-progress';
          const mergeBaseSha = gitOutput(config.repoRoot, 'merge-base', '--', tips.leaderSha, workerSha);
          entry.lastCheckedLeaderSha = tips.leaderSha;
          await reportMergeConflict(entry, conflicts, mergeBaseSha || 'unknown');
          return draining && !tipsMatch(entry, tips) ? 'worker-base-unknown' : 'merge-conflict';
        }
        if (status === 'unknown') return 'worker-base-unknown';

        fetchLeaderBranch(mergerPath, leaderBranchName);
        if (rebaseStateDir(wtPath)) return 'rebase-in-progress';
        if (isHookPaused(wtPath) || !tipsMatch(entry, tips)) return 'worker-base-unknown';
        if (!canProcess(entry, deadline)) return 'drain-timeout';

        // Checkout can run a hook. Check the worker phase again at the actual merge.
        // The merger is detached: the leader sha is the base. The merge commit reaches the leader below.
        const result = mergeWorkerBranch(entry.workerBranch, tips.leaderSha, mergerPath, {
          ...tips,
          hooksPath: leaderHooksPath(config.repoRoot, leaderBranchName),
          canMerge: () => !isHookPaused(wtPath) && !rebaseStateDir(wtPath) && canProcess(entry, deadline),
        });
        if (!result) {
          if (!canProcess(entry, deadline)) return 'drain-timeout';
          return rebaseStateDir(wtPath) ? 'rebase-in-progress' : 'worker-base-unknown';
        }
        if (!result.success) {
          entry.lastCheckedLeaderSha = tips.leaderSha;
          const files = result.conflicts.length ? result.conflicts : ['(merge failed after clean check)'];
          await reportMergeConflict(entry, files, 'unknown');
          return draining && !tipsMatch(entry, tips) ? 'worker-base-unknown' : 'merge-conflict';
        }

        if (!result.mergeCommit) return 'worker-base-unknown';
        // Recorded before the leader can move. If the merge does not land, the commits stay out of the leader and do not count.
        const withdrawn = withdrawnCommitsMergedWithoutChange(workerSha, tips.leaderSha, result.mergeCommit)
          .filter((sha) => !withdrawnCommits.has(sha));
        if (withdrawn.length > 0) {
          pinWithdrawnCommits(config.repoRoot, config.teamName, withdrawn);
          for (const sha of withdrawn) withdrawnCommits.add(sha);
        }
        // Make the record durable before the leader can move. If Git refuses it,
        // report a Git failure like any other and retry on the next poll.
        const pendingRecord = pinPendingMergedTip(config.repoRoot, config.teamName, workerSha, result.mergeCommit, leaderBranchName);
        if (pendingRecord === 'failed') throw new Error('merged_tip_ref_failed');
        const dropPending = (): void => {
          if (pendingRecord === 'pending') unpinMergedTip(config.repoRoot, config.teamName, workerSha);
        };
        let landed: LeaderAdvance;
        try {
          landed = advanceLeader(
            config.repoRoot,
            leaderBranchName,
            tips.leaderSha,
            result.mergeCommit,
            {
              tip: workerSha,
              ref: mergedTipRef(config.repoRoot, config.teamName, workerSha),
              oldTarget: pendingRecord === 'settled' ? workerSha : result.mergeCommit,
            },
          );
        } catch (err) {
          dropPending();
          throw err;
        }
        if (landed.status === 'moved') {
          dropPending();
          return 'worker-base-unknown';
        }
        if (landed.status === 'blocked') {
          dropPending();
          // Count it as a failure so the poll interval backs off while the leader stays blocked.
          entry.consecutiveFailures += 1;
          const key = `${tips.leaderSha}:${workerSha}`;
          if (entry.leaderBlockedKey !== key) {
            // The key says the notice reached the leader, so it is set only after the inbox write succeeds.
            try {
              await appendToLeaderInbox(config.teamName, formatLeaderBlockedMessage({
                workerName: entry.workerName,
                workerBranch: entry.workerBranch,
                leaderBranch: config.leaderBranch,
                worktreePath: landed.worktreePath,
                detail: landed.detail,
              }), config.cwd);
            } catch {
              return 'leader-blocked'; // not marked as sent: the next attempt writes it again
            }
            entry.leaderBlockedKey = key;
            await logEvent({ type: 'leader_blocked', worker: entry.workerName, reason: landed.detail });
          }
          return 'leader-blocked';
        }
        entry.leaderBlockedKey = undefined;
        // The merge reached the leader. Record the worker tip even if a post-merge hook resets it now.
        recordMergedTip(workerSha, landed.recordSettled, pendingRecord === 'settled');

        // A post-merge hook can undo the merge before Git returns.
        entry.baseSha = undefined;
        const mergedLeaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
        if (!isAncestor(workerSha, mergedLeaderSha)) return 'worker-base-unknown';
        entry.baseSha = workerSha;
        entry.lastCheckedLeaderSha = mergedLeaderSha;
        releaseCarriedCommits(entry);
        entry.consecutiveFailures = 0;
        await logEvent({
          type: 'merge_succeeded',
          worker: entry.workerName,
          data: { mergeCommit: result.mergeCommit, targetSha: workerSha },
        });

        if (!canProcess(entry, deadline)) return 'drain-timeout';
        if (draining) {
          const current = readTips(entry);
          observeTip(entry, current.workerSha);
          if (!isAncestor(current.workerSha, current.leaderSha)) return 'worker-base-unknown';
          entry.baseSha = current.workerSha;
        } else {
          await fanOutRebase(entry.workerName);
        }
        return undefined;
      } catch (err) {
        entry.consecutiveFailures += 1;
        await logEvent({
          type: 'merge_conflict',
          worker: entry.workerName,
          reason: `git_check_failed:${err instanceof Error ? err.message : String(err)}`,
        });
        return 'worker-base-unknown';
      }
    });
  }

  async function handleRebaseResolution(entry: WorkerEntry, workerSha: string, deadline?: number): Promise<void> {
    const rebase = entry.rebase;
    if (rebase && workerSha !== rebase.originalSha) {
      entry.baseSha = undefined;
      try {
        if (rebase.onto && isAncestor(rebase.onto, workerSha)) {
          entry.baseSha = rebase.onto;
          entry.rebaseBaseSha = rebase.onto;
        }
      } catch {
        // An unverified tip can still resume cadence once Git leaves the rebase.
      }
    }
    entry.rebase = undefined;
    // Audit dirty files before cadence can include them in an auto-commit, and append the
    // resolution marker + optional audit in one locked append so a concurrent inbox rewrite
    // cannot land between them.
    let resolvedMessage = REBASE_RESOLVED_NOTICE;
    try {
      const status = gitOutput(entry.workerWorktreePath, 'status', '--porcelain');
      const dirtyFiles = status.split('\n').map((line) => line.trim().replace(/^\S+\s+/, '')).filter(Boolean);
      if (dirtyFiles.length > 0) {
        const audit = `## Auto-commit audit: the following files were modified during rebase pause and will be folded into the next auto-commit:\n${dirtyFiles.map((f) => `- \`${f}\``).join('\n')}`;
        resolvedMessage = `${REBASE_RESOLVED_NOTICE}${INBOX_SECTION_DELIMITER}${audit}`;
      }
    } catch {
      // Status failed. Resume cadence if Git confirms there is no active rebase.
    }
    await appendToInbox(config.teamName, entry.workerName, resolvedMessage, config.cwd).catch(() => undefined);
    if (!canProcess(entry, deadline) || rebaseStateDir(entry.workerWorktreePath)) return;
    await resumeHookViaSentinel(entry.workerWorktreePath);
    await logEvent({ type: 'rebase_resolved', worker: entry.workerName });
  }

  async function runPollOnce(): Promise<void> {
    if (stopped || paused || polling || !ownsService()) return;
    polling = true;
    try {
      for (const entry of workers.values()) {
        if (stopped || !ownsService()) break;
        // Cap per-worker exponential backoff so failures never starve a worker.
        const skipModulo = Math.min(30, Math.pow(2, entry.consecutiveFailures));
        if (pollTickCount % skipModulo === 0) await processWorker(entry);
      }
    } finally {
      polling = false;
    }
  }

  // ----- Polling driver -----
  // Stop harness overlay files (AGENTS.md, .claude/**) from blocking the
  // auto-merge/auto-rebase fan-out on infrastructure unrelated to the task.
  // Applies across the merger worktree and every worker worktree because they
  // share the common git dir (#3224). Taken after the last throw point before the
  // handle is returned, so a failed start cannot leak it; stop() releases it.
  const harnessLease = configureHarnessMergeAttributes(config.repoRoot);
  let pollTickCount = 0;
  // The timer is referenced on purpose: the poll loop keeps the process alive
  // until drainAndStop clears it, or until a superseding owner takes the service.
  const interval = setInterval(() => {
    if (!ownsService()) {
      clearInterval(interval);
      return;
    }
    pollTickCount += 1;
    void runPollOnce().catch(() => {
      // Errors bubble up here as a defence; per-worker failures already
      // emit events and bump consecutiveFailures inside pollOnce().
    });
  }, pollIntervalMs);

  // ----- Public handle -----
  return {
    async registerWorker(workerName: string, freshWorktreeBaseSha?: string): Promise<void> {
      if (stopped || !ownsService() || workers.has(workerName)) return;
      const workerBranch = getBranchName(config.teamName, workerName);
      validateBranchName(workerBranch);
      const workerWorktreePath = getWorktreePath(config.repoRoot, config.teamName, workerName);
      const entry: WorkerEntry = {
        workerName,
        workerBranch,
        workerWorktreePath,
        lastObservedSha: '',
        rewrittenBaseReported: savedNotices.get(workerName)?.baseSha,
        lookalikeReported: savedNotices.get(workerName)?.lookalikeSha,
        heldTipSha: savedNotices.get(workerName)?.tipSha,
        consecutiveFailures: 0,
      };
      try {
        entry.lastObservedSha = gitRevParseHead(config.repoRoot, workerBranch);
        const rebaseDir = rebaseStateDir(workerWorktreePath);
        if (rebaseDir) {
          // A rebase paused across the registration keeps its resolution and the commits after it. The base the worktree
          // started from is durable and is checked against both tips on every use, so it also survives an abort of this rebase.
          if (freshWorktreeBaseSha) entry.baseSha = freshWorktreeBaseSha;
          adoptRebase(entry, rebaseDir);
        } else {
          const leaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
          const tips = { workerSha: entry.lastObservedSha, leaderSha };
          const status = workerStatus(entry, tips, freshWorktreeBaseSha);
          // Leave any eligible work observed during registration for the first poll.
          if (status !== 'eligible') {
            entry.lastCheckedLeaderSha = leaderSha;
            // Keep the creation base for when a withdraw-before-restart is later restored to the leader.
            if (status === 'withdrawn' && freshWorktreeBaseSha) entry.baseSha = freshWorktreeBaseSha;
          }
          if (status === 'unknown' && freshWorktreeBaseSha) {
            // A base that both still have is judged again on every poll, so the worker is released when the leader has the dropped
            // commits again.
            const shared = [entry.lastObservedSha, leaderSha].every((tip) => isAncestor(freshWorktreeBaseSha, tip));
            if (shared) entry.baseSha = freshWorktreeBaseSha;
            else entry.reportBaseSha = freshWorktreeBaseSha;
          }
          await applyWithdrawnStatus(entry, status, tips);
        }
      } catch {
        // A live tip can be reconciled on a later poll or drain when Git is readable. Until a poll checks it,
        // the registration's notice to the leader stays owed.
        entry.noticeOwed = true;
      }
      workers.set(workerName, entry);
      savedNotices.delete(workerName);
      persistState();
    },

    async unregisterWorker(workerName: string): Promise<void> {
      if (!ownsService()) return;
      const hadNotice = savedNotices.delete(workerName);
      if (workers.delete(workerName) || hadNotice) persistState();
    },

    setPaused(value: boolean): void {
      paused = value;
    },

    async pollOnce(): Promise<void> {
      await runPollOnce();
    },

    async drainAndStop(options: { handOff?: boolean } = {}): Promise<{ unmerged: Array<{ workerName: string; reason: string }> }> {
      stopped = true;
      clearInterval(interval);
      if (!ownsService()) return { unmerged: [] };

      const deadline = Date.now() + drainTimeoutMs;
      const unmerged: Array<{ workerName: string; reason: string }> = [];
      for (const entry of workers.values()) {
        if (!isCurrentWorker(entry)) continue;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          unmerged.push({ workerName: entry.workerName, reason: 'drain-timeout' });
          continue;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const reason = await Promise.race([
            processWorker(entry, deadline),
            new Promise<'drain-timeout'>((resolve) => {
              timer = setTimeout(() => resolve('drain-timeout'), remaining);
              timer.unref?.();
            }),
          ]);
          if (reason && isCurrentWorker(entry)) unmerged.push({ workerName: entry.workerName, reason });
        } finally {
          clearTimeout(timer);
        }
      }

      // Release the start lease. Merges still running hold their own leases, so the attributes stay until they end.
      removeHarnessMergeAttributes(config.repoRoot, harnessLease);

      // Audit any unmerged drain residue.
      if (unmerged.length > 0 && ownsService() && !options.handOff) {
        try {
          process.stderr.write(
            `[team/merge-orchestrator] WARNING: auto-merge left worker commits unmerged at shutdown: ${unmerged.map((u) => `${u.workerName}:${u.reason}`).join(', ')}\n`,
          );
        } catch {
          // best-effort warning
        }
        const auditPath = teardownAuditPath(config.repoRoot, config.teamName);
        await mkdir(dirname(auditPath), { recursive: true }).catch(() => undefined);
        for (const u of unmerged) {
          if (!ownsService()) break;
          const row = JSON.stringify({
            type: 'unmerged_at_shutdown',
            ts: new Date().toISOString(),
            team: config.teamName,
            worker: u.workerName,
            reason: u.reason,
          });
          try {
            await appendFile(auditPath, `${row}\n`, 'utf-8');
          } catch {
            // best-effort
          }
        }
        const message = `## Teardown audit: unmerged worker branches at shutdown\n\n${unmerged.map((u) => `- ${u.workerName}: ${u.reason}`).join('\n')}`;
        if (ownsService()) {
          await appendToLeaderInbox(config.teamName, message, config.cwd).catch(() => undefined);
        }
      }

      if (service && ownsService()) liveServiceOwners.delete(config.teamName);
      return { unmerged };
    },

    getState(): {
      workers: string[];
      lastShas: Record<string, string>;
      mergerWorktreePath: string;
    } {
      return {
        workers: Array.from(workers.keys()),
        lastShas: Object.fromEntries(
          Array.from(workers.values()).map((w) => [w.workerName, w.lastObservedSha]),
        ),
        mergerWorktreePath: mergerPath,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// recoverFromRestart (M6)
// ---------------------------------------------------------------------------

export async function recoverFromRestart(
  config: OrchestratorConfig,
): Promise<{ orphanedRebases: string[]; persistedShasLoaded: number }> {
  // Load persisted SHA state.
  const persistedPath = persistedStatePath(config.repoRoot, config.teamName);
  let persistedShasLoaded = 0;
  if (existsSync(persistedPath)) {
    try {
      const persisted = JSON.parse(readFileSync(persistedPath, 'utf-8')) as Partial<PersistedState> | null;
      const lastShas = persisted?.lastShas;
      if (lastShas && typeof lastShas === 'object' && !Array.isArray(lastShas)) {
        persistedShasLoaded = Object.values(lastShas).filter((sha) => typeof sha === 'string').length;
      }
    } catch {
      persistedShasLoaded = 0;
    }
  }

  // Walk the known worktrees and look for orphaned rebase state.
  const orphanedRebases: string[] = [];
  let entries: Array<{ workerName: string; path: string }> = [];
  try {
    entries = listTeamWorktrees(config.teamName, config.repoRoot).map((w) => ({
      workerName: w.workerName,
      path: w.path,
    }));
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    try {
      if (!rebaseStateDir(entry.path)) continue;
    } catch {
      // A missing worktree cannot be inspected during recovery.
      continue;
    }
    orphanedRebases.push(entry.workerName);
    const message = `### Runtime restart recovery — your branch is mid-rebase

Runtime restarted while your branch was mid-rebase onto \`${config.leaderBranch}\`.

**Worktree:** \`${entry.path}\`

Cadence remains paused. Resolve and \`git rebase --continue\`, or \`git rebase --abort\` to bail.
Cadence resumes once the git rebase state is gone.`;
    try {
      await appendToInbox(config.teamName, entry.workerName, message, config.cwd);
    } catch {
      // best-effort
    }
  }

  if (orphanedRebases.length > 0 || persistedShasLoaded > 0) {
    try {
      await appendEvent(config.repoRoot, config.teamName, {
        type: 'restart_recovery',
        data: { orphanedRebases, persistedShasLoaded },
      });
    } catch {
      // best-effort
    }
  }

  return { orphanedRebases, persistedShasLoaded };
}
