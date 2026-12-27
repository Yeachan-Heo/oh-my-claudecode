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
//   2. The leader inbox is written on conflict, blocked publication and on
//      teardown (drain audit) only — NOT on every merge success. Successful
//      merges are recorded in `orchestrator-events.jsonl` and don't need to
//      page the leader. This keeps the leader inbox actionable instead of a
//      noisy log.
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
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { atomicWriteJson, ensureDirWithMode, validateResolvedPath } from './fs-utils.js';
import { safeRealpath } from '../lib/safe-realpath.js';
import { isRuntimeV2Enabled } from './runtime-flags.js';
import { sanitizeName } from './tmux-session.js';
import { teamOmcRoot } from './state-paths.js';
import { untrustedWorktreeGit, listTeamWorktrees, getWorktreePath, getBranchName } from './git-worktree.js';
import { checkMergeConflicts, mergeWorkerBranch, validateBranchName, configureHarnessMergeAttributes, removeHarnessMergeAttributes } from './merge-coordinator.js';
import { appendToInbox } from './worker-bootstrap.js';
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

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface OrchestratorConfig {
  teamName: string;
  instanceId?: string;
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

interface PersistedState {
  lastShas: Record<string, string>;
  service?: { generation: number; attemptId: string };
  pendingFanOut?: { instanceId?: string; leaderBranch: string; workers: Record<string, PendingPublication> };
  pendingHookPublish?: { instanceId?: string; leaderBranch: string; workers: Record<string, PendingHookPublication> };
}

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
  consecutiveFailures: number;
  publicationBlocker?: string;
}

type PendingPublication = WorkerTips & { candidate: string; receiverBases?: Record<string, string>; checkoutRequired?: boolean };
type PendingHookPublication = WorkerTips & { candidate: string; hookTip: string };

type HookPublishOutcome =
  | { status: 'published' }
  | { status: 'blocked'; detail: string }
  | { status: 'moved'; detail: string };

interface WorkerTips {
  workerSha: string;
  leaderSha: string;
}

type PendingReason = 'publication-blocked' | 'worker-base-unknown' | 'rebase-in-progress' | 'merge-conflict' | 'leader-blocked' | 'drain-timeout';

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
  | 'publication_blocked'
  | 'merge_attempted'
  | 'merge_succeeded'
  | 'merge_conflict'
  | 'leader_blocked'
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
  }).trim();
}

function gitNulPaths(cwd: string, ...args: string[]): string[] {
  const output = execFileSync('git', [...args, '-z'], {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  });
  return output.split('\0').filter(Boolean);
}

function isDetachedHead(cwd: string): boolean {
  try {
    gitOutput(cwd, 'symbolic-ref', '--quiet', 'HEAD');
    return false;
  } catch {
    return true;
  }
}

function currentBranch(cwd: string): string | undefined {
  try {
    return gitOutput(cwd, 'branch', '--show-current') || undefined;
  } catch {
    return undefined;
  }
}

// Detached HEAD skips onbranch includes. Share only merge-related settings
// in Git's config order, leaving credentials and worktree routing local.
function readMergeConfig(cwd: string): string[] {
  try {
    return gitOutput(cwd, 'config', '--null', '--get-regexp',
      '^(core\\.(hookspath|attributesfile|autocrlf|eol|safecrlf)|commit\\.gpgsign|gpg\\..*|' +
      'filter\\..+\\.(clean|smudge|process|required)|' +
      'user\\.(signingkey|useconfigonly)|(user|author|committer)\\.(name|email)|' +
      'merge\\.(verifysignatures|default|renormalize|renames|renamelimit|directoryrenames|.+\\.(driver|recursive)))$')
      .split('\0').filter(Boolean).map(setting => setting.replace('\n', '='));
  } catch (err) {
    if ((err as { status?: number }).status === 1) return []; // No matching keys.
    throw err;
  }
}

/**
 * Checkout whose effective configuration belongs to the target leader branch.
 * A detached HEAD skips onbranch includes, so never read from whichever branch
 * happens to occupy repoRoot when no worktree holds the leader.
 */
function leaderConfigContext(repoRoot: string, leaderBranch: string, detachedFallback?: string): string {
  try {
    const leaderWt = leaderWorktreePath(repoRoot, leaderBranch);
    if (leaderWt) return leaderWt;
  } catch {
    // A leader being rebased or held by several worktrees has no single checkout context.
  }
  if (isDetachedHead(repoRoot)) return repoRoot;
  if (detachedFallback && (currentBranch(detachedFallback) === leaderBranch || isDetachedHead(detachedFallback))) {
    return detachedFallback;
  }
  return detachedFallback ?? repoRoot;
}

function leaderMergeConfig(repoRoot: string, leaderBranch: string, detachedFallback?: string): string[] {
  return readMergeConfig(leaderConfigContext(repoRoot, leaderBranch, detachedFallback));
}

// Materialize files with the leader's filters without enabling its checkout hooks.
function conversionArgs(settings: string[]): string[] {
  return settings
    .filter(setting => setting.startsWith('filter.') || /^core\.(attributesfile|autocrlf|eol|safecrlf)(=|$)/.test(setting))
    .flatMap(setting => ['-c', setting]);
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
  const registered = existsSync(mergerPath) && isWorktreeRegistered(repoRoot, mergerPath);
  let leaderContext: string | undefined;
  try {
    leaderContext = leaderWorktreePath(repoRoot, leaderBranch);
  } catch {
    leaderContext = undefined;
  }
  if (!registered && !leaderContext && !isDetachedHead(repoRoot)) {
    // No worktree holds the leader and repoRoot is on another branch. Create the
    // detached merger first so its configuration is not read from repoRoot's branch.
    execFileSync('git', ['worktree', 'add', '--force', '--detach', '--no-checkout', mergerPath, leaderBranch], {
      cwd: repoRoot,
      stdio: 'pipe',
      windowsHide: true,
    });
    const conversions = conversionArgs(leaderMergeConfig(repoRoot, leaderBranch, mergerPath));
    execFileSync('git', [...conversions, 'checkout', '--detach', '--force', leaderBranch], {
      cwd: mergerPath,
      stdio: 'pipe',
      windowsHide: true,
    });
    return;
  }
  const conversions = conversionArgs(leaderMergeConfig(repoRoot, leaderBranch, registered ? mergerPath : undefined));
  if (registered) {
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
        execFileSync('git', [...conversions, 'checkout', '--force', '--detach'], {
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
  execFileSync('git', [...conversions, 'worktree', 'add', '--force', '--detach', mergerPath, leaderBranch], {
    cwd: repoRoot,
    stdio: 'pipe',
    windowsHide: true,
  });
}

function leaderBlocker(cwd: string): string | undefined {
  const gitDir = gitOutput(cwd, 'rev-parse', '--absolute-git-dir');
  const operation = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START', 'sequencer']
    .find(marker => existsSync(join(gitDir, marker)));
  if (operation) return `Finish the Git operation indicated by ${operation}.`;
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

/** Outcome of moving the leader branch. Only `advanced` moves it. */
type LeaderAdvance =
  | { status: 'advanced' }
  | { status: 'moved' }
  | { status: 'blocked'; worktreePath?: string; detail: string }
  | { status: 'hook-blocked'; hookTip: string; detail: string };

function gitErrorText(err: unknown): string {
  const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
  return stderr || (err instanceof Error ? err.message : String(err));
}

/**
 * Publication through update-ref has no merge step, so run the leader's
 * post-merge hook once after the fast-forward ref update. Git's `hook run`
 * supplies the hook environment and configuration; older Git falls back to
 * executing the resolved hook directly.
 */
function runPostMergeHook(cwd: string, settings: string[]): void {
  const configArgs = settings.flatMap(setting => ['-c', setting]);
  try {
    execFileSync('git', [...configArgs, 'hook', 'run', 'post-merge', '--', '0'], {
      cwd,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    return;
  } catch (err) {
    if (!/is not a git command/i.test(String((err as { stderr?: unknown }).stderr ?? ''))) return;
  }
  let hookPath: string;
  try {
    hookPath = gitOutput(cwd, ...configArgs, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/post-merge');
  } catch {
    return;
  }
  const stat = statSync(hookPath, { throwIfNoEntry: false });
  if (!stat?.isFile() || (process.platform !== 'win32' && !(stat.mode & 0o111))) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('sh', [hookPath, '0'], { cwd, stdio: 'pipe', windowsHide: true });
    } else {
      execFileSync(hookPath, ['0'], { cwd, stdio: 'pipe', windowsHide: true });
    }
  } catch {
    // A post-merge hook cannot change the result of an already published merge.
  }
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
function fastForwardLeaderWorktree(
  leaderWt: string,
  leaderBranch: string,
  leaderSha: string,
  mergeCommit: string,
  suppressHooks = false,
): LeaderAdvance {
  try {
    const lock = gitOutput(leaderWt, 'rev-parse', '--path-format=absolute', '--git-path', `refs/heads/${leaderBranch}.lock`);
    if (existsSync(lock)) return { status: 'blocked', worktreePath: leaderWt, detail: `Leader ref is locked: ${lock}` };
    const hookArgs = suppressHooks ? ['-c', 'core.hooksPath='] : [];
    gitOutput(leaderWt, ...hookArgs, 'merge', '--ff-only', '--no-verify-signatures', '--no-autostash', '--no-overwrite-ignore', mergeCommit);
  } catch (err) {
    // Git can write the candidate before locking the ref. Undo only that exact
    // checkout, using a two-tree merge so Git still protects concurrent edits.
    try {
      gitOutput(leaderWt, 'diff', '--cached', '--quiet', mergeCommit, '--');
      gitOutput(leaderWt, 'diff', '--quiet', '--');
      if (gitOutput(leaderWt, 'branch', '--show-current') === leaderBranch && gitOutput(leaderWt, 'rev-parse', 'HEAD') === leaderSha) {
        // Never overwrite a removed path that a hook or concurrent process recreated
        // (even as an ignored file): it is untracked in the candidate index.
        // Also treat an untracked ancestor of a restored path as a collision.
        const restored = gitNulPaths(leaderWt, 'diff-tree', '-r', '--diff-filter=A', '--name-only', '--no-renames', mergeCommit, leaderSha);
        const untracked = [
          ...gitNulPaths(leaderWt, 'ls-files', '--others', '--exclude-standard'),
          ...gitNulPaths(leaderWt, 'ls-files', '--others', '--ignored', '--exclude-standard'),
        ];
        const collides = restored.some(path => untracked.some(other =>
          other === path || other.startsWith(`${path}/`) || path.startsWith(`${other}/`)));
        if (!collides) gitOutput(leaderWt, 'read-tree', '-m', '-u', mergeCommit, leaderSha);
      }
    } catch {
      // A mismatch or refused rollback leaves the original publication error actionable.
    }
    const detail = gitErrorText(err);
    return {
      status: 'blocked',
      worktreePath: leaderWt,
      detail: /local changes|would be overwritten|untracked|commit your changes/i.test(detail)
        ? `Commit or set aside your tracked changes.\n${detail}`
        : detail,
    };
  }
  return { status: 'advanced' };
}

function advanceLeader(
  repoRoot: string,
  leaderBranch: string,
  leaderSha: string,
  mergeCommit: string,
  hookConfig: string[] = [],
  publishedTree = repoRoot,
  workerSha?: string,
  onHookTip?: (hookTip: string) => void,
): LeaderAdvance {
  let leaderWt: string | undefined;
  try {
    leaderWt = leaderWorktreePath(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  const keepsHistory = (tip: string): boolean => {
    for (const base of workerSha ? [leaderSha, workerSha] : [leaderSha]) {
      try {
        gitOutput(repoRoot, 'merge-base', '--is-ancestor', '--', base, tip);
      } catch {
        return false;
      }
    }
    return true;
  };
  // Read the ref again right before the update: a reset during the merge must not be carried forward.
  if (gitRevParseHead(repoRoot, leaderBranch) !== leaderSha) return { status: 'moved' };
  if (!leaderWt) {
    try {
      gitOutput(repoRoot, 'update-ref', '-m', 'omc auto-merge', `refs/heads/${leaderBranch}`, mergeCommit, leaderSha);
    } catch (err) {
      let currentTip: string | undefined;
      try {
        currentTip = gitRevParseHead(repoRoot, leaderBranch);
      } catch {
        // Unknown ref state; report the update failure below.
      }
      if (currentTip !== undefined && currentTip !== leaderSha) return { status: 'moved' };
      return { status: 'blocked', detail: gitErrorText(err) };
    }
    // The ref-only path has no checkout update, so run the hook against the
    // candidate tree instead of repoRoot's stale or unrelated files.
    runPostMergeHook(publishedTree, hookConfig);
    // A post-merge hook can commit generated files on the detached scratch
    // tree. Revalidate that tip and publish it so the next refresh keeps it.
    let hookTip: string | undefined;
    try {
      hookTip = gitOutput(publishedTree, 'rev-parse', '--verify', 'HEAD^{commit}');
    } catch {
      hookTip = undefined;
    }
    const validHookTip = hookTip !== undefined && hookTip !== mergeCommit && keepsHistory(hookTip)
      ? hookTip
      : undefined;
    if (validHookTip !== undefined) {
      // Persist the hook tip before checking or updating the leader so a crash
      // or a locked ref keeps it for retry before the scratch tree is refreshed.
      onHookTip?.(validHookTip);
    }
    const currentTip = gitRevParseHead(repoRoot, leaderBranch);
    if (currentTip !== mergeCommit) {
      if (validHookTip !== undefined && currentTip === validHookTip) {
        return { status: 'advanced' };
      }
      return { status: 'moved' };
    }
    if (validHookTip === undefined) {
      return { status: 'advanced' };
    }
    try {
      gitOutput(repoRoot, 'update-ref', '-m', 'omc auto-merge', `refs/heads/${leaderBranch}`, validHookTip, mergeCommit);
      return { status: 'advanced' };
    } catch (err) {
      let after: string | undefined;
      try {
        after = gitRevParseHead(repoRoot, leaderBranch);
      } catch {
        // Unknown ref state; keep the pending hook tip for a later retry.
      }
      if (after === validHookTip) return { status: 'advanced' };
      if (after !== undefined && after !== mergeCommit) return { status: 'moved' };
      return { status: 'hook-blocked', hookTip: validHookTip, detail: gitErrorText(err) };
    }
  }
  return fastForwardLeaderWorktree(leaderWt, leaderBranch, leaderSha, mergeCommit);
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
  // Registration writes state one worker at a time. Keep pending publications
  // independently so registering a receiver first cannot erase the sender.
  const pendingFanOut = new Map<string, PendingPublication>();
  const pendingHookPublish = new Map<string, PendingHookPublication>();
  if (existsSync(persistedPath)) {
    try {
      const saved = JSON.parse(readFileSync(persistedPath, 'utf-8')) as PersistedState;
      const pending = saved.pendingFanOut;
      if (pending?.leaderBranch === leaderBranchName && pending.instanceId === config.instanceId) {
        for (const [name, tips] of Object.entries(pending.workers)) {
          if (tips && [tips.leaderSha, tips.workerSha, tips.candidate, ...Object.values(tips.receiverBases ?? {})].every(
            sha => typeof sha === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha),
          )) pendingFanOut.set(name, tips);
        }
      }
      const pendingHooks = saved.pendingHookPublish;
      if (pendingHooks?.leaderBranch === leaderBranchName && pendingHooks.instanceId === config.instanceId) {
        for (const [name, hook] of Object.entries(pendingHooks.workers ?? {})) {
          if (hook && [hook.leaderSha, hook.workerSha, hook.candidate, hook.hookTip].every(
            sha => typeof sha === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha),
          )) pendingHookPublish.set(name, hook);
        }
      }
    } catch {
      // Missing or unreadable state cannot establish a pending publication.
    }
  }
  const mutex = createMutex();
  let stopped = false;
  let polling = false;
  let paused = false;

  function persistState(): void {
    const payload: PersistedState = {
      lastShas: Object.fromEntries(
        Array.from(workers.values()).map((w) => [w.workerName, w.lastObservedSha]),
      ),
      ...(service ? { service } : {}),
      ...(pendingFanOut.size ? {
        pendingFanOut: { instanceId: config.instanceId, leaderBranch: leaderBranchName, workers: Object.fromEntries(pendingFanOut) },
      } : {}),
      ...(pendingHookPublish.size ? {
        pendingHookPublish: { instanceId: config.instanceId, leaderBranch: leaderBranchName, workers: Object.fromEntries(pendingHookPublish) },
      } : {}),
    };
    try {
      atomicWriteJson(persistedPath, payload);
    } catch {
      // Retain in-memory retries even when the state directory is unavailable.
    }
  }

  function logEvent(event: Omit<OrchestratorEvent, 'ts' | 'team'>): Promise<void> {
    return appendEvent(config.repoRoot, config.teamName, event).catch(() => undefined);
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

  function collectReceiverBases(workerName: string): Record<string, string> {
    const receiverBases: Record<string, string> = {};
    for (const other of workers.values()) {
      if (other.workerName !== workerName && other.baseSha) receiverBases[other.workerName] = other.baseSha;
    }
    return receiverBases;
  }

  function rememberPendingFanOut(workerName: string, tips: WorkerTips, candidate: string): void {
    pendingFanOut.set(workerName, { ...tips, candidate, receiverBases: collectReceiverBases(workerName) });
    persistState();
  }

  function publishPendingHookTip(pending: PendingHookPublication): HookPublishOutcome {
    let current: string;
    try {
      current = gitRevParseHead(config.repoRoot, leaderBranchName);
    } catch (err) {
      return { status: 'blocked', detail: gitErrorText(err) };
    }
    if (current === pending.hookTip) return { status: 'published' };
    if (current !== pending.candidate) {
      let contains = false;
      try {
        contains = isAncestor(pending.hookTip, current);
      } catch {
        contains = false;
      }
      if (contains) return { status: 'published' };
      return {
        status: 'moved',
        detail: `Leader branch ${leaderBranchName} moved from ${pending.candidate} to ${current} before post-merge hook commit ${pending.hookTip} could be published.`,
      };
    }
    let valid = false;
    try {
      valid = isAncestor(pending.leaderSha, pending.hookTip) && isAncestor(pending.workerSha, pending.hookTip);
    } catch {
      valid = false;
    }
    if (!valid) {
      return {
        status: 'moved',
        detail: `Post-merge hook commit ${pending.hookTip} no longer retains the merged history of ${leaderBranchName}.`,
      };
    }
    let leaderWt: string | undefined;
    try {
      leaderWt = leaderWorktreePath(config.repoRoot, leaderBranchName);
    } catch (err) {
      return { status: 'blocked', detail: gitErrorText(err) };
    }
    if (leaderWt) {
      // The hook already ran for this publication. Fast-forward the checkout
      // that now holds the leader without running it a second time.
      const landed = fastForwardLeaderWorktree(leaderWt, leaderBranchName, pending.candidate, pending.hookTip, true);
      if (landed.status === 'blocked') return { status: 'blocked', detail: landed.detail };
      if (landed.status !== 'advanced') {
        return { status: 'moved', detail: `Leader branch ${leaderBranchName} moved before post-merge hook commit ${pending.hookTip} could be published.` };
      }
      let after: string | undefined;
      try {
        after = gitRevParseHead(config.repoRoot, leaderBranchName);
      } catch {
        return { status: 'blocked', detail: `Could not verify ${leaderBranchName} after publishing ${pending.hookTip}.` };
      }
      if (after === pending.hookTip) return { status: 'published' };
      let contains = false;
      try {
        contains = isAncestor(pending.hookTip, after);
      } catch {
        contains = false;
      }
      if (contains) return { status: 'published' };
      if (after === pending.candidate) {
        return { status: 'blocked', detail: `Leader checkout at ${leaderWt} did not advance to post-merge hook commit ${pending.hookTip}.` };
      }
      return {
        status: 'moved',
        detail: `Leader branch ${leaderBranchName} moved from ${pending.candidate} to ${after} before post-merge hook commit ${pending.hookTip} could be published.`,
      };
    }
    try {
      gitOutput(config.repoRoot, 'update-ref', '-m', 'omc auto-merge', `refs/heads/${leaderBranchName}`, pending.hookTip, pending.candidate);
      return { status: 'published' };
    } catch (err) {
      let after: string | undefined;
      try {
        after = gitRevParseHead(config.repoRoot, leaderBranchName);
      } catch {
        // Unknown ref state; keep the pending hook tip for a later retry.
      }
      if (after === pending.hookTip) return { status: 'published' };
      if (after !== undefined && after !== pending.candidate) {
        return {
          status: 'moved',
          detail: `Leader branch ${leaderBranchName} moved from ${pending.candidate} to ${after} before post-merge hook commit ${pending.hookTip} could be published.`,
        };
      }
      return { status: 'blocked', detail: gitErrorText(err) };
    }
  }

  async function flushPendingHookPublishes(deadline?: number): Promise<PendingReason | undefined> {
    for (const [workerName, pending] of Array.from(pendingHookPublish.entries())) {
      if (!ownsService()) return undefined;
      const outcome = publishPendingHookTip(pending);
      const owner = workers.get(workerName);
      if (outcome.status === 'blocked') {
        const reason = `Post-merge hook commit could not be published: ${outcome.detail}`;
        if (owner) return reportBlocked(owner, reason);
        await logEvent({ type: 'publication_blocked', worker: workerName, reason });
        return 'publication-blocked';
      }
      if (outcome.status === 'moved') {
        pendingHookPublish.delete(workerName);
        persistState();
        if (owner) owner.consecutiveFailures += 1;
        await logEvent({ type: 'publication_blocked', worker: workerName, reason: outcome.detail });
        await appendToLeaderInbox(
          config.teamName,
          `## Auto-merge post-merge hook commit was not published\n\n${outcome.detail}`,
          config.cwd,
        ).catch(() => undefined);
        continue;
      }
      const receiverBases = collectReceiverBases(workerName);
      const publication: PendingPublication = {
        workerSha: pending.workerSha,
        leaderSha: pending.leaderSha,
        candidate: pending.candidate,
      };
      if (Object.keys(receiverBases).length > 0) {
        publication.receiverBases = receiverBases;
        publication.checkoutRequired = false;
        pendingFanOut.set(workerName, publication);
      }
      pendingHookPublish.delete(workerName);
      persistState();
      if (owner) {
        const result = await finishPublication(owner, publication, publication.candidate, deadline);
        if (result) return result;
      } else {
        await logEvent({
          type: 'merge_succeeded',
          worker: workerName,
          data: { mergeCommit: pending.candidate, targetSha: pending.workerSha },
        });
        if (deadline === undefined) await fanOutRebase(workerName, publication.receiverBases);
        if (pendingFanOut.get(workerName) === publication
          && (!publication.receiverBases || Object.keys(publication.receiverBases).length === 0)) {
          pendingFanOut.delete(workerName);
          persistState();
        }
      }
    }
    return undefined;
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

  function isInheritedTip(entry: WorkerEntry, workerSha: string): boolean {
    const inheritedSha = entry.rebaseBaseSha;
    if (!inheritedSha) return false;
    try {
      return isAncestor(workerSha, inheritedSha);
    } catch (err) {
      // A reset to a newly verified base can leave the previous rebase target unreachable.
      const object = execFileSync('git', ['cat-file', '--batch-check'], {
        cwd: config.repoRoot,
        input: inheritedSha + '\n',
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true,
      }).trim();
      if (object !== inheritedSha + ' missing') throw err;
      entry.rebaseBaseSha = undefined;
      if (entry.baseSha === inheritedSha) entry.baseSha = undefined;
      return false;
    }
  }

  function workerStatus(
    entry: WorkerEntry,
    tips: WorkerTips,
    freshWorktreeBaseSha?: string,
  ): 'integrated' | 'inherited' | 'eligible' | 'unknown' {
    const { workerSha, leaderSha } = tips;
    if (isAncestor(workerSha, leaderSha)) {
      entry.baseSha = workerSha;
      entry.consecutiveFailures = 0;
      entry.publicationBlocker = undefined;
      return 'integrated';
    }
    if (isInheritedTip(entry, workerSha)) return 'inherited';
    const baseSha = freshWorktreeBaseSha ?? entry.baseSha;
    if (baseSha && isAncestor(baseSha, workerSha) && isAncestor(baseSha, leaderSha)) {
      entry.baseSha = baseSha;
      return 'eligible';
    }
    return 'unknown';
  }

  // A newer publication can deliver a receiver while an older publication's
  // fan-out is still pending. Retire that delivery from every pending record so
  // replaying the older saved base cannot revive discarded leader history.
  function retireReceiver(workerName: string): boolean {
    let changed = false;
    for (const pending of pendingFanOut.values()) {
      if (pending.receiverBases && workerName in pending.receiverBases) {
        delete pending.receiverBases[workerName];
        changed = true;
      }
    }
    return changed;
  }

  async function fanOutRebase(triggeringWorker: string, receiverBases?: Record<string, string>): Promise<void> {
    for (const other of workers.values()) {
      if (stopped || !ownsService()) return;
      if (other.workerName === triggeringWorker) continue;
      const savedBase = receiverBases?.[other.workerName];
      if (receiverBases && !savedBase) continue;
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
        const status = workerStatus(other, tips, other.baseSha ?? savedBase);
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
          if (retireReceiver(other.workerName)) persistState();
          continue;
        }

        other.baseSha = undefined;
        const rebased = readTips(other);
        if (rebased.leaderSha === tips.leaderSha && isAncestor(tips.leaderSha, rebased.workerSha)) {
          other.baseSha = tips.leaderSha;
          other.rebaseBaseSha = tips.leaderSha;
        }
        if (retireReceiver(other.workerName)) persistState();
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

  async function reportBlocked(entry: WorkerEntry, reason: string): Promise<PendingReason> {
    entry.consecutiveFailures += 1;
    if (entry.publicationBlocker !== reason) {
      const notified = Array.from(workers.values()).some(worker => worker.publicationBlocker === reason);
      entry.publicationBlocker = reason;
      await logEvent({ type: 'publication_blocked', worker: entry.workerName, reason });
      if (!notified && ownsService()) {
        const message = `## Auto-merge blocked on ${leaderBranchName}\n\n${reason}\n\nWorker commits remain on their branches.`;
        await appendToLeaderInbox(config.teamName, message, config.cwd).catch(() => undefined);
      }
    }
    return 'publication-blocked';
  }

  async function reportLeaderBlocked(
    entry: WorkerEntry,
    leaderSha: string,
    workerSha: string,
    detail: string,
    worktreePath?: string,
  ): Promise<PendingReason> {
    // Count it as a failure so the poll interval backs off while the leader stays blocked.
    entry.consecutiveFailures += 1;
    const key = `${leaderSha}:${workerSha}`;
    if (entry.leaderBlockedKey !== key) {
      entry.leaderBlockedKey = key;
      await appendToLeaderInbox(config.teamName, formatLeaderBlockedMessage({
        workerName: entry.workerName,
        workerBranch: entry.workerBranch,
        leaderBranch: config.leaderBranch,
        worktreePath,
        detail,
      }), config.cwd).catch(() => undefined);
      await logEvent({ type: 'leader_blocked', worker: entry.workerName, reason: detail });
      await logEvent({ type: 'publication_blocked', worker: entry.workerName, reason: detail });
    }
    return 'leader-blocked';
  }

  async function finishPublication(
    entry: WorkerEntry,
    tips: WorkerTips,
    candidate: string,
    deadline?: number,
  ): Promise<PendingReason | undefined> {
    // A hook may amend the merge, replacing its SHA while retaining both histories.
    const published = gitRevParseHead(config.repoRoot, leaderBranchName);
    const integrated = (published === candidate && !pendingFanOut.has(entry.workerName))
      || (isAncestor(tips.leaderSha, published) && isAncestor(tips.workerSha, published));
    if (!integrated) {
      if (pendingFanOut.delete(entry.workerName)) persistState();
      return 'worker-base-unknown';
    }
    const pending = pendingFanOut.get(entry.workerName);
    const retrying = tips === pending;
    // On retry, preserve newer bases and leave unrelated tips unknown after restart.
    if (!retrying || (!entry.baseSha && entry.lastObservedSha === tips.workerSha)) entry.baseSha = tips.workerSha;
    entry.consecutiveFailures = 0;
    entry.publicationBlocker = undefined;
    if (retrying && deadline === undefined) {
      const before = Object.keys(pending.receiverBases ?? {}).length;
      await fanOutRebase(entry.workerName, pending.receiverBases);
      if (!canProcess(entry)) return 'drain-timeout';
      const remaining = Object.keys(pending.receiverBases ?? {}).length;
      if (!remaining) pendingFanOut.delete(entry.workerName);
      if (!remaining || remaining !== before) persistState();
      if (remaining) return 'publication-blocked';
    }
    await logEvent({
      type: 'merge_succeeded',
      worker: entry.workerName,
      data: { mergeCommit: candidate, targetSha: tips.workerSha },
    });

    if (!canProcess(entry, deadline)) return 'drain-timeout';
    if (deadline !== undefined) {
      const current = readTips(entry);
      observeTip(entry, current.workerSha);
      if (!isAncestor(current.workerSha, current.leaderSha)) return 'worker-base-unknown';
      entry.baseSha = current.workerSha;
    } else if (!retrying) {
      await fanOutRebase(entry.workerName);
    }
    return undefined;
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

  function leaderOperationBlocker(): string | undefined {
    let leaderWt: string | undefined;
    try {
      leaderWt = leaderWorktreePath(config.repoRoot, leaderBranchName);
    } catch {
      // A leader checkout that cannot take the update is reported when publication runs.
      return undefined;
    }
    return leaderWt ? leaderBlocker(leaderWt) : undefined;
  }

  async function processWorkerLocked(entry: WorkerEntry, deadline?: number): Promise<PendingReason | undefined> {
    return mutex(async () => {
      if (!canProcess(entry, deadline)) return 'drain-timeout';
      // Retry any persisted ref-only hook publication before touching the scratch tree.
      const hookFailure = await flushPendingHookPublishes(deadline);
      if (hookFailure) return hookFailure;
      // The worker can rewrite its .git file; host git in its worktree would then read a foreign repository's config and hooks.
      const foreign = untrustedWorktreeGit(config.repoRoot, entry.workerWorktreePath);
      if (foreign) {
        if (!refusedWorkers.has(entry.workerName)) {
          refusedWorkers.add(entry.workerName);
          console.warn(`[team] git refused for ${entry.workerName}: ${entry.workerWorktreePath}/.git names ${foreign}, not ${config.repoRoot}`);
        }
        return 'worker-base-unknown';
      }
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
        // Resume before idle/integrated checks can skip the already published worker.
        const pending = pendingFanOut.get(entry.workerName);
        if (pending && !draining) {
          if (pending.checkoutRequired !== false) {
            let leaderWt: string | undefined;
            try {
              leaderWt = leaderWorktreePath(config.repoRoot, leaderBranchName);
            } catch {
              return 'publication-blocked';
            }
            if (!leaderWt || gitOutput(leaderWt, 'branch', '--show-current') !== leaderBranchName) return 'publication-blocked';
          }
          const result = await finishPublication(entry, pending, pending.candidate);
          if (workerSha === pending.workerSha || !canProcess(entry)) return result;
          // A blocked receiver must not prevent publication of newer sender work.
          if (gitRevParseHead(config.repoRoot, entry.workerBranch) !== workerSha) return 'worker-base-unknown';
        }
        if (idle && workerSha === entry.baseSha) return;
        const tips = { workerSha, leaderSha: gitRevParseHead(config.repoRoot, leaderBranchName) };
        if (idle && tips.leaderSha === entry.lastCheckedLeaderSha) return;

        if (observeTip(entry, workerSha)) {
          await logEvent({ type: 'commit_observed', worker: entry.workerName, data: { sha: workerSha } });
          if (!canProcess(entry, deadline)) return 'drain-timeout';
          if (!tipsMatch(entry, tips)) return 'worker-base-unknown';
        }

        const rebaseDir = rebaseStateDir(wtPath);
        if (rebaseDir) {
          adoptRebase(entry, rebaseDir);
          if (isAncestor(workerSha, tips.leaderSha) || isInheritedTip(entry, workerSha)) return;
          return 'rebase-in-progress';
        }
        if (wasPaused) {
          await handleRebaseResolution(entry, workerSha, deadline);
          if (!canProcess(entry, deadline)) return 'drain-timeout';
          if (!tipsMatch(entry, tips)) return 'worker-base-unknown';
          if (isHookPaused(wtPath) || rebaseStateDir(wtPath)) return 'rebase-in-progress';
        }

        const status = workerStatus(entry, tips);
        if (status === 'integrated' || status === 'inherited' || (status === 'unknown' && !draining)) {
          entry.lastCheckedLeaderSha = tips.leaderSha;
          return status === 'unknown' ? 'worker-base-unknown' : undefined;
        }

        if (status === 'eligible') {
          const blocker = leaderOperationBlocker();
          if (blocker) return reportBlocked(entry, blocker);
          await logEvent({ type: 'merge_attempted', worker: entry.workerName, data: { targetSha: workerSha } });
          if (!tipsMatch(entry, tips)) return 'worker-base-unknown';
        }
        if (!canProcess(entry, deadline)) return 'drain-timeout';

        // The conflict preview reads attributes from the merger worktree.
        const configContext = leaderConfigContext(config.repoRoot, leaderBranchName, mergerPath);
        const mergeConfig = readMergeConfig(configContext);
        const conversions = conversionArgs(mergeConfig);
        let leaderWtBefore: string | undefined;
        try {
          leaderWtBefore = leaderWorktreePath(config.repoRoot, leaderBranchName);
        } catch {
          // A leader worktree that cannot take the update is reported when publication runs.
        }
        if (status === 'eligible') {
          // Detach even a legacy merger that still shares the leader branch.
          gitOutput(mergerPath, ...conversions, 'checkout', '--detach', '--force', tips.leaderSha);
        } else {
          // Refresh the scratch index and files without writing the shared leader ref.
          gitOutput(mergerPath, ...conversions, 'read-tree', '--reset', '-u', tips.leaderSha);
        }

        // Check the same commits even for unknown work, so drain can hand off actual conflicts.
        const conflicts = checkMergeConflicts(workerSha, tips.leaderSha, mergerPath, mergeConfig);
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
        const result = mergeWorkerBranch(entry.workerBranch, leaderBranchName, mergerPath, {
          ...tips,
          mergeOptions: gitOutput(configContext, 'config', '--default', '', '--get', `branch.${leaderBranchName}.mergeOptions`),
          mergeConfig,
          canMerge: () => !isHookPaused(wtPath) && !rebaseStateDir(wtPath)
            && !gitOutput(mergerPath, 'branch', '--show-current')
            && canProcess(entry, deadline),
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

        const candidate = result.mergeCommit;
        if (!candidate || !isAncestor(workerSha, candidate) || !isAncestor(tips.leaderSha, candidate)) {
          return 'worker-base-unknown';
        }

        // Keep the verified base on refusal so the same worker tip can be retried.
        try {
          const blocker = leaderOperationBlocker();
          if (blocker) return reportBlocked(entry, blocker);
        } catch (err) {
          return reportBlocked(entry, err instanceof Error ? err.message : String(err));
        }
        if (!tipsMatch(entry, tips)) {
          await logEvent({ type: 'publication_blocked', worker: entry.workerName, reason: 'Leader or worker tip changed.' });
          return 'worker-base-unknown';
        }
        if (rebaseStateDir(wtPath) || isHookPaused(wtPath)) return 'rebase-in-progress';
        if (!canProcess(entry, deadline)) return 'drain-timeout';

        let leaderWtAtMerge: string | undefined;
        try {
          leaderWtAtMerge = leaderWorktreePath(config.repoRoot, leaderBranchName);
        } catch (err) {
          return reportLeaderBlocked(entry, tips.leaderSha, workerSha, gitErrorText(err));
        }
        if (leaderWtBefore && leaderWtAtMerge !== leaderWtBefore) {
          const where = leaderWtAtMerge ?? leaderWtBefore ?? config.repoRoot;
          const branch = gitOutput(where, 'branch', '--show-current');
          const head = gitOutput(where, 'rev-parse', 'HEAD');
          return reportBlocked(entry, `Checkout changed during publication. Inspect ${branch || 'detached HEAD'} at ${head} ` +
            `and ${leaderBranchName} before continuing. The candidate was ${candidate}.`);
        }

        let hookTipPersisted = false;
        const landed = advanceLeader(
          config.repoRoot, leaderBranchName, tips.leaderSha, candidate, mergeConfig, mergerPath, tips.workerSha,
          (hookTip) => {
            pendingHookPublish.set(entry.workerName, {
              workerSha: tips.workerSha, leaderSha: tips.leaderSha, candidate, hookTip,
            });
            hookTipPersisted = true;
            persistState();
          },
        );
        if (landed.status === 'advanced' || landed.status === 'moved') {
          if (hookTipPersisted && pendingHookPublish.delete(entry.workerName)) persistState();
        }
        if (landed.status === 'hook-blocked') {
          return reportBlocked(entry, `Post-merge hook commit could not be published: ${landed.detail}`);
        }
        if (landed.status === 'moved') {
          await logEvent({ type: 'publication_blocked', worker: entry.workerName, reason: 'Leader or worker tip changed.' });
          return 'worker-base-unknown';
        }
        if (landed.status === 'blocked') {
          return reportLeaderBlocked(entry, tips.leaderSha, workerSha, landed.detail, landed.worktreePath);
        }
        entry.leaderBlockedKey = undefined;
        entry.baseSha = undefined;

        // A post-merge hook can move the leader checkout before publication returns.
        let leaderWtAfterPublish: string | undefined;
        try {
          leaderWtAfterPublish = leaderWorktreePath(config.repoRoot, leaderBranchName);
        } catch (err) {
          rememberPendingFanOut(entry.workerName, tips, candidate);
          return reportBlocked(entry, gitErrorText(err));
        }
        const checkedOut = leaderWtAfterPublish
          ? gitOutput(leaderWtAfterPublish, 'branch', '--show-current')
          : undefined;
        if ((leaderWtBefore && leaderWtAfterPublish !== leaderWtBefore)
          || (leaderWtAfterPublish !== undefined && checkedOut !== leaderBranchName)) {
          rememberPendingFanOut(entry.workerName, tips, candidate);
          const where = leaderWtAfterPublish ?? leaderWtBefore ?? config.repoRoot;
          const branch = checkedOut ?? gitOutput(where, 'branch', '--show-current');
          const head = gitOutput(where, 'rev-parse', 'HEAD');
          return reportBlocked(entry, `Checkout changed during publication. Inspect ${branch || 'detached HEAD'} at ${head} ` +
            `and ${leaderBranchName} before continuing. The candidate was ${candidate}.`);
        }
        return await finishPublication(entry, tips, candidate, deadline);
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
    // Audit dirty files before cadence can include them in an auto-commit.
    try {
      const status = gitOutput(entry.workerWorktreePath, 'status', '--porcelain');
      const dirtyFiles = status.split('\n').map((line) => line.trim().replace(/^\S+\s+/, '')).filter(Boolean);
      if (dirtyFiles.length > 0) {
        const audit = `## Auto-commit audit: the following files were modified during rebase pause and will be folded into the next auto-commit:\n${dirtyFiles.map((f) => `- \`${f}\``).join('\n')}`;
        await appendToInbox(config.teamName, entry.workerName, audit, config.cwd).catch(() => undefined);
      }
    } catch {
      // Status failed. Resume cadence if Git confirms there is no active rebase.
    }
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
          const status = workerStatus(
            entry,
            { workerSha: entry.lastObservedSha, leaderSha },
            freshWorktreeBaseSha,
          );
          // Leave any eligible work observed during registration for the first poll.
          if (status !== 'eligible') entry.lastCheckedLeaderSha = leaderSha;
        }
      } catch {
        // A live tip can be reconciled on a later poll or drain when Git is readable.
      }
      workers.set(workerName, entry);
      persistState();
    },

    async unregisterWorker(workerName: string): Promise<void> {
      if (!ownsService()) return;
      pendingFanOut.delete(workerName);
      for (const pending of pendingFanOut.values()) {
        if (pending.receiverBases) delete pending.receiverBases[workerName];
      }
      if (workers.delete(workerName)) persistState();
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
