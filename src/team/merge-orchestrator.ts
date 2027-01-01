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

import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, statSync, symlinkSync,
} from 'node:fs';
import { mkdir, appendFile } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

import { atomicWriteJson, ensureDirWithMode, validateResolvedPath } from './fs-utils.js';
import { safeRealpath } from '../lib/safe-realpath.js';
import { isRuntimeV2Enabled } from './runtime-flags.js';
import { sanitizeName } from './tmux-session.js';
import { teamOmcRoot } from './state-paths.js';
import { untrustedWorktreeGit, listTeamWorktrees, getWorktreePath, getBranchName, keptCommitRefs, listKeptCommits } from './git-worktree.js';
import { checkMergeConflicts, isGitSpace, mergeWorkerBranch, validateBranchName, configureHarnessMergeAttributes, removeHarnessMergeAttributes } from './merge-coordinator.js';
import { asciiLowerCase, canonicalConfigKey, configSettingsOverrides, createPostMergeSuppressedHookDir, gitConfigParameterWord, hookConfigOverrides, mergeConfigArgs, parseGitConfigSettings, postMergeHookConfigOverrides, type GitConfigOverrides, type GitConfigSetting, type HookSource } from './merge-config.js';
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
import { keepsRemovalOf } from './kept-removals.js';
import {
  carryingTipAt, loadCarriedCommits, loadCarryingTip, loadDroppedLeaderCommits, loadHeldWorkers, loadMergedTips, loadWithdrawnCommits, mergedTipRef, pendingMergeLanded,
  pinCarriedCommits, pinCarryingTip, pinDroppedLeaderCommits, pinHeldWorker, pinMergedTip, pinPendingMergedTip, pinWithdrawnCommits, unpinCarriedCommits,
  unpinHeldWorker, unpinMergedTip,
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

interface WithdrawnRecord {
  tip: string;
  /** Leader tip when the publication was withdrawn; without it only a worker holding the leader tip recovers. */
  base?: string;
}

/** Published tips that hold a worker back, and the leader commit a worker that drops them can start again from. */
interface LostDeliveries {
  tips: string[];
  base: string;
}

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
  baseShas?: Record<string, string>;
  withdrawnShas?: { instanceId?: string; leaderBranch: string; workers: Record<string, WithdrawnRecord | string> };
  lostDeliveries?: { instanceId?: string; leaderBranch: string; workers: Record<string, LostDeliveries> };
  /** Tips undone while landing, by the worker that published them. Like the merged-tip records, they outlive an instance. */
  withdrawnTipOwners?: { leaderBranch: string; tips: Record<string, string> };
  service?: { generation: number; attemptId: string; instanceId?: string };
  /** Notices about held workers that the leader already has, by worker name. */
  heldNotices?: Record<string, HeldNotice>;
  pendingFanOut?: { instanceId?: string; leaderBranch: string; workers: Record<string, PendingPublication> };
  /** Commits named above that no ref keeps, because Git refused it. Git may prune them while workers still hold parts. */
  unkeptShas?: string[];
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
  /** Configuration the last failed merge used. Another configuration makes the same tips worth a new try. */
  failedConfigKey?: string;
  /** Verified against live refs during this registration. */
  baseSha?: string;
  /** Upstream seen during our own rebase, which the worker did not contribute. */
  rebaseBaseSha?: string;
  rebase?: { originalSha: string; onto?: string };
  /** `${leaderSha}:${workerSha}` of the last leader-sync refusal reported to the leader inbox. */
  leaderBlockedKey?: string;
  /** `${leaderSha}:${workerSha}` of the last publication signature refusal reported to the leader inbox. */
  signatureBlockedKey?: string;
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
  /** Fan-out rebase failures and the poll cycle before retrying this receiver. */
  fanOutFailures?: number;
  fanOutRetryAt?: number;
  publicationBlocker?: string;
}

interface LeaderFetchCycle {
  leaderFetched: boolean;
}

type PendingPublication = WorkerTips & { candidate: string; receiverBases?: Record<string, string>; checkoutRequired?: boolean };

interface Lookalike {
  workerCommit: string;
  undoneCommit: string;
}

interface WorkerTips {
  workerSha: string;
  leaderSha: string;
}

type PendingReason = 'publication-blocked' | 'worker-base-unknown' | 'rebase-in-progress' | 'merge-conflict' | 'leader-blocked' | 'drain-timeout';

function backoffTicks(failures: number): number {
  return Math.min(30, Math.pow(2, failures));
}

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_DRAIN_TIMEOUT_MS = 10000;
const GIT_OUTPUT_MAX_BUFFER = 256 * 1024 * 1024;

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
  const stripped = asciiLowerCase(leaderBranch.replace(/^refs\/heads\//i, ''));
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
  | 'hook_commit_rejected'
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

// Rebase refuses tracked worktree or index changes unless rebase.autoStash handles them, and ignores submodules.
function rebaseWouldRefuseWorktree(worktreePath: string): boolean {
  try {
    if (gitOutput(worktreePath, 'config', '--bool', '--get', 'rebase.autoStash') === 'true') return false;
  } catch (err) {
    if ((err as { status?: number }).status !== 1) throw err; // A missing key is the only readable answer.
  }
  for (const args of [
    ['diff', '--quiet', '--ignore-submodules=all', 'HEAD', '--'],
    ['diff', '--cached', '--quiet', '--ignore-submodules=all', 'HEAD', '--'],
  ]) {
    try {
      gitOutput(worktreePath, ...args);
    } catch (err) {
      if ((err as { status?: number }).status === 1) return true;
      throw err;
    }
  }
  return false;
}

function gitOutputRaw(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
    maxBuffer: GIT_OUTPUT_MAX_BUFFER,
  });
}

function gitOutput(cwd: string, ...args: string[]): string {
  return gitOutputRaw(cwd, ...args).trim();
}

function gitConfigValue(cwd: string, key: string): string {
  const output = gitOutputRaw(cwd, 'config', '--null', '--default', '', '--get', key);
  return output.endsWith('\0') ? output.slice(0, -1) : output;
}

function gitOutputWithEnv(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
    maxBuffer: GIT_OUTPUT_MAX_BUFFER,
    env,
  }).trim();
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

const HOOKS_PATH_KEY = 'core.hookspath';
const OPTIONAL_PATH_PREFIX = ':(optional)';

/**
 * A relative private path such as .git/hooks or .git/merge-attrs means the
 * leader checkout's own Git directory. Forwarded to the scratch merger, where
 * .git is a file, it would find no file; turn it into the absolute path it has
 * in the leader checkout. Compare real paths so a symlinked checkout path still
 * matches the resolved Git directory, but keep a directory that is a symlink
 * outside the Git directory: that path is still inside the Git directory as
 * configured. Versioned paths (.husky, merge.attrs) stay relative so the
 * checkout that runs Git resolves them, and a linked worktree keeps native
 * resolution (no `.git/hooks`).
 */
function absoluteLeaderPrivatePath(cwd: string, value: string): string | undefined {
  if (!value || isAbsolute(value)) return undefined;
  // The file the leader checkout opens: `link/..` is the parent of the link target, not of the link.
  const resolved = cleanCheckoutPath(cwd, value).absolute;
  let gitDir: string;
  try {
    gitDir = safeRealpath(gitOutput(cwd, 'rev-parse', '--absolute-git-dir'));
  } catch {
    return undefined;
  }
  const insideGitDir = (candidate: string): boolean => {
    const pathInGitDir = relative(gitDir, candidate);
    return pathInGitDir !== '..' && !pathInGitDir.startsWith(`..${sep}`) && !isAbsolute(pathInGitDir);
  };
  if (!insideGitDir(safeRealpath(resolved)) && !insideGitDir(resolve(safeRealpath(cwd), value))) return undefined;
  return resolved;
}

function isInsidePath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * A config path without `.`, `..` and repeated separators. The filesystem
 * resolves `link/..` to the parent of the link target, so a symlink is followed
 * where a parent segment leaves it and kept otherwise: a program can depend on
 * the name it is started with. `tracked` holds the names Git may know the path
 * by inside the checkout: as written, and with every symlink followed (`.` is
 * the checkout itself). A relative path that leaves the checkout has none, even
 * if it returns later.
 */
function cleanCheckoutPath(cwd: string, path: string): { absolute: string; tracked: string[] } {
  const roots = [resolve(cwd), safeRealpath(cwd)];
  const insideRoot = (candidate: string): boolean => roots.some(root => isInsidePath(root, candidate));
  const absoluteInput = isAbsolute(path);
  let current = absoluteInput ? parse(path).root : roots[0];
  let stayedInside = true;
  for (const part of path.slice(absoluteInput ? current.length : 0).split(process.platform === 'win32' ? /[\\/]+/ : /\/+/)) {
    if (!part || part === '.') continue;
    current = part === '..' ? dirname(safeRealpath(current)) : join(current, part);
    if (!absoluteInput && !insideRoot(current)) stayedInside = false;
  }
  if (!stayedInside) return { absolute: current, tracked: [] };
  const tracked = [current, safeRealpath(current)].flatMap((candidate) => {
    const root = roots.find(value => isInsidePath(value, candidate));
    return root === undefined ? [] : [relative(root, candidate).split(sep).join('/') || '.'];
  });
  return { absolute: current, tracked: [...new Set(tracked)] };
}

function leaderTracksName(cwd: string, name: string): boolean {
  if (name === '.') return true;
  try {
    // The name is a path, not a pattern: `checks[1]` must not match a tracked `checks1`.
    gitOutput(cwd, '--literal-pathspecs', 'ls-files', '--error-unmatch', '--', name);
    return true;
  } catch {
    return false;
  }
}

function leaderTracksPath(cwd: string, path: string): boolean {
  return cleanCheckoutPath(cwd, path).tracked.some(name => leaderTracksName(cwd, name));
}

function treeTracksName(cwd: string, tree: string | undefined, name: string): boolean {
  if (!tree) return false;
  try {
    gitOutput(cwd, 'cat-file', '-e', `${tree}:${name === '.' ? '' : name}`);
    return true;
  } catch {
    return false;
  }
}

/** A path inside the checkout, relative to its root, with symlinks and `..` left for the checkout that opens it. */
function unresolvedCheckoutPath(cwd: string, path: string): string | undefined {
  const toSlashes = (value: string): string => process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  let name = toSlashes(path);
  if (isAbsolute(path)) {
    const root = [resolve(cwd), safeRealpath(cwd)].map(value => `${toSlashes(value)}/`).find(value => name.startsWith(value));
    if (root === undefined) return undefined;
    name = name.slice(root.length);
  }
  return name.split('/').filter(part => part && part !== '.').join('/') || undefined;
}

/**
 * Asks Git for one `tree:path` object record, using NUL-delimited input when Git supports `cat-file -Z`. Git before
 * 2.43 rejects -Z as a usage error; without it a newline-delimited request is used. The whole answer is kept, because
 * a link that leaves the tree has its target on the second line. A query that cannot be delimited that way is
 * undecidable (undefined), so callers fail closed.
 */
function catFileBatchCheck(cwd: string, tree: string, queryPath: string, symlinksEnabled: boolean): string | undefined {
  const query = `${tree}:${queryPath}`;
  const follow = symlinksEnabled ? ['--follow-symlinks'] : [];
  const normalize = (line: string): string => (line.startsWith(`${tree}:`) ? line.slice(tree.length + 1) : line);
  try {
    const output = execFileSync('git', ['cat-file', '--batch-check', '-Z', ...follow], {
      cwd,
      input: `${query}\0`,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    return output.split('\0').filter((part) => part !== '').map(normalize).join('\0');
  } catch (err) {
    const failure = err as { status?: unknown; stderr?: unknown };
    const stderr = String(failure.stderr ?? '');
    if (failure.status !== 129 && !/unknown (?:switch|option)|usage:/i.test(stderr)) throw err;
  }
  if (/[\r\n]/.test(query)) return undefined;
  const output = execFileSync('git', ['cat-file', '--batch-check', ...follow], {
    cwd,
    input: `${query}\n`,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  });
  return normalize(output.replace(/\n$/, ''));
}

/** True when the path exists in a checkout of `tree`, following the symlinks of that tree and not those on disk. */
function treeResolvesPath(cwd: string, tree: string | undefined, path: string | undefined, symlinksEnabled = true): boolean {
  if (!tree || !path) return false;
  try {
    const object = catFileBatchCheck(cwd, tree, path, symlinksEnabled);
    // A newline path cannot be delimited without -Z: keep treating it as tracked so it is not moved to the leader.
    if (object === undefined) return true;
    return object.split('\0').some((part) => /^[0-9a-f]+ (?:blob|tree) \d+$/.test(part));
  } catch {
    return false; // Git refuses a path that leaves the repository.
  }
}

/**
 * Where a checkout of `tree` finds the path: 'tree' for a versioned file or directory, or the absolute path that the
 * symlinks of the tree lead to in the leader's Git directory, among its untracked files or outside the checkout.
 * Undefined when the tree has neither the path nor a symlink on it.
 */
function treePathLocation(cwd: string, tree: string | undefined, path: string | undefined, symlinksEnabled = true): string | undefined {
  if (!tree || !path) return undefined;
  if (treeResolvesPath(cwd, tree, path, symlinksEnabled)) return 'tree';
  const rest = path.split('/');
  const followed: string[] = [];
  let links = 0;
  /** Continues at an absolute path if it is inside the checkout, and returns it otherwise. */
  const enter = (target: string): string | undefined => {
    // Follow symlinks on disk before `..`, as the filesystem does: `link/..` is the parent of the link target.
    const resolved = cleanCheckoutPath(cwd, target).absolute;
    const inside = unresolvedCheckoutPath(cwd, resolved);
    if (inside === undefined) return resolved;
    rest.splice(0, rest.length, ...inside.split('/'));
    followed.length = 0;
    return undefined;
  };
  while (rest.length > 0) {
    const part = rest.shift()!;
    if (!part || part === '.') continue;
    if (part === '..') {
      if (followed.pop() !== undefined) continue;
      if (links === 0) return undefined;
      const outside = enter([safeRealpath(cwd), '..', ...rest].join('/'));
      if (outside !== undefined) return outside;
      continue;
    }
    if (followed.length === 0 && part === '.git') return absoluteLeaderPrivatePath(cwd, ['.git', ...rest].join('/'));
    followed.push(part);
    const name = followed.join('/');
    try {
      if (!gitOutput(cwd, '--literal-pathspecs', 'ls-tree', '--full-tree', tree, '--', name).startsWith('120000 ')) continue;
      // With core.symlinks off Git materializes a 120000 entry as a plain file and never follows it.
      if (!symlinksEnabled) return undefined;
      const target = gitOutputRaw(cwd, 'cat-file', 'blob', `${tree}:${name}`);
      links += 1;
      if (links > 40) return undefined;
      if (isAbsolute(target)) {
        const outside = enter([target, ...rest].join('/'));
        if (outside !== undefined) return outside;
        continue;
      }
      followed.pop();
      rest.unshift(...target.split('/'));
    } catch {
      return undefined;
    }
  }
  if (links === 0) return undefined;
  const name = followed.join('/');
  return treeResolvesPath(cwd, tree, name, symlinksEnabled) ? 'tree' : join(safeRealpath(cwd), name);
}

/**
 * The hooks path when the merge decides whether it is versioned or where a symlink on it leads. Hooks run
 * after the merge updated the files, so the worker's version counts if the worker changed it, and the leader's otherwise.
 */
function mergedHooksPath(cwd: string, path: string, incomingTree: string | undefined, symlinksEnabled = true): string | undefined {
  const unresolved = unresolvedCheckoutPath(cwd, path);
  const incoming = treePathLocation(cwd, incomingTree, unresolved, symlinksEnabled);
  let base: string | undefined;
  if (incomingTree && unresolved) {
    try {
      base = gitOutput(cwd, 'merge-base', '--', 'HEAD', incomingTree);
    } catch {
      // Without a common commit, everything in the incoming tree is new.
    }
  }
  const changed = incoming !== treePathLocation(cwd, base, unresolved, symlinksEnabled);
  if (changed && incoming === 'tree') return unresolved;
  const current = treePathLocation(cwd, 'HEAD', unresolved, symlinksEnabled);
  // The worker deleted the path, so the merged checkout has no hooks there.
  if (changed && incoming === undefined && current !== undefined) return unresolved;
  const location = changed ? incoming : current;
  if (location === undefined || location === 'tree') return undefined;
  // One side can have the symlink and the other the versioned directory it leads to.
  const target = unresolvedCheckoutPath(cwd, location);
  return [incomingTree, 'HEAD'].some(tree => treeResolvesPath(cwd, tree, target, symlinksEnabled)) ? target : location;
}

function treeTracksPath(cwd: string, tree: string | undefined, path: string, symlinksEnabled = true): boolean {
  if (!tree) return false;
  if (treeResolvesPath(cwd, tree, unresolvedCheckoutPath(cwd, path), symlinksEnabled)) return true;
  return cleanCheckoutPath(cwd, path).tracked.some(name => treeTracksName(cwd, tree, name));
}

/** Whether the `..` parts of a path lead above the directory it starts from, when none of its other parts is a link. */
function leavesStart(parts: string[]): boolean {
  let depth = 0;
  return parts.some((part) => {
    if (part === '..') depth -= 1;
    else if (part && part !== '.') depth += 1;
    return depth < 0;
  });
}

/**
 * An absolute path that enters the leader checkout from outside, through a link or after `..` left the checkout,
 * rewritten to start at the checkout. Undefined when it does not enter. The links after that point stay in the path,
 * because a merge can change where versioned links lead.
 */
function pathFromOutside(cwd: string, path: string): string | undefined {
  const split = (value: string): string[] => value.split(process.platform === 'win32' ? /[\\/]/ : '/');
  const root = safeRealpath(cwd);
  let current = parse(path).root;
  const rest = split(path.slice(current.length));
  let links = 0;
  while (current !== root || leavesStart(rest)) {
    const part = rest.shift();
    if (part === undefined) return undefined;
    if (!part || part === '.') continue;
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        current = next;
        continue;
      }
      links += 1;
      if (links > 40) return undefined;
      const target = readlinkSync(next);
      const targetRoot = isAbsolute(target) ? parse(target).root : '';
      if (targetRoot) current = targetRoot;
      rest.unshift(...split(target.slice(targetRoot.length)));
    } catch {
      return undefined; // Nothing is there, so the path does not reach the checkout.
    }
  }
  return [root, ...rest].join('/');
}

/** The path of an absolute config path inside the leader checkout, keeping `..` and links for tree resolution. */
function absoluteLeaderRelativePath(cwd: string, path: string): string | undefined {
  if (!isAbsolute(path)) return undefined;
  const unresolved = unresolvedCheckoutPath(cwd, path);
  if (unresolved !== undefined) return unresolved === '..' || unresolved.startsWith('../') ? undefined : unresolved;
  const toSlashes = (value: string): string => process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  const trimmed = toSlashes(path).replace(/\/+$/, '');
  const roots = [resolve(cwd), safeRealpath(cwd)].map(value => toSlashes(value).replace(/\/+$/, ''));
  return roots.includes(trimmed) ? '.' : undefined;
}

/** Output of the placeholder that stands in for a merge driver, so a file that a driver decides counts as changed. */
const PLACEHOLDER_MERGE_DRIVER = 'echo omc-merge-driver > %A';

/** The settings of a trial merge, with `driver` in place of each configured merge driver. It never runs filters. */
function trialMergeSettings(cwd: string, driver: (command: string) => string): GitConfigSetting[] {
  const settings: GitConfigSetting[] = [{ key: 'merge.renormalize', value: 'false' }]; // Renormalizing runs filter commands.
  let output = '';
  try {
    output = gitOutputRaw(cwd, 'config', '--null', '--get-regexp', '^(core\\.attributesfile|merge\\..+\\.driver)$');
  } catch (err) {
    if ((err as { status?: number }).status !== 1) throw err; // 1 means no matching keys.
  }
  for (const setting of parseGitConfigSettings(output)) {
    if (setting.key.toLowerCase() !== 'core.attributesfile') {
      settings.push({ key: setting.key, value: setting.value ? driver(setting.value) : setting.value });
    } else if (setting.value && !isAbsolute(setting.value) && !gitExpandsConfigPath(setting.value)) {
      settings.push({ key: setting.key, value: cleanCheckoutPath(cwd, setting.value).absolute });
    }
  }
  return settings;
}

/**
 * The tree of the merge result of HEAD and `incomingTree`, or undefined when Git cannot compute it. Git runs merge
 * drivers for this too, and puts their temporary files in its directory, so it runs in an empty one with placeholders.
 */
function mergedResultTree(cwd: string, incomingTree: string): string | undefined {
  const scratch = mkdtempSync(join(tmpdir(), 'omc-trial-merge-'));
  try {
    const gitDir = gitOutput(cwd, 'rev-parse', '--absolute-git-dir');
    return trialMergeTree(scratch, gitDir, 'HEAD', incomingTree, trialMergeSettings(cwd, () => PLACEHOLDER_MERGE_DRIVER));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The tree that `git merge-tree` writes for two commits, also with conflicts, or undefined when it cannot write one. */
function trialMergeTree(
  worktree: string, gitDir: string, head: string, incomingTree: string, settings: GitConfigSetting[], strategyOptions: string[] = [],
): string | undefined {
  // Command-line settings follow inherited GIT_CONFIG_PARAMETERS and GIT_CONFIG_COUNT, so these settings win.
  const config = configSettingsOverrides(settings);
  try {
    const output = execFileSync('git', [...config.args, 'merge-tree', '--write-tree', '--no-messages', ...strategyOptions.flatMap(option => ['-X', option]), head, incomingTree], {
      cwd: worktree, encoding: 'utf-8', stdio: 'pipe', windowsHide: true,
      env: { ...process.env, ...config.env, GIT_DIR: gitDir, GIT_WORK_TREE: worktree },
    });
    return output.split('\n')[0]?.trim() || undefined;
  } catch (err) {
    const failure = err as { status?: unknown; stdout?: unknown };
    if (failure.status !== 1 || !failure.stdout) return undefined;
    const tree = String(failure.stdout).split('\n')[0]?.trim();
    return tree && OBJECT_SHA.test(tree) ? tree : undefined;
  }
}

/** The merge strategies, in the order that Git tries them, and strategy options for the branch checked out at `cwd`. */
function leaderMergeStrategy(cwd: string): { names: string[]; options: string[] } {
  const strategy = { names: [] as string[], options: [] as string[] };
  const branch = gitOutput(cwd, 'branch', '--show-current');
  const words = splitGitCommandLine(branch ? gitConfigValue(cwd, `branch.${branch}.mergeOptions`) : '');
  const parsed = words && parseMergeOptions(words, (name, negated, value) => {
    const list = name === 's' || name === 'strategy' ? 'names' : name === 'X' || name === 'strategy-option' ? 'options' : undefined;
    if (!list) return;
    if (negated) strategy[list] = [];
    else if (value) strategy[list].push(value.text);
  });
  if (!parsed) return { names: [], options: [] };
  if (strategy.names.length === 0) strategy.names = gitConfigValue(cwd, 'pull.twohead').split(/\s+/).filter(Boolean);
  return strategy;
}

/**
 * The settings of a merge that renormalizes files, with the filter commands where the real merge runs them. None when
 * renormalizing is off, by merge.renormalize or a strategy option.
 */
function renormalizeSettings(
  cwd: string, mergerRoot: string, incomingTree: string, commandDirectory: AutoMergeCommandDirectory, strategyOptions: string[],
): GitConfigSetting[] {
  let settings: GitConfigSetting[];
  try {
    settings = parseGitConfigSettings(gitOutputRaw(cwd, 'config', '--null', '--get-regexp',
      '^(merge\\.renormalize|core\\.(autocrlf|eol|safecrlf)|filter\\..+\\.(clean|smudge|process|required))$'));
  } catch (err) {
    if ((err as { status?: number }).status === 1) return []; // No matching keys.
    throw err;
  }
  const renormalize = settings.filter(({ key }) => canonicalConfigKey(key) === 'merge.renormalize').at(-1);
  const option = strategyOptions.filter(name => /^(?:no-)?renormalize$/.test(name)).at(-1);
  if (option ? option !== 'renormalize' : !renormalize || !gitConfigBoolean(renormalize.value ?? undefined)) return [];
  return settings.map((setting) => {
    const kind = setting.value ? leaderPathKind(canonicalConfigKey(setting.key), 'openpgp') : undefined;
    const value = kind && leaderConfigPath(cwd, kind, setting.value!, mergerRoot, incomingTree, commandDirectory);
    return value ? { key: setting.key, value } : setting;
  });
}

/** The last result of drivenResultTree(). The settings are read several times for one merge. */
let lastDrivenResult: { key: string; tree: string } | undefined;

/**
 * The tree of the merge result with the configured merge drivers, the strategy options and, where the merge renormalizes, the
 * filters. They run in the merger checkout as in the real merge. Undefined when none is configured or Git cannot compute it.
 */
function drivenResultTree(
  cwd: string, mergerRoot: string, incomingTree: string, commandDirectory: AutoMergeCommandDirectory, strategyOptions: string[],
): string | undefined {
  let drivers = false;
  const settings = trialMergeSettings(cwd, (command) => {
    drivers = true;
    return leaderConfigPath(cwd, 'merge-driver', command, mergerRoot, incomingTree, commandDirectory) ?? command;
  });
  const renormalize = renormalizeSettings(cwd, mergerRoot, incomingTree, commandDirectory, strategyOptions);
  if ((!drivers && renormalize.length === 0 && strategyOptions.length === 0) || !existsSync(mergerRoot)) return undefined;
  settings.push(...renormalize);
  const head = gitOutput(cwd, 'rev-parse', 'HEAD');
  // A tracked driver program comes from the commit that the merger has checked out.
  const key = JSON.stringify([mergerRoot, gitOutput(mergerRoot, 'rev-parse', 'HEAD'), head, incomingTree, settings, strategyOptions]);
  if (lastDrivenResult?.key === key) return lastDrivenResult.tree;
  const tree = trialMergeTree(mergerRoot, gitOutput(mergerRoot, 'rev-parse', '--absolute-git-dir'), head, incomingTree, settings, strategyOptions);
  if (tree !== undefined) lastDrivenResult = { key, tree };
  return tree;
}

/** What a checkout of `tree` has at `path`, following tracked links when the checkout honors them. */
function treePathContentKey(cwd: string, tree: string, path: string, symlinksEnabled: boolean): string | undefined {
  return catFileBatchCheck(cwd, tree, path === '.' ? '' : path, symlinksEnabled);
}

/** The tracked links below `path` in `tree`. A hook can be a link to a versioned file outside the hooks folder. */
function trackedLinksBelow(cwd: string, tree: string, path: string): string[] {
  // The path can contain `..` and links, which a pathspec would not follow, so the directory is looked up first.
  const key = treePathContentKey(cwd, tree, path, true);
  const directory = key === undefined ? undefined : /^([0-9a-f]+) tree \d+$/.exec(key)?.[1];
  if (directory === undefined) return [];
  return gitOutputRaw(cwd, 'ls-tree', '-r', '-z', '--full-tree', directory).split('\0')
    .filter(entry => entry.startsWith('120000 '))
    .map(entry => `${path === '.' ? '' : `${path}/`}${entry.slice(entry.indexOf('\t') + 1)}`);
}

/** Whether the merge changes, adds or deletes anything versioned at an absolute hooks path in the leader. */
function versionedHooksFolderChanged(
  cwd: string,
  relativePath: string,
  incomingTree: string | undefined,
  symlinksEnabled: boolean,
  mergerRoot: string,
  commandDirectory: AutoMergeCommandDirectory,
): boolean {
  if (!incomingTree) return false;
  const strategy = leaderMergeStrategy(cwd);
  // This strategy keeps all files of the leader and always succeeds, so Git tries no other one after it.
  const ours = strategy.names.indexOf('ours');
  if (ours === 0) return false;
  // A trial merge cannot run another strategy than the default. A later `ours` needs a conflict, which goes to the worker instead.
  const isDefault = strategy.names.slice(0, ours > 0 ? ours : undefined).every(name => name === 'ort' || name === 'recursive');
  const differs = (left: string, right: string): boolean => {
    const paths = symlinksEnabled ? [relativePath, ...trackedLinksBelow(cwd, left, relativePath)] : [relativePath];
    return paths.some((path) => {
      const leftKey = treePathContentKey(cwd, left, path, symlinksEnabled);
      const rightKey = treePathContentKey(cwd, right, path, symlinksEnabled);
      return leftKey === undefined || rightKey === undefined || leftKey !== rightKey;
    });
  };
  const mergedTree = mergedResultTree(cwd, incomingTree);
  if (mergedTree !== undefined) {
    if (!differs('HEAD', mergedTree)) return false;
    // The change can come from the settings of the trial alone: a driver or a filter can keep the leader's hooks.
    const driven = drivenResultTree(cwd, mergerRoot, incomingTree, commandDirectory, isDefault ? strategy.options : []);
    return driven === undefined || differs('HEAD', driven);
  }
  // Git before 2.38 cannot write the merged tree. The merge keeps the leader's hooks when the incoming side did not change them.
  if (!differs('HEAD', incomingTree)) return false;
  let base: string;
  try {
    base = gitOutput(cwd, 'merge-base', 'HEAD', incomingTree);
  } catch (err) {
    if ((err as { status?: number }).status === 1) return true;
    throw err;
  }
  return differs(base, incomingTree);
}

/**
 * A working-tree config path (attributes, excludes or template). An untracked
 * or ignored file exists only in the leader checkout, so it must be resolved
 * there; a versioned path stays relative so the candidate checkout resolves it
 * (a worker can update a tracked attributes or template file).
 */
function absoluteLeaderTreePath(cwd: string, path: string, incomingTree?: string): string | undefined {
  const privatePath = absoluteLeaderPrivatePath(cwd, path);
  if (privatePath !== undefined) return privatePath;
  const resolved = cleanCheckoutPath(cwd, path).absolute;
  if (existsSync(resolved) && !leaderTracksPath(cwd, path) && !treeTracksPath(cwd, incomingTree, path)) return resolved;
  return undefined;
}

type LeaderPathKind = 'tree-path' | 'leader-path' | 'hooks-path' | 'program-path' | 'signing-key' | 'filter-command' | 'filter-process' | 'merge-driver' | 'default-key-command';

/**
 * Git settings forwarded by readMergeConfig() whose values are paths or
 * program paths. Git resolves a relative config pathname (core.hooksPath,
 * core.attributesFile, gpg.ssh.allowedSignersFile, gpg.ssh.revocationFile)
 * against the process working directory after expanding `~` and
 * `%(prefix)/`; a program pathname (gpg.program, gpg.<format>.program) is
 * executed directly and only looks in PATH when it has no path separator.
 * `user.signingKey` names a key file for SSH signing unless it is a literal key.
 * `gpg.ssh.defaultKeyCommand` is split into words and executed without a shell.
 */
function leaderPathKind(key: string, gpgFormat: string): LeaderPathKind | undefined {
  if (key === HOOKS_PATH_KEY) return 'hooks-path';
  if (key === 'core.attributesfile' || key === 'core.excludesfile' || key === 'commit.template') return 'tree-path';
  if (key === 'gpg.ssh.allowedsignersfile' || key === 'gpg.ssh.revocationfile') return 'leader-path';
  if (key === 'gpg.program' || /^gpg\.(?:[^.]+\.)?program$/.test(key)) return 'program-path';
  if (key === 'gpg.ssh.defaultkeycommand') return 'default-key-command';
  if (key === 'user.signingkey' && gpgFormat === 'ssh') return 'signing-key';
  if (/^filter\..+\.(?:clean|smudge)$/.test(key)) return 'filter-command';
  if (/^filter\..+\.process$/.test(key)) return 'filter-process';
  if (/^merge\..+\.driver$/.test(key)) return 'merge-driver';
  return undefined;
}

function hasPathSeparator(value: string): boolean {
  return value.includes('/') || (sep === '\\' && value.includes('\\'));
}

type AutoMergeCommandDirectory = 'auto' | 'leader' | 'merge';

/**
 * The checkout filter commands, merge drivers and default-key commands run in.
 * `auto` runs them from the leader only for a literal leader-only path, `leader`
 * always does, and `merge` never does.
 */
function autoMergeCommandDirectory(cwd: string): AutoMergeCommandDirectory {
  let output: string;
  try {
    output = gitOutputRaw(cwd, 'config', '--null', '--get', 'omc.autoMergeCommandDirectory');
  } catch (err) {
    if ((err as { status?: number }).status === 1) return 'auto';
    throw err;
  }
  const value = output === '' ? undefined : output.replace(/\0$/, '');
  if (value === undefined) return 'auto';
  const normalized = asciiLowerCase(value);
  if (normalized === 'auto' || normalized === 'leader' || normalized === 'merge') return normalized;
  throw new Error(
    `Unknown omc.autoMergeCommandDirectory value "${value}": allowed values are auto, leader, and merge.`,
  );
}

/**
 * Words split like sh does for whitespace, quotes, backslash and operators. Quoted text can be a script, so it is
 * split again, unless the whole word is a path: `"my file.txt"` does not name `file.txt`.
 */
function shellWords(command: string, isPath: (word: string) => boolean): string[] {
  const words: string[] = [];
  const scan = (text: string, depth: number): void => {
    let word = '';
    let quoted: string[] = [];
    const flush = (): void => {
      if (word) words.push(word);
      if (quoted.length > 0 && depth < 16 && !isPath(word)) for (const content of quoted) scan(content, depth + 1);
      word = '';
      quoted = [];
    };
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]!;
      if (isGitSpace(char) || ';&|()<>'.includes(char)) {
        flush();
        continue;
      }
      if (char === '\\') {
        if (text[index + 1] === '\n') {
          index += 1;
        } else if (index + 1 < text.length) {
          word += text[index + 1]!;
          index += 1;
        }
        continue;
      }
      if (char === "'" || char === '"') {
        const quote = char;
        let content = '';
        index += 1;
        for (; index < text.length; index += 1) {
          const inner = text[index]!;
          if (inner === '\\' && quote === '"') {
            const next = text[index + 1];
            if (next === '\n') {
              index += 1;
            } else if (next !== undefined && '\\"$`'.includes(next)) {
              content += next;
              index += 1;
            } else {
              content += inner;
            }
            continue;
          }
          if (inner === quote) break;
          content += inner;
        }
        word += content;
        quoted.push(content);
        continue;
      }
      word += char;
    }
    flush();
  };
  scan(command, 0);
  return words;
}

/** Whether a word is a literal relative path to a file only the leader checkout has. */
function isLeaderOnlyCommandPath(cwd: string, word: string, incomingTree?: string): boolean {
  if (!word || isAbsolute(word) || word.startsWith('~') || word.startsWith('-') || word.includes('://') || word.includes('\0')) {
    return false;
  }
  let path = word;
  while (path.startsWith('./')) path = path.slice(2);
  if (!path || path === '.git' || path.endsWith('/.git')) return false;
  if (path.startsWith('.git/')) {
    return !/[*?\[]/.test(path) || existsSync(join(cwd, path));
  }
  const resolved = cleanCheckoutPath(cwd, word);
  if (!existsSync(resolved.absolute)) return false;
  // A path that leaves the checkout, such as ../tools/clean, only resolves from the leader.
  if (resolved.tracked.length === 0) return !/^[./]+$/.test(word);
  if (leaderTracksPath(cwd, word)) return false;
  if (treeTracksPath(cwd, 'HEAD', word)) return false;
  return !treeTracksPath(cwd, incomingTree, word);
}

/** Whether a word names a path in the leader checkout or in a tree the merge uses. */
function isKnownCheckoutPath(cwd: string, word: string, incomingTree?: string): boolean {
  if (!word || word.includes('\0')) return false;
  return existsSync(cleanCheckoutPath(cwd, word).absolute)
    || leaderTracksPath(cwd, word) || treeTracksPath(cwd, 'HEAD', word) || treeTracksPath(cwd, incomingTree, word);
}

function commandMentionsLeaderLiteralPath(cwd: string, command: string, incomingTree?: string): boolean {
  // An option or assignment can hold the path after `=`, as in --file=.git/extra.
  const candidates = (word: string): string[] => [word, word.slice(word.indexOf('=') + 1)];
  return shellWords(command, word => candidates(word).some(path => isKnownCheckoutPath(cwd, path, incomingTree)))
    .some(word => candidates(word).some(path => isLeaderOnlyCommandPath(cwd, path, incomingTree)));
}

function shellQuotePath(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Git runs filters and merge drivers with sh, so give it a POSIX path on Windows. */
function leaderCommandDirectory(cwd: string): string {
  return process.platform === 'win32' ? cwd.replace(/\\/g, '/') : cwd;
}

/**
 * Run a command chained in the leader checkout instead of rewriting its words.
 * Git exports the worktree's Git environment to filters and merge drivers; the
 * merger's GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE would keep child Git commands
 * on the scratch checkout, so start in the same checkout native Git uses and
 * clear them before running the user's command.
 */
function enterLeaderCommandPrefix(cwd: string): string {
  return `cd ${shellQuotePath(leaderCommandDirectory(cwd))} || exit 1; unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE; `;
}

/**
 * Prefix a command Git splits into words and runs without a shell. The
 * configured words stay unchanged after the wrapper; sh receives them as
 * "$@" and runs them from the leader checkout.
 */
function leaderShellCommandPrefix(cwd: string): string | undefined {
  let execPath: string;
  try {
    execPath = gitOutput(cwd, '--exec-path');
  } catch {
    return undefined;
  }
  const shell = findGitShell(cwd, execPath, process.env.PATH ?? '');
  if (!shell) return undefined;
  const script = `${enterLeaderCommandPrefix(cwd)}exec "$@"`;
  return `${shellQuotePath(shell)} -c "${script.replace(/[\\\"]/g, '\\$&')}" sh`;
}

/** A path that every shell reads as one plain word, however many of them parse the command, and that Git leaves alone. */
const PLAIN_SHELL_PATH = /^(?!-)[\w./:@+,-]+$/;

const temporaryMergerLinks = new Map<string, string>();

/** A directory outside the leader checkout whose name is plain, for a leader that has no plain path to its Git directory. */
function temporaryMergerLink(mergerRoot: string): string {
  const known = temporaryMergerLinks.get(mergerRoot);
  if (known !== undefined && existsSync(dirname(known))) return known;
  const parent = [tmpdir(), '/tmp'].map(leaderCommandDirectory).find((path) => PLAIN_SHELL_PATH.test(path) && existsSync(path));
  if (parent === undefined) {
    throw new Error('A merge driver that runs in the leader checkout needs a temporary directory without spaces or shell characters in its path');
  }
  const dir = mkdtempSync(`${parent}/omc-merger-`);
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  const link = `${dir}/merger`;
  temporaryMergerLinks.set(mergerRoot, link);
  return link;
}

/**
 * The merger directory as a merge driver in the leader checkout names it, always a plain shell word: a driver can hand
 * its placeholders to another shell (`sh -c '...%A'`), so no quoting fits every place. When the direct path is not plain,
 * a link to the merger stands in for it.
 */
function plainMergerPath(leaderRoot: string, mergerRoot: string): string | undefined {
  const leader = safeRealpath(leaderRoot);
  const merger = safeRealpath(mergerRoot);
  const fromLeader = (path: string): string => relative(leader, path).split(sep).join('/');
  const direct = fromLeader(merger);
  if (!direct) return undefined;
  if (PLAIN_SHELL_PATH.test(direct)) return `${direct}/`;
  const name = createHash('sha256').update(merger).digest('hex').slice(0, 16);
  const inGitDir = join(safeRealpath(gitOutput(leaderRoot, 'rev-parse', '--absolute-git-dir')), 'omc-auto-merge', name);
  const viaGitDir = fromLeader(inGitDir);
  const plain = PLAIN_SHELL_PATH.test(viaGitDir);
  const link = plain ? inGitDir : temporaryMergerLink(merger);
  if (safeRealpath(link) !== merger) {
    mkdirSync(dirname(link), { recursive: true });
    rmSync(link, { force: true });
    symlinkSync(merger, link, process.platform === 'win32' ? 'junction' : 'dir');
  }
  return `${plain ? viaGitDir : link}/`;
}

/**
 * Put the merger path in front of %O, %A and %B, which Git replaces with bare file names (ll-merge.c). An escape in
 * `\%A` applies to what Git puts there, so the path goes before it. %% and the other placeholders stay as they are.
 */
function prefixMergeDriverTemporaries(command: string, merger: string): string {
  return command.replace(/%%|\\\\|\\?%[OAB]/g, (match) => (/[OAB]$/.test(match) ? `${merger}${match}` : match));
}

/** Values Git expands itself without consulting the checkout directory. */
function gitExpandsConfigPath(path: string): boolean {
  return path.startsWith('~') || path.startsWith('%(prefix)/');
}

/**
 * Translate a path value read from the leader's config context into the path
 * that resolves to the same file when the merger worktree runs Git. Leave
 * absolute paths, Git-expanded paths, PATH program names and literal SSH keys
 * alone. `:(optional)` is part of Git's config pathname syntax, not the path.
 *
 * Filter, merge-driver and default-key commands follow
 * omc.autoMergeCommandDirectory: `leader` always runs them in the leader
 * checkout, `merge` never does, and `auto` runs them there only when a word in
 * the command is a literal relative path to a leader-only file (inside `.git/`
 * or untracked in the leader and the incoming tree). Commands that stay in the
 * merger use its candidate checkout.
 */
function leaderConfigPath(
  cwd: string,
  kind: LeaderPathKind,
  value: string,
  mergerRoot: string,
  incomingTree?: string,
  commandDirectory: AutoMergeCommandDirectory = 'auto',
  symlinksEnabled = true,
): string | undefined {
  if (!value) return undefined;
  if (kind === 'program-path') {
    const optional = value.startsWith(OPTIONAL_PATH_PREFIX) ? OPTIONAL_PATH_PREFIX : '';
    const path = value.slice(optional.length);
    if (!path || isAbsolute(path) || !hasPathSeparator(path) || gitExpandsConfigPath(path)) return undefined;
    return `${optional}${cleanCheckoutPath(cwd, path).absolute}`;
  }
  if (kind === 'default-key-command' || kind === 'filter-command' || kind === 'filter-process' || kind === 'merge-driver') {
    const runsInLeader = commandDirectory === 'leader'
      || (commandDirectory === 'auto' && commandMentionsLeaderLiteralPath(cwd, value, incomingTree));
    if (!runsInLeader) return undefined;
    if (kind === 'default-key-command') {
      const prefix = leaderShellCommandPrefix(cwd);
      return prefix === undefined ? undefined : `${prefix} ${value}`;
    }
    let command = value;
    if (kind === 'merge-driver') {
      const merger = plainMergerPath(cwd, mergerRoot);
      if (merger === undefined) return undefined;
      command = prefixMergeDriverTemporaries(value, merger);
    }
    const prefix = enterLeaderCommandPrefix(cwd);
    // Git replaces placeholders such as %f in these commands, but not in a process filter, before a shell sees the quotes.
    return `${kind === 'filter-process' ? prefix : prefix.replace(/%/g, '%%')}${command}`;
  }
  if (kind === 'signing-key') {
    if (value.startsWith('ssh-') || value.startsWith('key::') || isAbsolute(value) || gitExpandsConfigPath(value)) return undefined;
    return cleanCheckoutPath(cwd, value).absolute;
  }
  const optional = value.startsWith(OPTIONAL_PATH_PREFIX) ? OPTIONAL_PATH_PREFIX : '';
  let path = value.slice(optional.length);
  if (!path || gitExpandsConfigPath(path)) return undefined;
  if (kind === 'hooks-path' && isAbsolute(path)) {
    const inLeader = absoluteLeaderRelativePath(cwd, path);
    if (inLeader === undefined || leavesStart(inLeader.split('/'))) path = pathFromOutside(cwd, path) ?? path;
  }
  if (kind === 'hooks-path' || kind === 'tree-path') {
    if (kind === 'hooks-path') {
      // An absolute hooks path into the leader runs the leader's copy when the merge changes nothing
      // versioned in that folder, so untracked support files beside the hook stay available as in a
      // native checkout. A versioned change, addition or deletion lets the merged checkout decide; when
      // that version needs an untracked helper the merge checkout lacks, the hook fails and the merge
      // stays blocked, which is intended (fail closed).
      const relative = absoluteLeaderRelativePath(cwd, path);
      if (relative !== undefined && !versionedHooksFolderChanged(cwd, relative, incomingTree, symlinksEnabled, mergerRoot, commandDirectory)) {
        return undefined;
      }
    }
    const merged = kind === 'hooks-path' ? mergedHooksPath(cwd, path, incomingTree, symlinksEnabled) : undefined;
    if (merged !== undefined) return `${optional}${merged}`;
    const privatePath = absoluteLeaderPrivatePath(cwd, path);
    if (privatePath !== undefined) return `${optional}${privatePath}`;
    // The merge can retarget a versioned symlink, so a path that needs no untracked directory is left for the candidate.
    const unresolved = unresolvedCheckoutPath(cwd, path);
    if ([incomingTree, 'HEAD'].some(tree => treeResolvesPath(cwd, tree, unresolved, symlinksEnabled))) return `${optional}${unresolved}`;
    const resolved = cleanCheckoutPath(cwd, path);
    const tracked = resolved.tracked.find(name => leaderTracksName(cwd, name) || treeTracksName(cwd, incomingTree, name));
    // A tracked link can lead to a file that only the leader has.
    const inTree = tracked === '.' || [incomingTree, 'HEAD'].some(tree => treeResolvesPath(cwd, tree, tracked, symlinksEnabled));
    if (tracked !== undefined && (inTree || !existsSync(resolved.absolute))) return `${optional}${tracked}`;
    if (existsSync(resolved.absolute)) return `${optional}${resolved.absolute}`;
    return undefined;
  }
  // Verification and program settings must never read the worker's copy.
  if (isAbsolute(path)) return undefined;
  return `${optional}${cleanCheckoutPath(cwd, path).absolute}`;
}

function effectiveGpgFormat(settings: GitConfigSetting[]): string {
  return settings.reduce((format, setting) => {
    if (canonicalConfigKey(setting.key) !== 'gpg.format' || setting.value === null) return format;
    return setting.value;
  }, 'openpgp');
}

/** Whether the merge checkout interprets 120000 entries as symlinks; false materializes them as plain files. */
function effectiveCoreSymlinks(cwd: string, settings: GitConfigSetting[]): boolean {
  const overrides = configSettingsOverrides(
    settings.filter(setting => canonicalConfigKey(setting.key) === 'core.symlinks'),
  );
  return gitOutputWithEnv(
    cwd,
    { ...process.env, ...overrides.env },
    ...overrides.args,
    'config', '--bool', '--default=true', '--get', 'core.symlinks',
  ) === 'true';
}

// Detached HEAD skips onbranch includes. Share only merge-related settings
// in Git's config order, leaving credentials and worktree routing local.
function readMergeConfig(cwd: string, mergerRoot: string, incomingTree?: string): GitConfigSetting[] {
  const commandDirectory = autoMergeCommandDirectory(cwd);
  let settings: GitConfigSetting[];
  try {
    settings = parseGitConfigSettings(gitOutputRaw(cwd, 'config', '--null', '--get-regexp',
      '^(core\\.(hookspath|attributesfile|autocrlf|eol|safecrlf|symlinks)|commit\\.gpgsign|gpg\\..*|' +
      'filter\\..+\\.(clean|smudge|process|required)|' +
      'user\\.(signingkey|useconfigonly)|(user|author|committer)\\.(name|email)|pull\\.twohead|' +
      'merge\\.(verifysignatures|default|renormalize|renames|renamelimit|directoryrenames|.+\\.(driver|recursive)))$'));
  } catch (err) {
    if ((err as { status?: number }).status === 1) return []; // No matching keys.
    throw err;
  }
  const gpgFormat = effectiveGpgFormat(settings);
  const symlinksEnabled = effectiveCoreSymlinks(cwd, settings);
  return settings.map(setting => {
    if (setting.value === null) return setting;
    const kind = leaderPathKind(canonicalConfigKey(setting.key), gpgFormat);
    if (!kind) return setting;
    const resolved = leaderConfigPath(cwd, kind, setting.value, mergerRoot, incomingTree, commandDirectory, symlinksEnabled);
    return resolved === undefined ? setting : { key: setting.key, value: resolved };
  });
}

/** Identifies the whole configuration seen from `cwd`, without keeping its values. */
function configKey(cwd: string): string {
  return createHash('sha256').update(gitOutputRaw(cwd, 'config', '--null', '--list')).digest('hex');
}

const COMMAND_DIRECTORY_SETTING = 'omc.autoMergeCommandDirectory';

/** Git's own words for a failed filter; the command line in an error only has the `filter.<name>.` keys. */
const FILTER_FAILURE = /\b(?:clean|smudge|external) filter\b/i;

/**
 * When auto leaves a filter or merge driver in the merger checkout and the
 * command uses a variable, substitution, cd or glob, a failure may mean it
 * needs the leader checkout. A failed filter is named in the error; a failed
 * merge driver only shows up as a conflict.
 */
function autoMergeCommandDirectoryHint(
  cwd: string,
  failure: { error?: string; conflict?: boolean },
  incomingTree?: string,
): string | undefined {
  const filterFailed = FILTER_FAILURE.test(failure.error ?? '');
  if (!filterFailed && !failure.conflict) return undefined;
  let mode: AutoMergeCommandDirectory;
  try {
    mode = autoMergeCommandDirectory(cwd);
  } catch {
    return undefined;
  }
  if (mode !== 'auto') return undefined;
  let settings: GitConfigSetting[];
  try {
    settings = parseGitConfigSettings(gitOutputRaw(cwd, 'config', '--null', '--get-regexp',
      '^(filter\\..+|merge\\..+)$'));
  } catch {
    return undefined;
  }
  for (const setting of settings) {
    if (setting.value === null) continue;
    const key = canonicalConfigKey(setting.key);
    const isCommand = (filterFailed && /^filter\..+\.(?:clean|smudge|process)$/.test(key))
      || (failure.conflict && /^merge\..+\.driver$/.test(key));
    if (!isCommand) continue;
    const value = setting.value;
    if (!value) continue;
    if (commandMentionsLeaderLiteralPath(cwd, value, incomingTree)) continue;
    if (/\$|`|\bcd\b|[*?\[]/.test(value)) {
      return `If \`${key}\` needs files that exist only in the leader checkout, run ` +
        `\`git config ${COMMAND_DIRECTORY_SETTING} leader\`.`;
    }
  }
  return undefined;
}

interface MergeSignaturePolicy {
  verify: boolean;
  gpg: GitConfigSetting[];
}

function gitConfigBoolean(value: string | undefined): boolean {
  if (value === undefined) return true; // Implicit boolean key.
  if (value === '') return false;
  const normalized = asciiLowerCase(value);
  if (normalized === 'true' || normalized === 'yes' || normalized === 'on') return true;
  if (normalized === 'false' || normalized === 'no' || normalized === 'off') return false;
  // Git also accepts an integer with an optional unit suffix.
  const match = /^[\t\n\v\f\r ]*([+-]?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)([kKmMgG]?)$/.exec(value);
  // Unparsable values make Git reject the setting; keep verification enabled.
  if (!match) return true;
  const digits = match[2]!;
  const base = /^0[xX]/.test(digits) ? 16 : digits.length > 1 && digits.startsWith('0') ? 8 : 10;
  const magnitude = parseInt(digits, base);
  if (!Number.isFinite(magnitude) || magnitude > 2147483647) return true;
  const unit = asciiLowerCase(match[3]!);
  const factor = unit === '' ? 1 : unit === 'k' ? 1024 : unit === 'm' ? 1024 * 1024 : 1024 * 1024 * 1024;
  // Git rejects values that overflow a signed int after applying the unit.
  if (magnitude > Math.floor(2147483647 / factor)) return true;
  return magnitude !== 0;
}

/** Split a command line with Git's own quoting rules; undefined when Git would refuse it. */
function splitGitCommandLine(value: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote = '';
  for (let index = 0; index < value.length; index += 1) {
    let char = value[index]!;
    if (!quote && isGitSpace(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
      continue;
    }
    word ??= '';
    if (!quote && (char === '"' || char === "'")) {
      quote = char;
      continue;
    }
    if (char === quote) {
      quote = '';
      continue;
    }
    if (char === '\\' && quote !== "'") {
      index += 1;
      if (index >= value.length) return undefined;
      char = value[index]!;
    }
    word += char;
  }
  if (quote) return undefined;
  if (word !== undefined) words.push(word);
  return words;
}

type MergeOptionArgument = 'required' | 'optional' | 'none';

interface MergeOptionDefinition {
  name: string;
  argument: MergeOptionArgument;
  negatable?: boolean;
}

/** Option table of `git merge` (builtin/merge.c) with each option's argument kind. */
const MERGE_OPTION_DEFINITIONS: readonly MergeOptionDefinition[] = [
  { name: 'stat', argument: 'none' },
  { name: 'summary', argument: 'none' },
  { name: 'compact-summary', argument: 'none' },
  { name: 'log', argument: 'optional' },
  { name: 'squash', argument: 'none' },
  { name: 'commit', argument: 'none' },
  { name: 'edit', argument: 'none' },
  { name: 'cleanup', argument: 'required' },
  { name: 'ff', argument: 'none' },
  { name: 'ff-only', argument: 'none', negatable: false },
  { name: 'rerere-autoupdate', argument: 'none' },
  { name: 'verify-signatures', argument: 'none' },
  { name: 'strategy', argument: 'required' },
  { name: 'strategy-option', argument: 'required' },
  { name: 'message', argument: 'required' },
  { name: 'file', argument: 'required', negatable: false },
  { name: 'into-name', argument: 'required' },
  { name: 'verbose', argument: 'none' },
  { name: 'quiet', argument: 'none' },
  { name: 'abort', argument: 'none' },
  { name: 'quit', argument: 'none' },
  { name: 'continue', argument: 'none' },
  { name: 'allow-unrelated-histories', argument: 'none' },
  { name: 'progress', argument: 'none' },
  { name: 'gpg-sign', argument: 'optional' },
  { name: 'autostash', argument: 'none' },
  { name: 'overwrite-ignore', argument: 'none' },
  { name: 'signoff', argument: 'none' },
  { name: 'verify', argument: 'none' },
  { name: 'no-verify', argument: 'none' },
];

let installedMergeOptionDefinitions: readonly MergeOptionDefinition[] | undefined;

/** Long options listed by the installed Git's `git merge -h`. */
function installedMergeLongOptionNames(): ReadonlySet<string> | undefined {
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync('git', ['merge', '-h'], {
      encoding: 'utf-8',
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
  if (result.error) return undefined;
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const names = new Set<string>();
  for (const match of output.matchAll(/^[ \t]+(?:-[A-Za-z0-9],?[ \t]+)?--(?:\[no-\])?([A-Za-z][A-Za-z0-9-]*)/gm)) {
    names.add(match[1]!);
  }
  return names.size > 0 ? names : undefined;
}

/**
 * Long options of the installed Git's merge. Options added in newer Git must
 * not make an abbreviation ambiguous for an older installed Git: `--com` is
 * `--commit` when the installed Git has no `--compact-summary`. Older help
 * also omits `--verify` while still accepting it.
 */
function mergeOptionDefinitions(): readonly MergeOptionDefinition[] {
  if (!installedMergeOptionDefinitions) {
    const names = installedMergeLongOptionNames();
    installedMergeOptionDefinitions = names
      ? MERGE_OPTION_DEFINITIONS.filter(option => option.name === 'verify' || names.has(option.name))
      : MERGE_OPTION_DEFINITIONS;
  }
  return installedMergeOptionDefinitions;
}

const MERGE_SHORT_OPTIONS: Readonly<Record<string, MergeOptionArgument>> = {
  n: 'none',
  e: 'none',
  v: 'none',
  q: 'none',
  s: 'required',
  X: 'required',
  m: 'required',
  F: 'required',
  S: 'optional',
};

interface ResolvedMergeOption {
  option: MergeOptionDefinition;
  negated: boolean;
}

/** Resolve a long option name the way parse-options does: exact, negation, then unique abbreviation. */
function resolveMergeLongOption(name: string): ResolvedMergeOption | undefined {
  const definitions = mergeOptionDefinitions();
  const exact = definitions.find(option => option.name === name);
  if (exact) return { option: exact, negated: false };
  const negatedName = name.startsWith('no-') ? name.slice(3) : undefined;
  if (negatedName) {
    const negatedExact = definitions.find(
      option => option.name === negatedName && option.negatable !== false,
    );
    if (negatedExact) return { option: negatedExact, negated: true };
  }
  const candidates: ResolvedMergeOption[] = [];
  for (const option of definitions) {
    if (option.name.startsWith(name)) candidates.push({ option, negated: false });
    if (negatedName && option.negatable !== false && option.name.startsWith(negatedName)) {
      candidates.push({ option, negated: true });
    }
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

interface MergeOptionValue {
  tokenIndex: number;
  prefix: string;
  text: string;
}

/**
 * Walk branch merge options with Git's option parsing, calling visit for each
 * option with its argument when one is present. Returns false when the options
 * cannot be interpreted the way Git does.
 */
function parseMergeOptions(
  options: string[],
  visit: (name: string, negated: boolean, value: MergeOptionValue | undefined) => void,
): boolean {
  let index = 0;
  while (index < options.length) {
    const tokenIndex = index;
    const token = options[index]!;
    index += 1;
    if (token === '--') break;
    if (token.length <= 1 || !token.startsWith('-')) continue;
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const separator = body.indexOf('=');
      const name = separator < 0 ? body : body.slice(0, separator);
      if (!name) return false;
      const resolved = resolveMergeLongOption(name);
      if (!resolved) return false;
      const { option, negated } = resolved;
      const attached = separator >= 0;
      if (attached && option.argument === 'none') return false;
      if (negated && attached && option.argument === 'required') return false;
      let value: MergeOptionValue | undefined;
      if (attached) {
        value = { tokenIndex, prefix: token.slice(0, 2 + separator + 1), text: body.slice(separator + 1) };
      } else if (!negated && option.argument === 'required') {
        if (index >= options.length) return false;
        value = { tokenIndex: index, prefix: '', text: options[index]! };
        index += 1;
      }
      visit(option.name, negated, value);
      continue;
    }
    const shortOptions = token.slice(1);
    for (let position = 0; position < shortOptions.length; position += 1) {
      const name = shortOptions[position]!;
      const argument = MERGE_SHORT_OPTIONS[name];
      if (!argument) return false;
      let value: MergeOptionValue | undefined;
      if (argument === 'required' && position + 1 === shortOptions.length) {
        if (index >= options.length) return false;
        value = { tokenIndex: index, prefix: '', text: options[index]! };
        index += 1;
      } else if (argument !== 'none') {
        const rest = shortOptions.slice(position + 1);
        if (rest) value = { tokenIndex, prefix: token.slice(0, 2 + position), text: rest };
      }
      visit(name, false, value);
      // A required argument takes the rest of the token, and an optional
      // argument never takes the next token, so bundle parsing ends here.
      if (argument !== 'none') break;
    }
  }
  return true;
}

/**
 * Apply Git's option parsing to branch merge options and return whether
 * --verify-signatures is enabled, or undefined when the options cannot be
 * interpreted with certainty.
 */
function mergeOptionsVerifySignatures(options: string[], initial: boolean): boolean | undefined {
  let verify = initial;
  const parsed = parseMergeOptions(options, (name, negated) => {
    if (name === 'verify-signatures') verify = !negated;
  });
  return parsed ? verify : undefined;
}

function quoteGitCommandLineWord(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, "'\\''")}'`;
}

/**
 * Resolve a relative pathname argument of a branch merge option that belongs
 * to the leader checkout, so the detached merger reads the same file native Git
 * reads from the leader. -F and --file take a message file, whose tracked path
 * stays relative so the candidate checkout resolves it. With SSH signing, -S and
 * --gpg-sign take a key file, which is resolved like `user.signingKey`.
 */
function leaderMergeOptions(
  cwd: string,
  mergeOptions: string,
  gpgFormat: string,
  mergerRoot: string,
  incomingTree?: string,
): string {
  if (!mergeOptions) return mergeOptions;
  const options = splitGitCommandLine(mergeOptions);
  if (!options) return mergeOptions;
  let changed = false;
  const parsed = parseMergeOptions(options, (name, negated, value) => {
    if (negated || !value?.text) return;
    let resolved: string | undefined;
    if (name === 'file' || name === 'F') {
      if (value.text !== '-') resolved = absoluteLeaderTreePath(cwd, value.text, incomingTree);
    } else if ((name === 'gpg-sign' || name === 'S') && gpgFormat === 'ssh') {
      resolved = leaderConfigPath(cwd, 'signing-key', value.text, mergerRoot, incomingTree);
    }
    if (resolved === undefined) return;
    options[value.tokenIndex] = `${value.prefix}${resolved}`;
    changed = true;
  });
  if (!parsed || !changed) return mergeOptions;
  return options.map(quoteGitCommandLineWord).join(' ');
}

/**
 * Verification policy of the effective leader merge settings, including the
 * leader's branch merge options (passed to the scratch merge as branch.HEAD
 * options) and every gpg.* setting verification depends on. Read again before
 * publication so a hook that changes the policy during the scratch merge
 * cannot publish an unverified worker behind --no-verify-signatures.
 */
function mergeSignaturePolicy(settings: GitConfigSetting[], mergeOptions: string): MergeSignaturePolicy {
  let verify = false;
  const gpg: GitConfigSetting[] = [];
  for (const setting of settings) {
    const canonical = canonicalConfigKey(setting.key);
    if (canonical === 'merge.verifysignatures') {
      verify = gitConfigBoolean(setting.value === null ? undefined : setting.value);
    } else if (canonical.startsWith('gpg.')) {
      gpg.push(setting);
    }
  }
  const options = splitGitCommandLine(mergeOptions);
  // Git refuses to merge with options it cannot split, so do not publish unverified work.
  if (!options) return { verify: true, gpg };
  const parsed = mergeOptionsVerifySignatures(options, verify);
  // If the options cannot be interpreted the way Git does, keep verification on.
  return { verify: parsed ?? true, gpg };
}

function hasGpgMinTrustLevel(settings: GitConfigSetting[]): boolean {
  return settings.some(setting => canonicalConfigKey(setting.key) === 'gpg.mintrustlevel');
}

/**
 * Verify the worker tip with the same rules as `git merge --verify-signatures`,
 * without running any hooks. Without gpg.minTrustLevel, merge requires at least
 * marginal trust (reported as `G` by `%G?`); with it set, merge defers to Git's
 * configured signature threshold, which `verify-commit` enforces.
 */
function verifyWorkerSignature(context: string, settings: GitConfigSetting[], workerSha: string): boolean {
  const config = mergeConfigArgs(context, settings);
  const env = { ...process.env, ...config.env };
  try {
    if (hasGpgMinTrustLevel(settings)) {
      execFileSync('git', [...config.args, 'verify-commit', workerSha], {
        cwd: context,
        stdio: 'pipe',
        windowsHide: true,
        env,
      });
      return true;
    }
    // log.showSignature would print GPG output before the format.
    const validity = execFileSync('git', [
      '--no-pager', ...config.args, 'log', '-1', '--no-show-signature', '--format=%G?', workerSha,
    ], {
      cwd: context,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      env,
    }).trim();
    return validity === 'G';
  } catch {
    return false;
  }
}

/**
 * Whether the effective leader policy right now requires a fresh signature
 * check of `workerSha`. Re-verify against the current trust material on every
 * publication: hooks can change the keyring, allowed signers or revocation
 * file without changing any gpg.* setting.
 */
function publicationSignatureRejected(
  repoRoot: string,
  leaderBranch: string,
  detachedFallback: string,
  workerSha: string,
): boolean {
  const context = leaderConfigContext(repoRoot, leaderBranch, detachedFallback);
  const settings = readMergeConfig(context, detachedFallback, workerSha);
  const mergeOptions = gitConfigValue(context, `branch.${leaderBranch}.mergeOptions`);
  const policy = mergeSignaturePolicy(settings, mergeOptions);
  return policy.verify && !verifyWorkerSignature(context, policy.gpg, workerSha);
}

/** The leader is being rebased or several worktrees hold it, as opposed to a failed read. */
class NoSingleLeaderCheckoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoSingleLeaderCheckoutError';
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
  } catch (err) {
    // A leader being rebased or held by several worktrees has no single checkout context.
    // Any other failure means checkout discovery was unreadable; do not treat it as absence.
    if (!(err instanceof NoSingleLeaderCheckoutError)) throw err;
  }
  if (isDetachedHead(repoRoot)) return repoRoot;
  if (detachedFallback && (currentBranch(detachedFallback) === leaderBranch || isDetachedHead(detachedFallback))) {
    return detachedFallback;
  }
  return detachedFallback ?? repoRoot;
}

/**
 * Checkout with the uncommitted hooks of the leader. Without a leader checkout that is `repoRoot`, also when it is on another
 * branch: its configuration is not the leader's then, but its untracked files belong to no branch.
 */
function leaderHookSource(repoRoot: string, leaderBranch: string, mergerRoot: string, leaderSha: string): HookSource {
  const checkout = leaderConfigContext(repoRoot, leaderBranch, mergerRoot);
  return { checkout: checkout === mergerRoot ? repoRoot : checkout, leaderSha };
}

function leaderMergeConfig(repoRoot: string, leaderBranch: string, mergerRoot: string, detachedFallback = mergerRoot, incomingTree?: string): GitConfigSetting[] {
  return readMergeConfig(leaderConfigContext(repoRoot, leaderBranch, detachedFallback), mergerRoot, incomingTree);
}

// Materialize files with the leader's filters without enabling its checkout hooks.
function conversionArgs(cwd: string, settings: GitConfigSetting[]): GitConfigOverrides {
  const conversions = settings.filter(setting => {
    const key = canonicalConfigKey(setting.key);
    return key.startsWith('filter.') || /^core\.(attributesfile|autocrlf|eol|safecrlf|symlinks)$/.test(key);
  });
  return mergeConfigArgs(cwd, conversions);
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
  counts: Map<string, number>;
  commitCount: number;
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

/** The number of commits in the output of `git log -p`, read in parts because it can be larger than a string can be. */
function countPatchCommits(path: string): number {
  const file = openSync(path, 'r');
  try {
    const part = Buffer.alloc(1024 * 1024);
    let count = 0;
    let rest = '';
    for (;;) {
      const size = readSync(file, part, 0, part.length, null);
      const lines = (rest + part.toString('latin1', 0, size)).split('\n');
      if (size > 0) rest = lines.pop()!;
      count += lines.filter((line) => /^commit [0-9a-f]{40,64}$/.test(line)).length;
      if (size === 0) return count;
    }
  } finally {
    closeSync(file);
  }
}

function readPatchSet(cwd: string, args: string[]): PatchSet {
  const byCommit = new Map<string, string>();
  const ids = new Set<string>();
  const counts = new Map<string, number>();
  let commitCount = 0;
  // A diff can outgrow any fixed buffer, so Git writes it to a file that patch-id reads from disk.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-patch-')));
  try {
    const diffPath = join(dir, 'diff.patch');
    const idsPath = join(dir, 'patch-ids.txt');
    gitToFile(cwd, ['log', ...PATCH_LOG_OPTIONS, ...args], diffPath);
    if (statSync(diffPath).size === 0) return { byCommit, ids, counts, commitCount: 0 };
    commitCount = countPatchCommits(diffPath);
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
      counts.set(parts[0]!, (counts.get(parts[0]!) ?? 0) + 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { byCommit, ids, counts, commitCount };
}

const isFilterSetting = (setting: GitConfigSetting): boolean => canonicalConfigKey(setting.key).startsWith('filter.');

/** Write the files again whose filter comes only from the leader's configuration, now that their programs are in place. */
function reconvertLeaderFilteredFiles(worktreePath: string, settings: GitConfigSetting[]): void {
  const filters = new Set(hookConfigOverrides(worktreePath, settings.filter(isFilterSetting))
    .map(({ key }) => key.slice('filter.'.length, key.lastIndexOf('.'))));
  if (filters.size === 0) return;
  const conversions = conversionArgs(worktreePath, settings);
  const run = (input: string, ...args: string[]): string => execFileSync(
    'git', ['-c', 'core.hooksPath=/dev/null', ...conversions.args, ...args], {
      cwd: worktreePath, input, encoding: 'latin1', stdio: 'pipe', windowsHide: true, maxBuffer: GIT_OUTPUT_MAX_BUFFER,
      env: { ...process.env, ...conversions.env },
    },
  );
  // latin1 keeps every byte of a path. Links and submodules are not converted.
  const files = run('', 'ls-files', '--stage', '-z').split('\0')
    .filter(entry => entry.startsWith('100')).map(entry => entry.slice(entry.indexOf('\t') + 1));
  if (files.length === 0) return;
  const attributes = run(`${files.join('\0')}\0`, 'check-attr', '-z', '--stdin', 'filter').split('\0');
  const filtered: string[] = [];
  for (let index = 0; index + 2 < attributes.length; index += 3) {
    if (filters.has(Buffer.from(attributes[index + 2]!, 'latin1').toString('utf-8'))) filtered.push(attributes[index]!);
  }
  if (filtered.length === 0) return;
  // Git does not write a file again that still matches its index entry.
  for (const path of filtered) rmSync(Buffer.from(`${Buffer.from(worktreePath).toString('latin1')}/${path}`, 'latin1'), { force: true });
  run(`${filtered.join('\0')}\0`, 'checkout-index', '--force', '--index', '-z', '--stdin');
}

/**
 * Run a checkout of `tree` whose filters may be programs in that same tree. Git writes files in path order, so a
 * filtered file can come before its program. When the checkout fails, write every file without filters first and
 * run it again: the empty index makes it write every file again, now with the programs in place. When it succeeds, a
 * file may still have been converted by the previous version of its program, so convert those files again, unless
 * the caller has already prepared this tree (`prepared`).
 */
function withTrackedFilterPrograms(
  worktreePath: string,
  settings: GitConfigSetting[],
  tree: string,
  prepared: boolean,
  checkout: () => void,
): void {
  const hasFilters = settings.some(isFilterSetting);
  const changes = hasFilters && !prepared && gitOutput(worktreePath, 'diff-index', '--cached', '--name-only', tree, '--') !== '';
  let written = false;
  try {
    checkout();
    written = true;
  } catch (err) {
    if (!hasFilters) throw err;
  }
  if (written) {
    if (changes) reconvertLeaderFilteredFiles(worktreePath, settings);
    return;
  }
  const filters = new Set(settings.filter(isFilterSetting).map(({ key }) => key.slice(0, key.lastIndexOf('.'))));
  const unfiltered = conversionArgs(worktreePath, settings.filter(setting => !isFilterSetting(setting)));
  // Git skips a filter whose commands are empty.
  const disabled = configSettingsOverrides(Array.from(filters).flatMap(filter => [
    { key: `${filter}.process`, value: '' },
    { key: `${filter}.smudge`, value: '' },
    { key: `${filter}.clean`, value: '' },
    { key: `${filter}.required`, value: 'false' },
  ]));
  // Only filter names can contain "=", so the two sets never use the same variable.
  const env = { ...process.env, ...unfiltered.env, ...disabled.env };
  const run = (...args: string[]): void => {
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: worktreePath, stdio: 'pipe', windowsHide: true, maxBuffer: GIT_OUTPUT_MAX_BUFFER, env,
    });
  };
  run(...unfiltered.args, ...disabled.args, 'read-tree', '--reset', '-u', '--no-recurse-submodules', tree);
  run('read-tree', '--empty');
  checkout();
}

/** The attributes file can choose its own filter, and its converted text can name rules again. Few passes settle that. */
const MAX_ATTRIBUTES_PASSES = 5;

/**
 * Prepare a merge checkout whose core.attributesFile is one of its own files. Git reads that file while it converts
 * the others, so a single checkout can convert files before their rules, or a filter program the rules need, exist.
 * The first pass writes the tree without that file's rules. Later passes write every file again with them, because an
 * empty index makes Git treat no file as up to date, until a pass starts with the same rules it leaves behind.
 * No pass runs checkout hooks; the caller's checkout follows. Returns whether it prepared the checkout.
 */
function materializeTrackedAttributes(worktreePath: string, settings: GitConfigSetting[], tree: string): boolean {
  let attributesPath: string | undefined;
  for (const setting of settings) {
    if (canonicalConfigKey(setting.key) !== 'core.attributesfile' || setting.value === null) continue;
    const value = setting.value;
    const path = value.startsWith(OPTIONAL_PATH_PREFIX) ? value.slice(OPTIONAL_PATH_PREFIX.length) : value;
    const own = Boolean(path) && !isAbsolute(path) && !gitExpandsConfigPath(path)
      && unresolvedCheckoutPath(worktreePath, path) !== undefined;
    attributesPath = own ? path : undefined;
  }
  if (attributesPath === undefined) return false;
  // Git opens the config path relative to the checkout and follows symlinks before `..`. Keep the traversal as written:
  // join() would collapse `link/..` before the filesystem can follow the link.
  const source = `${worktreePath}${sep}${attributesPath}`;
  const rules = (): string | undefined => {
    try {
      return readFileSync(source, 'latin1');
    } catch {
      return undefined; // Git ignores a file it cannot read, too.
    }
  };
  const conversions = conversionArgs(worktreePath, settings);
  const env = { ...process.env, ...conversions.env };
  const run = (...args: string[]): void => {
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: worktreePath,
      stdio: 'pipe',
      windowsHide: true,
      maxBuffer: GIT_OUTPUT_MAX_BUFFER,
      env,
    });
  };
  try {
    run(...conversions.args, 'diff-index', '--quiet', tree, '--');
    return true; // The checkout already has this tree.
  } catch {
    // It differs or cannot be compared: write it again.
  }
  const checkout = ['read-tree', '--reset', '-u', '--no-recurse-submodules', tree];
  withTrackedFilterPrograms(worktreePath, settings, tree, true, () => {
    run(...conversions.args, '-c', 'core.attributesFile=', ...checkout);
  });
  for (let pass = 0; pass < MAX_ATTRIBUTES_PASSES; pass += 1) {
    const before = rules();
    run('read-tree', '--empty');
    withTrackedFilterPrograms(worktreePath, settings, tree, true, () => run(...conversions.args, ...checkout));
    if (rules() === before) break;
  }
  return true;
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

// Materialize files without running checkout hooks, then run post-checkout once
// with the arguments native `git worktree add` passes.
function createMergerWorktree(
  repoRoot: string,
  mergerPath: string,
  leaderBranch: string,
  detachedFallback?: string,
): void {
  // --detach: the leader branch may already be checked out in the leader's worktree.
  // Register the worktree without a checkout so the conversions are filtered
  // against the new worktree itself before its files are materialized.
  execFileSync('git', ['worktree', 'add', '--force', '--detach', '--no-checkout', mergerPath, leaderBranch], {
    cwd: repoRoot,
    stdio: 'pipe',
    windowsHide: true,
  });
  const settings = leaderMergeConfig(repoRoot, leaderBranch, mergerPath, detachedFallback ?? mergerPath);
  const conversions = conversionArgs(mergerPath, settings);
  const prepared = materializeTrackedAttributes(mergerPath, settings, 'HEAD');
  withTrackedFilterPrograms(mergerPath, settings, 'HEAD', prepared, () => {
    execFileSync('git', [...conversions.args, 'read-tree', '--reset', '-u', '--no-recurse-submodules', 'HEAD'], {
      cwd: mergerPath,
      stdio: 'pipe',
      windowsHide: true,
      env: { ...process.env, ...conversions.env },
    });
  });
  const headSha = gitOutput(mergerPath, 'rev-parse', 'HEAD');
  runHook(mergerPath, 'post-checkout', ['0'.repeat(headSha.length), headSha, '1'], settings, {
    source: leaderHookSource(repoRoot, leaderBranch, mergerPath, headSha),
  });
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
    createMergerWorktree(repoRoot, mergerPath, leaderBranch, mergerPath);
    return;
  }
  if (registered) {
    const settings = leaderMergeConfig(repoRoot, leaderBranch, mergerPath);
    const conversions = conversionArgs(mergerPath, settings);
    // A merger left on the leader branch by an older build would move that ref.
    // Detaching moves no ref.
    let attached = true;
    try {
      gitOutput(mergerPath, 'symbolic-ref', '--quiet', 'HEAD');
    } catch {
      attached = false; // detached HEAD: symbolic-ref --quiet exits 1
    }
    if (attached) {
      const prepared = materializeTrackedAttributes(mergerPath, settings, 'HEAD');
      try {
        withTrackedFilterPrograms(mergerPath, settings, 'HEAD', prepared, () => {
          execFileSync('git', [...conversions.args, 'checkout', '--force', '--detach', '--no-recurse-submodules'], {
            cwd: mergerPath,
            stdio: 'pipe',
            windowsHide: true,
            env: { ...process.env, ...conversions.env },
          });
        });
      } catch (err) {
        const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
        throw new Error(`Could not detach merger worktree ${mergerPath}: ${stderr || String(err)}`);
      }
    }
    return; // reuse
  }
  createMergerWorktree(repoRoot, mergerPath, leaderBranch);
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

/** Outcome of moving the leader branch. Only `advanced` moves it. */
type LeaderAdvance =
  | { status: 'advanced'; rejectedHookTip?: string; checkoutRequired?: boolean; recordSettled?: boolean }
  | { status: 'moved' }
  | { status: 'rebase-in-progress' }
  | { status: 'signature-rejected' }
  | { status: 'blocked'; worktreePath?: string; detail: string };

function gitErrorText(err: unknown): string {
  const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
  return stderr || (err instanceof Error ? err.message : String(err));
}

/**
 * Confirm the leader branch still points at `leaderSha` and, when expected,
 * still has the same checkout. Returns a non-publication outcome otherwise.
 */
function revalidatePinnedLeader(
  repoRoot: string,
  leaderBranch: string,
  leaderSha: string,
  expectedWorktree?: { path: string | undefined },
): LeaderAdvance | undefined {
  let tip: string;
  try {
    tip = gitRevParseHead(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  if (tip !== leaderSha) return { status: 'moved' };
  if (!expectedWorktree) return undefined;
  let worktree: string | undefined;
  try {
    worktree = leaderWorktreePath(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  return worktree === expectedWorktree.path ? undefined : { status: 'moved' };
}

function configParameterEnv(configArgs: string[], configEnv: Record<string, string> = {}): string | undefined {
  const entries: string[] = [];
  for (let index = 0; index < configArgs.length; index += 1) {
    const arg = configArgs[index]!;
    if (arg === '-c') {
      const setting = configArgs[index + 1];
      if (setting === undefined) continue;
      entries.push(gitConfigParameterWord(setting));
      index += 1;
    } else if (arg.startsWith('--config-env=')) {
      const body = arg.slice('--config-env='.length);
      const separator = body.lastIndexOf('=');
      if (separator < 0) continue;
      const key = body.slice(0, separator);
      const value = configEnv[body.slice(separator + 1)];
      if (value === undefined) continue;
      // Git 2.31+ GIT_CONFIG_PARAMETERS quotes key and value separately, which keys containing `=` need.
      entries.push(`${gitConfigParameterWord(key)}=${gitConfigParameterWord(value)}`);
    }
  }
  return entries.length > 0 ? entries.join(' ') : undefined;
}

/**
 * Git gained `git hook` in 2.36. Probe the command itself so a hook that
 * fails with its own "is not a git command" diagnostic is not mistaken for
 * an unsupported Git and executed a second time. Run only this probe in the
 * C locale so the probe's English diagnostic is independent of the user's
 * Git messages; the hook itself runs with the inherited environment.
 */
function supportsGitHookCommand(cwd: string, configArgs: string[], configEnv: Record<string, string> = {}): boolean {
  const probeEnv: NodeJS.ProcessEnv = { ...process.env, ...configEnv, LC_ALL: 'C', LC_MESSAGES: 'C' };
  delete probeEnv.LANGUAGE;
  try {
    execFileSync('git', [...configArgs, 'hook', '-h'], {
      cwd,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      env: probeEnv,
    });
    return true;
  } catch (err) {
    const diagnostic = `${String((err as { stdout?: unknown }).stdout ?? '')}\n${String((err as { stderr?: unknown }).stderr ?? '')}`;
    return !/git: 'hook' is not a git command/i.test(diagnostic);
  }
}

/**
 * Resolve a `git rev-parse` path report to an absolute path. Git 2.30 and
 * older lack `--path-format=absolute` (Git 2.31) and print `--git-path`
 * relative to the command's cwd, so resolve that against the cwd.
 */
function resolveGitReportedPath(cwd: string, reported: string): string {
  if (!reported) return reported;
  return isAbsolute(reported) ? reported : resolve(cwd, reported);
}

/**
 * Shell Git for Windows uses to run a hook: Git's bundled sh.exe under the
 * install root derived from `git --exec-path` first, then PATH.
 */
function findGitShell(cwd: string, execPath: string, envPath: string): string | undefined {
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

class MissingHookShellError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingHookShellError';
  }
}

/**
 * Run a configured hook via Git's `hook run` (which supplies the hook
 * environment and configuration), falling back on older Git to executing the
 * resolved hook directly. Settings the published tree already has are not
 * replayed, so a hook can change repository config before its child Git
 * commands. A missing hook is not an error; a failing hook throws.
 */
function runHook(
  cwd: string,
  hookName: string,
  hookArgs: string[],
  settings: GitConfigSetting[],
  options: { source?: HookSource } = {},
): void {
  const config = mergeConfigArgs(cwd, settings);
  const configArgs = config.args;
  const configEnv = { ...process.env, ...config.env };
  let candidateHooks: string | undefined;
  if (options.source) {
    // Route through the same wrapper as the candidate merge so a hook that is
    // not committed still runs from the source checkout's hooks folder.
    candidateHooks = createPostMergeSuppressedHookDir({ source: options.source, hookNames: [hookName] });
    configArgs.push('-c', `core.hooksPath=${candidateHooks}`);
  }
  try {
    if (supportsGitHookCommand(cwd, configArgs, config.env)) {
      execFileSync('git', [...configArgs, 'hook', 'run', '--ignore-missing', hookName, '--', ...hookArgs], {
        cwd,
        encoding: 'utf-8',
        stdio: 'pipe',
        maxBuffer: GIT_OUTPUT_MAX_BUFFER,
        windowsHide: true,
        env: configEnv,
      });
      return;
    }
    // Native Git supplies the repository-local hook environment. This is the
    // exact set a hook sees in a linked worktree (GIT_DIR points at the
    // worktree's git dir, GIT_PREFIX at the cwd relative to its root, and PATH
    // starts with Git's exec path); keep child Git commands in this worktree.
    let hookPath: string;
    let gitDir: string;
    let execPath: string;
    let prefix: string;
    try {
      hookPath = resolveGitReportedPath(cwd, gitOutputWithEnv(cwd, configEnv, ...configArgs, 'rev-parse', '--git-path', `hooks/${hookName}`));
      gitDir = gitOutputWithEnv(cwd, configEnv, ...configArgs, 'rev-parse', '--absolute-git-dir');
      execPath = gitOutputWithEnv(cwd, configEnv, ...configArgs, '--exec-path');
      prefix = gitOutputWithEnv(cwd, configEnv, ...configArgs, 'rev-parse', '--show-prefix');
    } catch {
      return;
    }
    const stat = statSync(hookPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || (process.platform !== 'win32' && !(stat.mode & 0o111))) return;
    const inheritedPath = process.env.PATH ?? '';
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_DIR: gitDir,
      GIT_PREFIX: prefix,
      GIT_EXEC_PATH: execPath,
      PATH: inheritedPath ? `${execPath}${delimiter}${inheritedPath}` : execPath,
    };
    const forwarded = configParameterEnv(configArgs, config.env);
    if (forwarded !== undefined) {
      const inheritedParameters = process.env.GIT_CONFIG_PARAMETERS;
      env.GIT_CONFIG_PARAMETERS = inheritedParameters
        ? `${inheritedParameters} ${forwarded}`
        : forwarded;
    }
    if (process.platform === 'win32') {
      const shell = findGitShell(cwd, execPath, inheritedPath);
      if (!shell) {
        throw new MissingHookShellError(
          `Could not run ${hookName} hook at ${hookPath}: no sh.exe found from Git's exec path (${execPath}) or PATH`,
        );
      }
      // Git for Windows runs hooks through sh so their shebang decides the interpreter;
      // passing the path to sh as a script would parse non-shell hooks as shell code.
      execFileSync(shell, ['-c', '"$0" "$@"', hookPath, ...hookArgs], { cwd, stdio: 'pipe', maxBuffer: GIT_OUTPUT_MAX_BUFFER, windowsHide: true, env });
    } else {
      execFileSync(hookPath, hookArgs, { cwd, stdio: 'pipe', maxBuffer: GIT_OUTPUT_MAX_BUFFER, windowsHide: true, env });
    }
  } finally {
    if (candidateHooks) rmSync(candidateHooks, { recursive: true, force: true });
  }
}

function runPostMergeHook(cwd: string, settings: GitConfigSetting[], source?: HookSource): void {
  try {
    runHook(cwd, 'post-merge', ['0'], settings, { source });
  } catch (err) {
    if (err instanceof MissingHookShellError) throw err;
    // Node stopped the hook or could not start it, for example because of too much output. Git also goes on without a hook file
    // that cannot be executed.
    const { code } = err as NodeJS.ErrnoException;
    if (typeof code === 'string' && !['ENOENT', 'EACCES', 'ENOEXEC'].includes(code)) throw err;
    // The exit status of a post-merge hook cannot change the result of the candidate merge.
  }
}

/** Checkout status before and after the merge attempt; undefined when it cannot be read. */
function leaderCheckoutState(leaderWt: string): string | undefined {
  try {
    return execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all'], {
      cwd: leaderWt,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      maxBuffer: GIT_OUTPUT_MAX_BUFFER,
    });
  } catch {
    return undefined;
  }
}

/**
 * Fast-forward an existing leader checkout from `leaderSha` to `mergeCommit`.
 * `merge --ff-only` refuses when local changes overlap the merge or when HEAD is not an ancestor of
 * `mergeCommit`; the leader branch is also blocked while it is being rebased or several worktrees hold it.
 * On success it refreshes the checkout's files and index. With `suppressHooks`, only `post-merge` is
 * suppressed during the fast-forward (used when post-merge already ran against the candidate in the
 * scratch tree); every other configured hook still runs and can refuse the leader update.
 * A failed fast-forward never undoes what Git wrote: a hook that rejects the ref after the files and
 * index changed leaves the merged changes there, exactly as Git itself does, and the retry uses that
 * checkout as it stands. The blocked detail names the commit that may remain when the checkout changed
 * or the state cannot be determined.
 */
function fastForwardLeaderWorktree(
  repoRoot: string,
  leaderWt: string,
  leaderBranch: string,
  mergeCommit: string,
  leaderSha: string,
  suppressHooks = false,
  revalidateSource?: () => LeaderAdvance | undefined,
): LeaderAdvance {
  let suppressedHooks: string | undefined;
  let before: string | undefined;
  try {
    const lock = resolveGitReportedPath(leaderWt, gitOutput(leaderWt, 'rev-parse', '--git-path', `refs/heads/${leaderBranch}.lock`));
    if (existsSync(lock)) return { status: 'blocked', worktreePath: leaderWt, detail: `Leader ref is locked: ${lock}` };
    // The merge commit exists already. The leader's merge options would apply a second time: --squash would only stage it, and
    // -s ours, also as the default of pull.twohead, would add another merge.
    const { args, env } = configSettingsOverrides([
      { key: `branch.${leaderBranch}.mergeOptions`, value: '' }, { key: 'pull.twohead', value: 'recursive' },
    ]);
    const mergeEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
    if (suppressHooks) {
      suppressedHooks = createPostMergeSuppressedHookDir();
      // Config-defined hooks (hook.<name>.event) ignore core.hooksPath.
      // Remove only their post-merge event so other events still run.
      const hookOverrides = postMergeHookConfigOverrides(leaderWt);
      args.push(...hookOverrides.args);
      Object.assign(mergeEnv, hookOverrides.env);
      // Keep our own override last so the hook wrapper can drop only it.
      args.push('-c', `core.hooksPath=${suppressedHooks}`);
    }
    before = leaderCheckoutState(leaderWt);
    // `git status` can run filters and an fsmonitor hook, and the signature check runs a configured
    // program, so check the source after the first and the pinned leader after both.
    const refused = revalidateSource?.();
    if (refused) return refused;
    const rechecked = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha, { path: leaderWt });
    if (rechecked) return rechecked;
    gitOutputWithEnv(leaderWt, mergeEnv, ...args, 'merge', '--ff-only', '--no-verify-signatures', '--no-autostash', '--no-overwrite-ignore', mergeCommit);
  } catch (err) {
    const mergeError = gitErrorText(err);
    // Git can fail after a hook (with too much output) moved the ref and checkout. The publication landed then;
    // report it so the caller keeps its recovery state and fans out, instead of dropping the pending record as blocked.
    let landed = false;
    try {
      gitOutput(repoRoot, 'merge-base', '--is-ancestor', '--', mergeCommit, gitRevParseHead(repoRoot, leaderBranch));
      landed = true;
    } catch {
      // Status 1 means Git did not move the branch; any other failure keeps the original blocked report.
    }
    if (landed) return { status: 'advanced' };
    const after = leaderCheckoutState(leaderWt);
    const leftover = before === undefined || after === undefined || before !== after
      ? `\nThe leader branch did not move. Merged changes from ${mergeCommit} may be left in the leader's files and index; ` +
        `the files and index were left exactly as Git left them and nothing was undone. ` +
        `The merge is retried on the next poll. Inspect the leader checkout at \`${leaderWt}\` with \`git -C ${leaderWt} status\`.`
      : '';
    const detail = `${mergeError}${leftover}`;
    return {
      status: 'blocked',
      worktreePath: leaderWt,
      detail: /local changes|would be overwritten|untracked|commit your changes/i.test(mergeError)
        ? `Commit or set aside your tracked changes.\n${detail}`
        : detail,
    };
  } finally {
    if (suppressedHooks) rmSync(suppressedHooks, { recursive: true, force: true });
  }
  return { status: 'advanced' };
}

/**
 * Publish `mergeCommit` from `leaderSha`, or move nothing. With a leader checkout, fast-forward it with
 * hooks enabled so post-merge runs once on the checkout. Without one, run post-merge against the candidate
 * tree, keep a valid hook tip (or fall back to the plain merge), re-resolve the checkout in case the hook
 * created one, and publish the final tip in one step.
 */
function advanceLeader(
  repoRoot: string,
  leaderBranch: string,
  leaderSha: string,
  mergeCommit: string,
  hookConfig: GitConfigSetting[] = [],
  publishedTree = repoRoot,
  workerSha?: string,
  verifyBeforePublish?: () => boolean,
  revalidateWorker?: () => LeaderAdvance | undefined,
  record?: { tip: string; ref: string; oldTarget: string },
): LeaderAdvance {
  let leaderWt: string | undefined;
  try {
    leaderWt = leaderWorktreePath(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  const recordAlreadySettled = record !== undefined && record.oldTarget === record.tip;
  /** Throws when Git cannot tell, which is no reason to drop the commit of a hook. */
  const keepsHistory = (tip: string): boolean => (workerSha ? [leaderSha, workerSha] : [leaderSha]).every((base) => {
    try {
      gitOutput(repoRoot, 'merge-base', '--is-ancestor', '--', base, tip);
      return true;
    } catch (err) {
      if ((err as { status?: number }).status === 1) return false;
      throw err;
    }
  });
  // The signature check runs a configured program, so the worker is read after it.
  const revalidateSource = (): LeaderAdvance | undefined =>
    verifyBeforePublish?.() ? { status: 'signature-rejected' } : revalidateWorker?.();
  // Read the ref and checkout again right before the update:
  // a reset during the merge must not be carried forward.
  const pinned = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha, { path: leaderWt });
  if (pinned) return pinned;
  if (leaderWt) {
    const landed = fastForwardLeaderWorktree(
      repoRoot, leaderWt, leaderBranch, mergeCommit, leaderSha, false, revalidateSource,
    );
    return landed.status === 'advanced'
      ? { status: 'advanced', checkoutRequired: true, recordSettled: recordAlreadySettled }
      : landed;
  }

  // Without a leader checkout, run post-merge against the candidate tree and
  // publish its valid result in the same compare-and-swap. The hook sees the
  // old leader ref; a refused publication leaves the leader untouched for retry.
  if (verifyBeforePublish?.()) return { status: 'signature-rejected' };
  const beforeHook = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha, { path: leaderWt });
  if (beforeHook) return beforeHook;
  try {
    runPostMergeHook(publishedTree, hookConfig, leaderHookSource(repoRoot, leaderBranch, publishedTree, leaderSha));
  } catch (err) {
    // The hook never ran or did not finish, so publishing would skip its work without telling anyone.
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  // The post-merge hook can move the leader ref; it may also create a checkout.
  const afterHook = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha);
  if (afterHook) return afterHook;
  // The hook can create a worktree for the leader, so re-resolve the checkout
  // before verifying and publishing the final tip.
  let leaderWtAfter: string | undefined;
  try {
    leaderWtAfter = leaderWorktreePath(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  // The post-merge hook can change repository config before the ref update.
  if (verifyBeforePublish?.()) return { status: 'signature-rejected' };
  // Verification runs a configured gpg program; the leader can change under it.
  const afterVerify = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha, { path: leaderWtAfter });
  if (afterVerify) return afterVerify;
  let finalTip = mergeCommit;
  let rejectedHookTip: string | undefined;
  try {
    const hookTip = gitOutput(publishedTree, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
    if (hookTip !== mergeCommit) {
      if (keepsHistory(hookTip)) finalTip = hookTip;
      else rejectedHookTip = hookTip;
    }
  } catch (err) {
    // Status 1 means that the hook left HEAD without a commit. After any other error the hook may have made one.
    if ((err as { status?: number }).status !== 1) return { status: 'blocked', detail: gitErrorText(err) };
  }

  const advanced: LeaderAdvance = rejectedHookTip === undefined
    ? { status: 'advanced', checkoutRequired: false, recordSettled: recordAlreadySettled }
    : { status: 'advanced', rejectedHookTip, checkoutRequired: false, recordSettled: recordAlreadySettled };
  if (leaderWtAfter) {
    const landed = fastForwardLeaderWorktree(
      repoRoot, leaderWtAfter, leaderBranch, finalTip, leaderSha, true, revalidateSource,
    );
    return landed.status === 'advanced' ? { ...advanced, checkoutRequired: true } : landed;
  }
  const workerBlocked = revalidateWorker?.();
  if (workerBlocked) return workerBlocked;
  try {
    if (record) {
      // Without a leader worktree the branch moves by a ref update, so move it and
      // settle the pending merged-tip record in one atomic ref transaction.
      execFileSync('git', ['update-ref', '--stdin'], {
        cwd: repoRoot,
        input: [
          `update refs/heads/${leaderBranch} ${finalTip} ${leaderSha}`,
          `update ${record.ref} ${record.tip} ${record.oldTarget}`,
          '',
        ].join('\n'),
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true,
      });
      return { ...advanced, recordSettled: true };
    }
    gitOutput(repoRoot, 'update-ref', '-m', 'omc auto-merge', `refs/heads/${leaderBranch}`, finalTip, leaderSha);
    return advanced;
  } catch (err) {
    let after: string | undefined;
    try {
      after = gitRevParseHead(repoRoot, leaderBranch);
    } catch {
      // Unknown ref state; report the update failure below.
    }
    if (after === finalTip) return advanced;
    if (after !== undefined && after !== leaderSha) return { status: 'moved' };
    return { status: 'blocked', detail: gitErrorText(err) };
  }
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

function fetchLeaderBranch(worktreePath: string, leaderBranch: string, helperWorktree = false): void {
  try {
    gitOutput(worktreePath, 'fetch', '--no-tags', ...(helperWorktree ? ['--no-recurse-submodules'] : []), 'origin', leaderBranch);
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
  try {
    ensureMergerWorktree(config.repoRoot, mergerPath, leaderBranchName);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    let hint: string | undefined;
    try {
      hint = autoMergeCommandDirectoryHint(
        leaderConfigContext(config.repoRoot, leaderBranchName, mergerPath), { error: message },
      );
    } catch {
      // Report the original failure when checkout discovery is also unreadable.
    }
    throw hint === undefined ? err : new Error(`${message}\n${hint}`, { cause: err });
  }
  await ensureLeaderInbox(config.teamName, config.cwd);

  // Merged tips are recorded only as private refs; settle and load them before taking service ownership.
  const mergedTips = new Set<string>(loadMergedTips(config.repoRoot, config.teamName, leaderBranchName));
  // Tip and merge commit of publications whose worker was unregistered while Git could not tell whether they reached the
  // leader. The pending ref keeps the same record for a restart, which settles it before anything is merged.
  const unsettledTips = new Map<string, string>();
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
    ? undefined : {
        generation: config.serviceGeneration,
        attemptId: config.serviceAttemptId,
        ...(config.instanceId === undefined ? {} : { instanceId: config.instanceId }),
      };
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
  // Verified receiver bases survive a restart while their publication is pending.
  const workerBaseShas = new Map<string, string>();
  // Withdrawn worker tips stay ineligible on their old history until a reset or rebase onto the leader.
  const withdrawnTips = new Map<string, WithdrawnRecord>();
  // A withdrawn publication still holds other workers back, while the publishing worker keeps its own fence lifecycle.
  // This outlasts that fence: the worker may still have to publish its replacement work after a restart.
  const withdrawnTipOwners = new Map<string, string>();
  // Published tips in a worker's history that its base may not cover: the sides of a delivery the leader lost, and what a
  // rewritten branch kept of its own publication. One base cannot cover two unrelated tips.
  const lostDeliveries = new Map<string, LostDeliveries>();
  /** Commits of the saved state that no ref keeps. See PersistedState.unkeptShas. */
  const unkeptCommits = new Set<string>();
  if (existsSync(persistedPath)) {
    try {
      const saved = JSON.parse(readFileSync(persistedPath, 'utf-8')) as PersistedState;
      const pending = saved.pendingFanOut;
      if (pending?.leaderBranch === leaderBranchName && pending.instanceId === config.instanceId) {
        for (const [name, tips] of Object.entries(pending.workers)) {
          if (tips
            && (tips.checkoutRequired === undefined || typeof tips.checkoutRequired === 'boolean')
            && [tips.leaderSha, tips.workerSha, tips.candidate, ...Object.values(tips.receiverBases ?? {})].every(
              sha => typeof sha === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha),
            )) pendingFanOut.set(name, tips);
        }
      }
      if (saved.baseShas && typeof saved.baseShas === 'object' && !Array.isArray(saved.baseShas)) {
        const pendingReceivers = new Set<string>();
        for (const publication of pendingFanOut.values()) {
          for (const name of Object.keys(publication.receiverBases ?? {})) pendingReceivers.add(name);
        }
        for (const [name, sha] of Object.entries(saved.baseShas)) {
          if (pendingReceivers.has(name) && typeof sha === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
            workerBaseShas.set(name, sha);
          }
        }
      }
      // A withdrawal fence belongs to one team instance and leader branch, matching pendingFanOut.
      // With no instanceId configured, absent instanceIds compare equal, but the leader branch must still match.
      const withdrawn = saved.withdrawnShas;
      if (withdrawn
        && withdrawn.leaderBranch === leaderBranchName
        && withdrawn.workers
        && typeof withdrawn.workers === 'object'
        && !Array.isArray(withdrawn.workers)) {
        const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
        for (const [name, record] of Object.entries(withdrawn.workers)) {
          const tip = typeof record === 'string'
            ? record
            : record && typeof record === 'object' && !Array.isArray(record) && typeof record.tip === 'string'
              ? record.tip : undefined;
          if (!tip || !shaPattern.test(tip) || withdrawn.instanceId !== config.instanceId) continue;
          if (typeof record === 'string') {
            withdrawnTips.set(name, { tip: record });
            continue;
          }
          withdrawnTips.set(name, {
            tip: record.tip,
            ...(typeof record.base === 'string' && shaPattern.test(record.base) ? { base: record.base } : {}),
          });
        }
      }
      const owners = saved.withdrawnTipOwners;
      if (owners?.leaderBranch === leaderBranchName) {
        for (const [tip, name] of Object.entries(owners.tips ?? {})) {
          if (OBJECT_SHA.test(tip) && typeof name === 'string') withdrawnTipOwners.set(tip, name);
        }
      }
      if (Array.isArray(saved.unkeptShas)) {
        for (const sha of saved.unkeptShas) if (typeof sha === 'string') unkeptCommits.add(sha);
      }
      const lost = saved.lostDeliveries;
      if (lost?.leaderBranch === leaderBranchName && lost.instanceId === config.instanceId) {
        for (const [name, record] of Object.entries(lost.workers ?? {})) {
          if (Array.isArray(record?.tips) && record.tips.length > 0
            && [record.base, ...record.tips].every(sha => typeof sha === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha))) {
            lostDeliveries.set(name, { tips: record.tips, base: record.base });
          }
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
  let pollCycleCount = 0;

  // Refs that keep the commits named in the saved state from being pruned: without them Git cannot tell which commits of
  // a removed publication a worker still has.
  let keptCommits: Set<string> | undefined;

  function updateKeptCommits(change: 'update' | 'delete', shas: string[]): void {
    const run = (batch: string[]): void => {
      execFileSync('git', ['update-ref', '--stdin'], {
        cwd: config.repoRoot,
        input: batch.map((sha) => `${change} ${keptCommitRefs(config.repoRoot, config.teamName)}${sha}${change === 'update' ? ` ${sha}` : ''}\n`).join(''),
        stdio: 'pipe',
        windowsHide: true,
      });
      for (const sha of batch) {
        if (change === 'update') {
          keptCommits!.add(sha);
          unkeptCommits.delete(sha);
        } else {
          keptCommits!.delete(sha);
        }
      }
    };
    if (!shas.length) return;
    try {
      run(shas);
    } catch {
      // One commit that is already gone must not leave the others unprotected. The next save tries the rest again.
      for (const sha of shas) {
        try {
          run([sha]);
        } catch {
          if (change === 'update' && isMissingObject(sha)) keptCommits!.add(sha);
        }
      }
    }
  }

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
    if (!ownsService()) return;
    if (service) {
      try {
        if (existsSync(persistedPath)) {
          const saved = JSON.parse(readFileSync(persistedPath, 'utf-8')) as Partial<PersistedState> | null;
          const savedService = saved?.service;
          if (savedService
            && service.instanceId !== undefined
            && savedService.instanceId === service.instanceId
            && Number.isSafeInteger(savedService.generation)
            && (savedService.generation > service.generation
              || (savedService.generation === service.generation && savedService.attemptId !== service.attemptId))) return;
        }
      } catch {
        // An unreadable state file cannot claim ownership.
      }
    }
    const pendingReceivers = new Set<string>();
    for (const publication of pendingFanOut.values()) {
      for (const name of Object.keys(publication.receiverBases ?? {})) pendingReceivers.add(name);
    }
    const baseShas = Object.fromEntries(
      Array.from(workerBaseShas).filter(([name]) => pendingReceivers.has(name)),
    );
    const named = new Set([
      ...Object.values(baseShas),
      ...Array.from(pendingFanOut.values()).flatMap((tips) => [tips.leaderSha, tips.workerSha, ...Object.values(tips.receiverBases ?? {})]),
      ...Array.from(withdrawnTips.values()).flatMap(({ tip, base }) => (base ? [tip, base] : [tip])),
      ...Array.from(lostDeliveries.values()).flatMap(({ tips, base }) => [...tips, base]),
    ]);
    try {
      if (!keptCommits) {
        keptCommits = new Set(listKeptCommits(config.repoRoot, config.teamName));
        for (const sha of keptCommits) unkeptCommits.delete(sha);
      }
      updateKeptCommits('update', [...named].filter((sha) => !keptCommits!.has(sha)));
    } catch {
      // The next save tries again.
    }
    for (const sha of named) if (!keptCommits?.has(sha)) unkeptCommits.add(sha);
    for (const sha of unkeptCommits) if (!named.has(sha)) unkeptCommits.delete(sha);
    const heldNotices: Record<string, HeldNotice> = Object.fromEntries(savedNotices);
    for (const worker of workers.values()) {
      const { rewrittenBaseReported: baseSha, lookalikeReported: lookalikeSha, heldTipSha: tipSha } = worker;
      if (baseSha || lookalikeSha || tipSha) heldNotices[worker.workerName] = { baseSha, lookalikeSha, tipSha };
    }
    const payload: PersistedState = {
      lastShas: Object.fromEntries(
        Array.from(workers.values()).map((w) => [w.workerName, w.lastObservedSha]),
      ),
      ...(Object.keys(baseShas).length ? { baseShas } : {}),
      ...(withdrawnTips.size ? {
        withdrawnShas: { instanceId: config.instanceId, leaderBranch: leaderBranchName, workers: Object.fromEntries(withdrawnTips) },
      } : {}),
      ...(lostDeliveries.size ? {
        lostDeliveries: { instanceId: config.instanceId, leaderBranch: leaderBranchName, workers: Object.fromEntries(lostDeliveries) },
      } : {}),
      ...(withdrawnTipOwners.size ? {
        withdrawnTipOwners: { leaderBranch: leaderBranchName, tips: Object.fromEntries(withdrawnTipOwners) },
      } : {}),
      ...(Object.keys(heldNotices).length > 0 ? { heldNotices } : {}),
      ...(service ? { service } : {}),
      ...(pendingFanOut.size ? {
        pendingFanOut: { instanceId: config.instanceId, leaderBranch: leaderBranchName, workers: Object.fromEntries(pendingFanOut) },
      } : {}),
      ...(unkeptCommits.size ? { unkeptShas: [...unkeptCommits] } : {}),
    };
    try {
      atomicWriteJson(persistedPath, payload);
      if (keptCommits) updateKeptCommits('delete', [...keptCommits].filter((sha) => !named.has(sha)));
    } catch {
      // Retain in-memory retries even when the state directory is unavailable.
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
  function recordCarriedCommits(entry: WorkerEntry, commits: string[], workerSha: string): boolean {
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
        const tip = carryingTipAt(config.repoRoot, saved, workerSha);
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
   * the leader has again stay: the merge can still fail, and the leader can drop the change once more. One that only takes something out
   * stays while the worker keeps a part of that against the merge base. A commit that Git has pruned can no longer be compared.
   */
  function releaseCarriedCommits(entry: WorkerEntry, tips?: WorkerTips): void {
    const hadCommits = Array.from(carriedByBranch.get(entry.workerBranch) ?? []);
    const keepsRemoval = (sha: string, { workerSha, leaderSha }: WorkerTips): boolean => {
      const saved = loadCarryingTip(config.repoRoot, config.teamName, entry.workerBranch);
      const bases = mergeBases(workerSha, leaderSha);
      return saved !== undefined && bases.length > 0
        && keepsRemovalOf(config.repoRoot, sha, carryingTipAt(config.repoRoot, saved, workerSha), bases, bases[0]!);
    };
    const released = hadCommits.filter((sha) => tips === undefined || isMissingObject(sha) || isDroppedLeaderCommit(sha, tips.leaderSha)
      || (!addsAnything(config.repoRoot, sha) && !keepsRemoval(sha, tips)));
    if (released.length === 0) return;
    const kept = hadCommits.filter((sha) => !released.includes(sha));
    if (kept.length > 0) carriedByBranch.set(entry.workerBranch, new Set(kept));
    else carriedByBranch.delete(entry.workerBranch);
    unpinCarriedCommits(config.repoRoot, config.teamName, entry.workerBranch, released, kept.length === 0);
  }

  async function applyWithdrawnStatus(
    entry: WorkerEntry,
    status: 'integrated' | 'inherited' | 'withdrawn' | 'eligible' | 'unknown' | 'unreadable',
    tips: WorkerTips,
  ): Promise<void> {
    // An unreadable Git read holds the worker without deleting or reporting anything yet.
    if (status === 'unreadable') return;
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
        const recorded = recordCarriedCommits(entry, droppedCommitsToRecord(entry.workerBranch, tips), tips.workerSha);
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
    recordCarriedCommits(entry, droppedCommitsToRecord(entry.workerBranch, tips), tips.workerSha);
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
      // Git keeps every commit that a branch contains, so a pruned commit is in none of them.
      if (isMissingObject(ancestor) && !isMissingObject(descendant)) return false;
      throw err;
    }
  }

  /** The newest commits that both histories contain. */
  function sharedTips(first: string, second: string): string[] {
    try {
      return gitOutput(config.repoRoot, 'merge-base', '--all', '--', first, second).split('\n').filter(Boolean);
    } catch (err) {
      if ((err as { status?: number }).status === 1 || isMissingObject(first)) return [];
      throw err;
    }
  }

  /** Git pruned the commit because no ref could keep it, so nobody can tell which part of it a worker still holds. */
  function isLostEvidence(sha: string): boolean {
    return unkeptCommits.has(sha) && isMissingObject(sha);
  }

  function collectReceiverBases(workerName: string): Record<string, string> {
    const receiverBases: Record<string, string> = {};
    for (const other of workers.values()) {
      if (other.workerName !== workerName && other.baseSha && !withdrawnTips.has(other.workerName)) {
        receiverBases[other.workerName] = other.baseSha;
      }
    }
    return receiverBases;
  }

  // Only a completed Git answer can discard a saved receiver base. A failed read keeps it pending for a later check.
  function checkReceiverBase(base: string, receiverSha: string, targetSha: string): 'keep' | 'drop' | 'delivered' | 'unknown' {
    try {
      if (isAncestor(targetSha, receiverSha)) return 'delivered';
      if (!isAncestor(base, receiverSha) || !isAncestor(base, targetSha)) return 'drop';
      return 'keep';
    } catch {
      return 'unknown';
    }
  }

  /**
   * Whether the worker has commits of `part` that the leader does not. A rewritten worker may hold only its first commits.
   * A copied or rebased commit restored on the leader counts as present, as in carriesWithdrawnWork().
   * When Git can no longer tell, any commit the leader lacks may be one of them.
   */
  function holdsLostPart(part: string, workerSha: string, leaderSha: string, ownExempt = false): boolean {
    if (isLostEvidence(part)) return !isAncestor(workerSha, leaderSha);
    const sharedBases = sharedTips(part, workerSha).filter((sha) => !isAncestor(sha, leaderSha));
    // The worker may publish a rewritten copy of its own undone publication. A missing part cannot be compared by
    // patch id; the isLostEvidence case above is the conservative one.
    if (sharedBases.length === 0 && (ownExempt || isMissingObject(part))) return false;
    // A rewritten worker shares no commit with the part but can still hold a cherry-picked copy of it.
    return carriesWithdrawnWork([{ sha: part, sharedBases }], workerSha, leaderSha);
  }

  /** `base` is a leader commit without these parts. A worker that drops them can start again from it or from a later one. */
  function rememberLostParts(workerName: string, parts: string[], base: string): void {
    const known = lostDeliveries.get(workerName)?.tips ?? [];
    const added = parts.filter((sha) => !known.includes(sha));
    if (!added.length) return;
    lostDeliveries.set(workerName, { tips: [...known, ...added], base });
    persistState();
  }

  // The worker's base covers only one of these tips, so nothing of the worker merges while the leader lacks any of them.
  // They are forgotten only once the leader has the whole worker branch: a restart can bring an older base back.
  // Throws when Git cannot tell.
  function lostDeliveryBlocks(entry: WorkerEntry, tips: WorkerTips): boolean {
    return (lostDeliveries.get(entry.workerName)?.tips ?? [])
      .some((part) => holdsLostPart(part, tips.workerSha, tips.leaderSha, withdrawnTipOwners.get(part) === entry.workerName));
  }

  // A worker that dropped a lost delivery, for example with a reset and new commits between two polls, also dropped the
  // base that delivery gave it. It gets a common base with the leader that is not older than the loss.
  function baseAfterDroppedDelivery(entry: WorkerEntry, tips: WorkerTips): string | undefined {
    const lost = lostDeliveries.get(entry.workerName);
    if (!lost || !entry.baseSha || isAncestor(entry.baseSha, tips.workerSha)) return undefined;
    return sharedTips(tips.workerSha, tips.leaderSha).find((sha) => sha === tips.leaderSha || isAncestor(lost.base, sha));
  }

  // A receiver can already hold a publication, for example when a post-merge hook rebased it. Its baseline moves to what it
  // received, as after our own rebase: an older one would let its next publication replay the delivery after a leader reset.
  // Returns whether the receiver holds the delivery. Throws when Git cannot tell, so the caller can keep the evidence.
  function adoptDelivery(entry: WorkerEntry, receiverSha: string, delivery: WorkerTips, leaderSha: string): boolean {
    // A hook may amend the merge, so the delivery is recognized by both histories it joins, not by its own SHA.
    const parts = [delivery.leaderSha, delivery.workerSha];
    // The delivery can replace a base that covers other published work, so that base is remembered with it.
    const published = [...parts, ...[entry.baseSha, workerBaseShas.get(entry.workerName)].filter((sha) => sha !== undefined)];
    rememberLostParts(entry.workerName, published.filter((sha) => holdsLostPart(sha, receiverSha, leaderSha)), leaderSha);
    if (withdrawnTips.has(entry.workerName)) return false;
    const own = pendingPublicationStatus(entry);
    if (own === 'unreadable') throw new Error(`Could not verify the publication of ${entry.workerName}`);
    if (own === 'withdrawn') return false;
    const complete = parts.every((sha) => isAncestor(sha, receiverSha));
    // A part the leader no longer has stays the baseline, so the receiver cannot publish it again. A rewritten
    // receiver may have kept only the first commits of a part.
    const base = (complete ? parts : parts.flatMap((sha) => sharedTips(sha, receiverSha)))
      .find((sha) => !isAncestor(sha, leaderSha)) ?? (complete ? leaderSha : undefined);
    if (!base || !isAncestor(base, receiverSha)) return false;
    for (const known of [entry.baseSha, workerBaseShas.get(entry.workerName)]) {
      if (known && known !== base && isAncestor(base, known) && isAncestor(known, receiverSha)) return true;
    }
    setWorkerBase(entry, base);
    entry.rebaseBaseSha = base;
    return true;
  }

  // A publication the leader lost stays pending until each receiver it may have reached was checked. Until then the
  // receiver's older base would merge the removed work again, so the receiver checks for such deliveries itself.
  function settleLostDeliveries(entry: WorkerEntry): 'none' | 'adopted' | 'unreadable' {
    let result: 'none' | 'adopted' = 'none';
    try {
      for (const [sender, pending] of [...pendingFanOut]) {
        if (sender === entry.workerName || !(entry.workerName in (pending.receiverBases ?? {}))) continue;
        const published = gitRevParseHead(config.repoRoot, leaderBranchName);
        if (isAncestor(pending.leaderSha, published) && isAncestor(pending.workerSha, published)) continue;
        if (adoptDelivery(entry, gitRevParseHead(config.repoRoot, entry.workerBranch), pending, published)) result = 'adopted';
      }
    } catch {
      return 'unreadable';
    }
    return result;
  }

  function rememberPendingFanOut(workerName: string, tips: WorkerTips, candidate: string, checkoutRequired: boolean): void {
    const receiverBases = collectReceiverBases(workerName);
    const previous = pendingFanOut.get(workerName)?.receiverBases;
    if (previous) {
      for (const [receiverName, base] of Object.entries(previous)) {
        if (receiverName === workerName || receiverName in receiverBases || withdrawnTips.has(receiverName)) continue;
        const receiver = workers.get(receiverName);
        if (!receiver) {
          receiverBases[receiverName] = base;
          continue;
        }
        if (pendingPublicationStatus(receiver) !== 'none') continue;
        let receiverSha: string;
        try {
          receiverSha = gitRevParseHead(config.repoRoot, receiver.workerBranch);
        } catch {
          receiverBases[receiverName] = base;
          continue;
        }
        const disposition = checkReceiverBase(base, receiverSha, candidate);
        if (disposition === 'drop' || disposition === 'delivered') continue;
        receiverBases[receiverName] = base;
        if (disposition === 'keep' && !receiver.baseSha) receiver.baseSha = base;
      }
    }
    pendingFanOut.set(workerName, { ...tips, candidate, receiverBases, checkoutRequired });
    persistState();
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

  function workerPublicationBlocker(entry: WorkerEntry, tips: WorkerTips): LeaderAdvance | undefined {
    let liveWorkerSha: string;
    try {
      liveWorkerSha = gitRevParseHead(config.repoRoot, entry.workerBranch);
    } catch {
      return { status: 'moved' };
    }
    try {
      if (!isAncestor(tips.workerSha, liveWorkerSha)) return { status: 'moved' };
    } catch {
      return { status: 'moved' };
    }
    try {
      if (rebaseStateDir(entry.workerWorktreePath)) return { status: 'rebase-in-progress' };
    } catch {
      return { status: 'moved' };
    }
    if (isHookPaused(entry.workerWorktreePath)) return { status: 'rebase-in-progress' };
    const withdrawal = withdrawalDisposition(entry, { workerSha: liveWorkerSha, leaderSha: tips.leaderSha });
    if (withdrawal === 'blocked' || withdrawal === 'unreadable') {
      return { status: 'moved' };
    }
    return undefined;
  }

  function observeTip(entry: WorkerEntry, workerSha: string): boolean {
    if (entry.lastObservedSha === workerSha) return false;
    entry.lastObservedSha = workerSha;
    entry.lastCheckedLeaderSha = undefined;
    persistState();
    return true;
  }

  // Only a successful object lookup confirms absence; any real Git failure answers false and stays blocking.
  function isMissingObject(sha: string): boolean {
    try {
      const object = execFileSync('git', ['cat-file', '--batch-check'], {
        cwd: config.repoRoot,
        input: sha + '\n',
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true,
      }).trim();
      return object === sha + ' missing';
    } catch {
      return false;
    }
  }

  function isInheritedTip(entry: WorkerEntry, workerSha: string): boolean {
    const inheritedSha = entry.rebaseBaseSha;
    if (!inheritedSha) return false;
    try {
      return isAncestor(workerSha, inheritedSha);
    } catch (err) {
      // A reset to a newly verified base can leave the previous rebase target unreachable.
      if (!isMissingObject(inheritedSha)) throw err;
      // The base stays: a worker that dropped a lost delivery recovers only while it is known to have had one.
      entry.rebaseBaseSha = undefined;
      return false;
    }
  }

  // A withdrawal fence blocks every saved base while the worker keeps the withdrawn tip's history.
  // A reset or rebase onto the leader that drops that history clears the fence and recovers
  // with a common base of worker and leader that is not older than the withdrawal.
  // A withdrawn tip that the leader later accepted ends the fence without claiming the leader tip as
  // the worker's base; the caller adopts the withdrawn tip when both branches still contain it.
  // A pruned withdrawn object can no longer be in the worker history; an unreadable Git answer
  // stays blocking but is retried by normal polling instead of looking like definitive ineligibility.
  function withdrawalDisposition(
    entry: WorkerEntry,
    tips: WorkerTips,
  ): 'none' | 'blocked' | 'unreadable' | { accepted: string } | { recovered: string } {
    const withdrawn = withdrawnTips.get(entry.workerName);
    if (!withdrawn) return 'none';
    try {
      if (isAncestor(withdrawn.tip, tips.leaderSha)) {
        if (droppedLeaderCommit(tips)) return 'blocked';
        withdrawnTips.delete(entry.workerName);
        persistState();
        return { accepted: withdrawn.tip };
      }
    } catch {
      if (!isMissingObject(withdrawn.tip)) return 'unreadable';
    }
    let commonBase: string;
    try {
      commonBase = gitOutput(config.repoRoot, 'merge-base', '--', tips.workerSha, tips.leaderSha);
    } catch (err) {
      return (err as { status?: number }).status === 1 ? 'blocked' : 'unreadable';
    }
    if (!commonBase) return 'blocked';
    let withdrawnGone = true;
    let restoredCopy = false;
    let shared: string[] = [];
    try {
      const out = gitOutput(config.repoRoot, 'merge-base', '--all', '--', withdrawn.tip, tips.workerSha);
      shared = out ? out.split('\n').filter(Boolean) : [];
    } catch (err) {
      if ((err as { status?: number }).status !== 1 && !isMissingObject(withdrawn.tip)) return 'unreadable';
      // The leader has the whole worker branch, or the worker may still hold first commits of the withdrawn tip.
      if (isLostEvidence(withdrawn.tip)) withdrawnGone = commonBase === tips.workerSha;
    }
    let sharedOutsideLeader: string[];
    try {
      sharedOutsideLeader = shared.filter((base) => !isAncestor(base, tips.leaderSha));
    } catch {
      return 'unreadable';
    }
    if (sharedOutsideLeader.length > 0) {
      try {
        if (carriesWithdrawnWork([{ sha: withdrawn.tip, sharedBases: sharedOutsideLeader }], tips.workerSha, tips.leaderSha)) {
          return 'blocked';
        }
      } catch {
        return 'unreadable';
      }
      restoredCopy = true;
    }
    if (!withdrawnGone) return 'blocked';
    if (!restoredCopy) {
      try {
        // A worker holding the whole leader tip needs no recorded base, so a later leader rewind can recover.
        if (commonBase !== tips.leaderSha
          && (!withdrawn.base || !isAncestor(withdrawn.base, commonBase))) return 'blocked';
      } catch {
        return 'unreadable';
      }
    }
    try {
      if (droppedLeaderCommit(tips)) return 'blocked';
    } catch {
      return 'unreadable';
    }
    withdrawnTips.delete(entry.workerName);
    persistState();
    return { recovered: commonBase };
  }

  /** The exemption ends once the leader has the tip, so a restart must not bring it back after a later reset. */
  function clearTipOwner(tip: string): void {
    if (withdrawnTipOwners.delete(tip)) persistState();
  }

  /** True when the leader contains every patch of the tip, including as copied commits with other ids. */
  function leaderRestoresTip(tip: string, leaderSha: string): boolean {
    const recorded = patchSetNotIn(tip, leaderSha);
    let patched = 0;
    for (const count of recorded.counts.values()) patched += count;
    // Merge or empty commits have no patch id; only a verified patch-for-patch restoration clears the exemption.
    if (recorded.ids.size === 0 || patched !== recorded.commitCount) return false;
    const leader = patchSetNotIn(leaderSha, tip);
    for (const [patchId, count] of recorded.counts) {
      if ((leader.counts.get(patchId) ?? 0) < count) return false;
    }
    // A copied patch only in the leader's history may have been reverted or overwritten since.
    for (const patchId of recorded.ids) {
      if (copyWasUndone(commitsWithPatch(recorded, patchId), tip, leaderSha)) return false;
    }
    return true;
  }

  function clearRestoredTipOwners(leaderSha: string): void {
    for (const tip of [...withdrawnTipOwners.keys()]) {
      try {
        if (isAncestor(tip, leaderSha) || leaderRestoresTip(tip, leaderSha)) clearTipOwner(tip);
      } catch (err) {
        if (!isMissingObject(tip)) throw err;
      }
    }
  }

  /** Record a worker's withdrawn tip; an exempt record keeps its owner's own fence lifecycle. */
  function applyWithdrawalFence(
    entry: WorkerEntry,
    workerSha: string,
    published: string,
    ownerExempt: boolean,
    pendingWorkerSha?: string,
  ): boolean {
    const withdrawn = withdrawnTips.get(entry.workerName);
    let changed = false;
    // A repeated check of the receivers keeps the fence it started with.
    const repeated = pendingWorkerSha === workerSha && withdrawn?.tip === workerSha;
    if (!repeated && (!withdrawn || withdrawn.tip !== workerSha || withdrawn.base !== published)) {
      withdrawnTips.set(entry.workerName, { tip: workerSha, base: published });
      changed = true;
    }
    if (ownerExempt && withdrawnTipOwners.get(workerSha) !== entry.workerName) {
      withdrawnTipOwners.set(workerSha, entry.workerName);
      changed = true;
    }
    return changed;
  }

  // A publication the leader lost invalidates every saved base for this worker so an older pending
  // fan-out or a later registration cannot make the withdrawn commits eligible again.
  function withdrawPublication(entry: WorkerEntry, workerSha: string, published: string, ownerExempt = false): void {
    const pending = pendingFanOut.get(entry.workerName);
    const pendingWorkerSha = pending?.workerSha;
    let changed = pendingFanOut.delete(entry.workerName);
    // The fence below ends once the leader has what the worker kept of this tip. The worker may also hold the leader side
    // of the publication, so both sides are remembered on their own.
    if (pending) rememberLostParts(entry.workerName, [pending.leaderSha, pending.workerSha], published);
    // The worker may have received other lost work after this publication, which the fence on this tip does not cover.
    const settled = settleLostDeliveries(entry) !== 'unreadable';
    const unverified: Record<string, string> = {};
    for (const [receiverName, receiverBase] of Object.entries(pending?.receiverBases ?? {})) {
      if (!pending) continue;
      // After a restart the receiver may not be registered yet. Its saved base is corrected now, while the delivery is still known.
      const receiver = workers.get(receiverName) ?? {
        workerName: receiverName,
        workerBranch: getBranchName(config.teamName, receiverName),
        workerWorktreePath: getWorktreePath(config.repoRoot, config.teamName, receiverName),
        lastObservedSha: '',
        consecutiveFailures: 0,
      };
      try {
        adoptDelivery(receiver, gitRevParseHead(config.repoRoot, receiver.workerBranch), pending, published);
      } catch {
        // A worker without a worktree is gone; any other failed read is repeated.
        if (existsSync(receiver.workerWorktreePath)) unverified[receiverName] = receiverBase;
      }
    }
    if (pending && Object.keys(unverified).length) pendingFanOut.set(entry.workerName, { ...pending, receiverBases: unverified });
    if (settled && retireReceiver(entry.workerName)) changed = true;
    if (workerBaseShas.delete(entry.workerName)) changed = true;
    if (applyWithdrawalFence(entry, workerSha, published, ownerExempt, pendingWorkerSha)) changed = true;
    entry.baseSha = undefined;
    if (changed) persistState();
  }

  // Check the worker's own pending publication before accepting any saved, fan-out or registration
  // base. An unconfirmed publication the leader lost is withdrawn; an unreadable state keeps blocking.
  function pendingPublicationStatus(
    entry: WorkerEntry,
  ): 'none' | 'confirmed' | 'withdrawn' | 'unreadable' {
    const pending = pendingFanOut.get(entry.workerName);
    if (!pending) return 'none';
    let published: string;
    try {
      published = gitRevParseHead(config.repoRoot, leaderBranchName);
    } catch {
      return 'unreadable';
    }
    try {
      if (isAncestor(pending.leaderSha, published) && isAncestor(pending.workerSha, published)) {
        return 'confirmed';
      }
    } catch {
      return 'unreadable';
    }
    withdrawPublication(entry, pending.workerSha, published);
    return pendingFanOut.has(entry.workerName) ? 'unreadable' : 'withdrawn';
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
    // Or it merged the leader again and took the leader's version where the two conflicted.
    const tookOut = (base: string): boolean => remerge(repoRoot, tip, base, workerSha) === 'same';
    const dropped = missing.map(([sha]) => sha);
    if ((bases.every(tookOut)
      || (workerBases.length > 0 && workerBases.every((base) => tookVersionOf(repoRoot, dropped, tip, base, workerSha))))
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
    const tips = gitOutput(config.repoRoot, 'log', '-g', '--format=%H', `refs/heads/${workerBranch}`, '--').split('\n');
    return Array.from(new Set(tips)).some((tip) => OBJECT_SHA.test(tip) && isAncestor(sha, tip));
  }

  /**
   * Whether a leader commit is the merge that published this worker's own branch: its second parent was that branch's tip.
   * What a worker may publish again after such a merge was undone is decided by the withdrawal records, not by the dropped merge.
   */
  function publishedWorker(workerBranch: string, sha: string): boolean {
    const [, second, ...more] = gitOutput(config.repoRoot, 'rev-parse', `${sha}^@`).split('\n').filter(Boolean);
    if (!second || more.length > 0) return false;
    return gitOutput(config.repoRoot, 'log', '-g', '--format=%H', `refs/heads/${workerBranch}`, '--').split('\n').includes(second);
  }

  /**
   * Whether the worker still has a part of a dropped commit that it had when it was held, although it rewrote its branch since: an edited line,
   * a file without telling lines, or the removal of a line.
   */
  function keepsEditedWorkOfHeldTip(sha: string, bases: string[], workerBranch: string, { workerSha, leaderSha }: WorkerTips): boolean {
    const saved = loadCarryingTip(config.repoRoot, config.teamName, workerBranch);
    if (saved === undefined || !isAncestor(sha, saved) || isAncestor(sha, workerSha)) return false;
    const tip = carryingTipAt(config.repoRoot, saved, workerSha);
    return keepsOpaqueFileOf(config.repoRoot, sha, leaderSha, tip) || keepsRemovalOf(config.repoRoot, sha, tip, bases, leaderSha)
      || keepsEditedLinesOf(config.repoRoot, sha, tip, bases, leaderSha, workerSha);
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
   * are left out: droppedLeaderCommit() judges those by what the worker's files have of them. So are merges of its own branch.
   */
  function carriedDroppedLeaderCommits(workerBranch: string, tips: WorkerTips, underNewIds = false): string[] {
    const { workerSha, leaderSha } = tips;
    const dropped = droppedLeaderEvidence(leaderSha);
    if (dropped.length === 0) return [];
    const carried: string[] = [];
    let bases: string[] | undefined;
    for (const sha of dropped) {
      if (underNewIds && (isAncestor(sha, workerSha) || publishedWorker(workerBranch, sha))) continue;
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
  function recordMergedTip(tip: string, settled: boolean, existed: boolean, exemptOwner?: string): void {
    let keepTip = true;
    let pruneError: unknown;
    const superseded: string[] = [];
    const missing: string[] = [];
    for (const existing of Array.from(mergedTips)) {
      if (existing === tip) continue;
      const existingExemptOwner = withdrawnTipOwners.get(existing);
      try {
        if (isAncestor(existing, tip)) {
          // An owner-exempt record cannot replace a record that is not exempt for that owner.
          if (exemptOwner === undefined || existingExemptOwner === exemptOwner) {
            superseded.push(existing);
            continue;
          }
        }
        if (keepTip && isAncestor(tip, existing)
          && (existingExemptOwner === undefined || existingExemptOwner === exemptOwner)) {
          keepTip = false;
        }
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

  /** Records publications of unregistered workers that reached the leader. One that Git cannot check yet stays unsettled. */
  function settleUnregisteredTips(): void {
    for (const [tip, candidate] of [...unsettledTips]) {
      try {
        const published = gitRevParseHead(config.repoRoot, leaderBranchName);
        if (pendingMergeLanded(config.repoRoot, leaderBranchName, published, tip, candidate)) {
          recordMergedTip(tip, false, mergedTips.has(tip));
          clearTipOwner(tip);
        }
        unsettledTips.delete(tip);
      } catch {
        // The next check tries again. Until then the tip counts as merged, which holds only workers that carry it.
      }
    }
  }

  function dropMergedTip(sha: string): void {
    mergedTips.delete(sha);
    unsettledTips.delete(sha);
    unpinMergedTip(config.repoRoot, config.teamName, sha);
    clearTipOwner(sha);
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
  ): 'integrated' | 'inherited' | 'withdrawn' | 'eligible' | 'unknown' | 'unreadable' {
    const pending = pendingPublicationStatus(entry);
    // A withdrawal made just now goes on to withdrawalDisposition(): the worker may already have replaced that work.
    if (pending === 'unreadable') return 'unreadable';
    const deliveries = settleLostDeliveries(entry);
    if (deliveries === 'unreadable') return 'unreadable';
    const { workerSha, leaderSha } = tips;
    try {
      clearRestoredTipOwners(leaderSha);
    } catch {
      return 'unreadable';
    }
    if (isAncestor(workerSha, leaderSha)) {
      const hadWithdrawn = withdrawnTips.delete(entry.workerName);
      if (lostDeliveries.delete(entry.workerName) || hadWithdrawn) persistState();
      setWorkerBase(entry, workerSha);
      entry.consecutiveFailures = 0;
      entry.publicationBlocker = undefined;
      return 'integrated';
    }
    // A recorded merged tip that the leader no longer contains and the worker still carries is withdrawn work.
    const outsideLeader: Array<{ sha: string; sharedBases: string[] }> = [];
    settleUnregisteredTips();
    try {
      for (const mergedSha of new Set([...mergedTips, ...unsettledTips.keys()])) {
        if (withdrawnTipOwners.get(mergedSha) === entry.workerName) continue;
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
    } catch {
      return 'unreadable';
    }
    try {
      if (lostDeliveryBlocks(entry, tips)) {
        if (withdrawnTips.has(entry.workerName)) return 'unknown';
        // Registration passes its base only once, so keep it until the leader has every side again.
        entry.baseSha ??= freshWorktreeBaseSha;
        return isInheritedTip(entry, workerSha) ? 'inherited' : 'unknown';
      }
    } catch {
      return 'unreadable';
    }
    const withdrawal = withdrawalDisposition(entry, tips);
    if (withdrawal === 'blocked') return 'unknown';
    if (withdrawal === 'unreadable') return 'unreadable';
    if (isInheritedTip(entry, workerSha)) {
      entry.lookalike = undefined;
      return 'inherited';
    }
    try {
      // A lost delivery can hold the worker like withdrawn work: a rewritten branch can copy a part with its context
      // shifted. An owner's own exempt publication, and a part Git pruned, are not compared as copies.
      const lostParts = (lostDeliveries.get(entry.workerName)?.tips ?? []).filter((part) => (
        withdrawnTipOwners.get(part) !== entry.workerName && !isMissingObject(part)
      ));
      entry.lookalike = findLookalike([...outsideLeader.map(({ sha }) => sha), ...lostParts], workerSha, leaderSha);
    } catch {
      return 'unreadable';
    }
    if (entry.lookalike) return 'unknown';
    if (entry.heldTipSha && isMissingObject(entry.heldTipSha)) entry.heldTipSha = undefined;
    if (withdrawal !== 'none' && 'recovered' in withdrawal) {
      setWorkerBase(entry, withdrawal.recovered);
      return 'eligible';
    }
    if (withdrawal !== 'none' && 'accepted' in withdrawal && isAncestor(withdrawal.accepted, workerSha)) {
      // Anchor on the accepted tip, not the leader tip: a later leader reset removing it must not
      // make the worker eligible to republish the removed history.
      setWorkerBase(entry, withdrawal.accepted);
      return 'eligible';
    }
    try {
      // The worker may have picked up a later leader commit that the leader dropped since. No base makes up for that.
      if (droppedLeaderCommit(tips)) {
        // A withdrawn worker's commits are recorded, so the hold outlasts the leader's reflog.
        return !formerLeaderCommit(tips) && carriesDroppedLeaderWork(entry.workerBranch, tips) ? 'withdrawn' : 'unknown';
      }
    } catch {
      return 'unreadable';
    }
    const baseCandidates = [
      deliveries === 'adopted' ? entry.baseSha : freshWorktreeBaseSha ?? entry.baseSha,
      entry.withdrawnBaseSha,
    ];
    if (entry.heldTipSha) baseCandidates.push(entry.heldTipSha);
    // After a held worker is released by a restored (copied) change, its old base can be the
    // common ancestor rather than the tip remembered while it was held.
    // The saved hold and the recorded merged work that both share show this also after a restart.
    try {
      if (heldWorkers.has(sanitizeName(entry.workerName)) || outsideLeader.some(({ sharedBases }) => sharedBases.length > 0)) baseCandidates.push(...mergeBases(workerSha, leaderSha));
    } catch {
      return 'unreadable';
    }
    for (let i = 0; i < baseCandidates.length; i += 1) {
      const baseSha = baseCandidates[i];
      if (!baseSha || (i > 0 && baseSha === baseCandidates[0])) continue;
      try {
        if (isAncestor(baseSha, workerSha) && isAncestor(baseSha, leaderSha)) {
          if (carriesDroppedLeaderWork(entry.workerBranch, tips, true)) return 'withdrawn';
          setWorkerBase(entry, baseSha);
          entry.withdrawnBaseSha = undefined;
          return 'eligible';
        }
      } catch {
        return 'unreadable';
      }
    }
    const newBase = baseAfterDroppedDelivery(entry, tips);
    if (newBase) {
      setWorkerBase(entry, newBase);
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

  // Forget one stale receiver entry in only the publication being processed, not in newer pending publications.
  function forgetReceiverBase(trackedBases: Record<string, string> | undefined, workerName: string): void {
    if (!trackedBases || !(workerName in trackedBases)) return;
    delete trackedBases[workerName];
    persistState();
  }

  function setWorkerBase(entry: WorkerEntry, baseSha: string | undefined): void {
    entry.baseSha = baseSha;
    if (!baseSha) return;
    const known = workerBaseShas.get(entry.workerName);
    if (known === baseSha) return;
    if (known) {
      let older = false;
      try {
        older = isAncestor(baseSha, known);
      } catch {
        // Let the verified base replace an unreadable one.
      }
      if (older) {
        let containsKnown: boolean | undefined;
        try {
          containsKnown = isAncestor(known, gitRevParseHead(config.repoRoot, entry.workerBranch));
        } catch {
          // A failed Git read keeps the remembered base.
          containsKnown = undefined;
        }
        // Keep the remembered newer base while the worker branch still contains it.
        if (containsKnown !== false) return;
      }
    }
    workerBaseShas.set(entry.workerName, baseSha);
    persistState();
  }

  function resetFanOutRetry(workerName: string): void {
    const receiver = workers.get(workerName);
    if (!receiver) return;
    receiver.fanOutFailures = 0;
    receiver.fanOutRetryAt = undefined;
  }

  function fetchLeaderOnce(worktreePath: string, cycle: LeaderFetchCycle, helperWorktree = false): void {
    if (cycle.leaderFetched) return;
    cycle.leaderFetched = true;
    fetchLeaderBranch(worktreePath, leaderBranchName, helperWorktree);
  }

  async function fanOutRebase(
    triggeringWorker: string,
    receiverBases?: Record<string, string>,
    cycle: LeaderFetchCycle = { leaderFetched: false },
  ): Promise<void> {
    for (const other of workers.values()) {
      if (stopped || !ownsService()) return;
      if (other.workerName === triggeringWorker) continue;
      const trackedBases = receiverBases ?? pendingFanOut.get(triggeringWorker)?.receiverBases;
      const savedBase = receiverBases?.[other.workerName] ?? trackedBases?.[other.workerName];
      if (receiverBases && !savedBase) continue;
      const wtPath = other.workerWorktreePath;
      const foreign = untrustedWorktreeGit(config.repoRoot, wtPath);
      if (foreign) {
        console.warn(`[team] rebase skipped for ${other.workerName}: ${wtPath}/.git names ${foreign}, not ${config.repoRoot}`);
        continue;
      }
      if (savedBase) {
        let disposition: 'keep' | 'drop' | 'delivered' | 'unknown';
        try {
          const receiverSha = gitRevParseHead(config.repoRoot, other.workerBranch);
          const leaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
          disposition = checkReceiverBase(savedBase, receiverSha, leaderSha);
          if (disposition === 'delivered') {
            // Retiring the receiver also removes it from older publications, so those the leader lost are settled first.
            const delivery = pendingFanOut.get(triggeringWorker);
            if (settleLostDeliveries(other) === 'unreadable') disposition = 'unknown';
            else if (delivery) adoptDelivery(other, receiverSha, delivery, leaderSha);
          }
        } catch {
          disposition = 'unknown';
        }
        if (disposition === 'delivered') {
          resetFanOutRetry(other.workerName);
          if (retireReceiver(other.workerName)) persistState();
          continue;
        }
        if (disposition === 'drop') {
          resetFanOutRetry(other.workerName);
          forgetReceiverBase(trackedBases, other.workerName);
          continue;
        }
        if (disposition === 'unknown') continue;
      }
      if ((other.fanOutRetryAt ?? 0) > pollCycleCount) continue;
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
        // An unknown receiver base is never rescued with an older saved base: if the leader was reset
        // after the newer base was published, rebasing from the older one would replay removed work.
        const status = workerStatus(other, tips, other.baseSha ?? savedBase);
        await applyWithdrawnStatus(other, status, tips);
        if (status === 'unknown' && savedBase) {
          if (other.baseSha === savedBase) other.baseSha = undefined;
          resetFanOutRetry(other.workerName);
          forgetReceiverBase(trackedBases, other.workerName);
          continue;
        }
        if (status !== 'integrated' && status !== 'eligible') continue;
        if (!canProcess(other) || isHookPaused(wtPath) || rebaseStateDir(wtPath)) continue;
        // Rebase refuses a dirty worktree: check locally before pausing cadence or contacting origin.
        if (rebaseWouldRefuseWorktree(wtPath)) continue;
        await logEvent({ type: 'rebase_triggered', worker: other.workerName });
        if (!canProcess(other)) continue;
        await pauseHookViaSentinel(wtPath);
        pausedHere = true;
        if (!canProcess(other)) continue;
        fetchLeaderOnce(wtPath, cycle);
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
            // git refused to start the rebase: no conflict to report.
            const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
            other.fanOutFailures = (other.fanOutFailures ?? 0) + 1;
            other.fanOutRetryAt = pollCycleCount + backoffTicks(other.fanOutFailures);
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
          if (!canProcess(other)) continue;
          await logEvent({ type: 'rebase_conflict', worker: other.workerName, data: { conflictingFiles } });
          if (!canProcess(other)) continue;
          resetFanOutRetry(other.workerName);
          if (retireReceiver(other.workerName)) persistState();
          continue;
        }

        other.baseSha = undefined;
        const rebased = readTips(other);
        if (rebased.leaderSha === tips.leaderSha && isAncestor(tips.leaderSha, rebased.workerSha)) {
          setWorkerBase(other, tips.leaderSha);
          other.rebaseBaseSha = tips.leaderSha;
        }
        resetFanOutRetry(other.workerName);
        if (retireReceiver(other.workerName)) persistState();
        observeTip(other, rebased.workerSha);
        other.lastCheckedLeaderSha = undefined;
        await logEvent({ type: 'rebase_succeeded', worker: other.workerName });
      } catch {
        // A ref, worktree, or sentinel check failed. Back off this receiver and continue with the others.
        other.fanOutFailures = (other.fanOutFailures ?? 0) + 1;
        other.fanOutRetryAt = pollCycleCount + backoffTicks(other.fanOutFailures);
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

  async function notifyMergeConflict(
    entry: WorkerEntry,
    conflictingFiles: string[],
    mergeBaseSha: string,
    note?: string,
  ): Promise<void> {
    const message = formatMergeConflictForLeader({
      workerName: entry.workerName,
      workerBranch: entry.workerBranch,
      leaderBranch: config.leaderBranch,
      conflictingFiles,
      mergeBaseSha,
      observedAt: Date.now(),
      ...(note === undefined ? {} : { note }),
    });
    await appendToLeaderInbox(config.teamName, message, config.cwd).catch(() => undefined);
    if (!ownsService()) return;
    await logEvent({
      type: 'merge_conflict',
      worker: entry.workerName,
      ...(note === undefined ? {} : { reason: note }),
      data: { conflictingFiles, mergeBaseSha, ...(note === undefined ? {} : { note }) },
    });
  }

  async function reportMergeConflict(
    entry: WorkerEntry,
    conflictingFiles: string[],
    mergeBaseSha: string,
    note?: string,
  ): Promise<void> {
    entry.consecutiveFailures += 1;
    await notifyMergeConflict(entry, conflictingFiles, mergeBaseSha, note);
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
      // The key says the notice reached the leader, so it is set only after the inbox write succeeds.
      try {
        await appendToLeaderInbox(config.teamName, formatLeaderBlockedMessage({
          workerName: entry.workerName,
          workerBranch: entry.workerBranch,
          leaderBranch: config.leaderBranch,
          worktreePath,
          detail,
        }), config.cwd);
      } catch {
        return 'leader-blocked'; // not marked as sent: the next attempt writes it again
      }
      entry.leaderBlockedKey = key;
      if (!ownsService()) return 'leader-blocked';
      await logEvent({ type: 'leader_blocked', worker: entry.workerName, reason: detail });
      await logEvent({ type: 'publication_blocked', worker: entry.workerName, reason: detail });
    }
    return 'leader-blocked';
  }

  /**
   * The newest published commit that a rewritten worker branch still contains, preferring one this publication added.
   * An amended merge keeps several unrelated ones, and the base covers one and is not saved, so all are remembered.
   */
  function retainedPublication(entry: WorkerEntry, tips: WorkerTips, liveWorkerSha: string): string | undefined {
    const shared = sharedTips(tips.workerSha, liveWorkerSha);
    rememberLostParts(entry.workerName, shared, tips.leaderSha);
    return shared.find(sha => !isAncestor(sha, tips.leaderSha)) ?? shared[0];
  }

  async function finishPublication(
    entry: WorkerEntry,
    tips: WorkerTips,
    candidate: string,
    deadline?: number,
    cycle: LeaderFetchCycle = { leaderFetched: false },
    publication?: { recordSettled: boolean; recordExisted: boolean },
  ): Promise<PendingReason | undefined> {
    // A hook may amend the merge, replacing its SHA while retaining both histories.
    const published = gitRevParseHead(config.repoRoot, leaderBranchName);
    const integrated = (published === candidate && !pendingFanOut.has(entry.workerName))
      || (isAncestor(tips.leaderSha, published) && isAncestor(tips.workerSha, published));
    const record = (exemptOwner?: string): void => {
      recordMergedTip(tips.workerSha, publication?.recordSettled ?? false, publication?.recordExisted ?? false, exemptOwner);
    };
    if (!integrated) {
      const ownerExempt = publication !== undefined;
      // Know the exemption before pruning refs, and persist it before refs change so a crash between
      // this step and recordMergedTip leaves the saved exemption with the pinned records.
      const pending = pendingFanOut.get(entry.workerName);
      const fenceChanged = applyWithdrawalFence(entry, tips.workerSha, published, ownerExempt, pending?.workerSha);
      if (fenceChanged) persistState();
      // The merge landed and a hook or reset undid it. Record the tip before the pending
      // state is retired so other workers carrying the same change stay withdrawn.
      record(ownerExempt ? entry.workerName : undefined);
      withdrawPublication(entry, tips.workerSha, published, ownerExempt);
      return 'worker-base-unknown';
    }
    record();
    clearTipOwner(tips.workerSha);
    const pending = pendingFanOut.get(entry.workerName);
    const retrying = tips === pending;
    if (!retrying) {
      setWorkerBase(entry, tips.workerSha);
      entry.lastCheckedLeaderSha = published;
      releaseCarriedCommits(entry);
    } else {
      // An older fan-out can fill a pre-publication base before confirmation.
      // Promote it to the confirmed tip, or to the part of it that a rewritten worker branch kept, if the base is older.
      let promotedBase: string | undefined;
      try {
        const liveWorkerSha = gitRevParseHead(config.repoRoot, entry.workerBranch);
        // The base covers only worker commits. Leader work the worker took over must not return with them after a reset.
        rememberLostParts(
          entry.workerName,
          sharedTips(tips.leaderSha, liveWorkerSha).filter(sha => !isAncestor(sha, tips.workerSha)),
          tips.leaderSha,
        );
        const retained = isAncestor(tips.workerSha, liveWorkerSha)
          ? tips.workerSha
          : retainedPublication(entry, tips, liveWorkerSha);
        // Without a base, commits this process first saw after a restart may have been published and removed before.
        const baseIsOlder = retained !== undefined && (entry.baseSha
          ? isAncestor(entry.baseSha, retained)
          : entry.lastObservedSha === tips.workerSha);
        if (baseIsOlder) promotedBase = retained;
      } catch {
        // Retiring the publication with the older base would let a later poll merge it again after a leader reset.
        // Only a base whose commit is gone cannot be read later either.
        if (!entry.baseSha || !isMissingObject(entry.baseSha)) return 'worker-base-unknown';
      }
      if (promotedBase) setWorkerBase(entry, promotedBase);
    }
    entry.consecutiveFailures = 0;
    entry.publicationBlocker = undefined;
    if (retrying && deadline === undefined) {
      const before = Object.keys(pending.receiverBases ?? {}).length;
      await fanOutRebase(entry.workerName, pending.receiverBases, cycle);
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
      setWorkerBase(entry, current.workerSha);
    } else if (!retrying) {
      await fanOutRebase(entry.workerName, undefined, cycle);
      if (!canProcess(entry)) return 'drain-timeout';
      const currentPending = pendingFanOut.get(entry.workerName);
      if (currentPending && Object.keys(currentPending.receiverBases ?? {}).length === 0) {
        pendingFanOut.delete(entry.workerName);
        persistState();
      }
    }
    return undefined;
  }

  // Workers whose refusal was already logged; the warning is printed once per worker, not per cycle.
  const refusedWorkers = new Set<string>();
  async function processWorker(
    entry: WorkerEntry,
    deadline?: number,
    cycle: LeaderFetchCycle = { leaderFetched: false },
  ): Promise<PendingReason | undefined> {
    // Each attempt holds its own lease, so a merge the drain timeout left running keeps the attributes until it ends.
    const lease = configureHarnessMergeAttributes(config.repoRoot);
    try {
      return await processWorkerLocked(entry, deadline, cycle);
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

  function failedConfigChanged(entry: WorkerEntry): boolean {
    if (entry.failedConfigKey === undefined) return false;
    try {
      return configKey(leaderConfigContext(config.repoRoot, leaderBranchName, mergerPath)) !== entry.failedConfigKey;
    } catch {
      return false; // Unreadable for now; the next poll looks again.
    }
  }

  async function processWorkerLocked(
    entry: WorkerEntry,
    deadline?: number,
    cycle: LeaderFetchCycle = { leaderFetched: false },
  ): Promise<PendingReason | undefined> {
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
            pending.checkoutRequired = false;
            persistState();
          }
          const result = await finishPublication(entry, pending, pending.candidate, undefined, cycle);
          if (workerSha === pending.workerSha || !canProcess(entry)) return result;
          // The confirmation could not be read. Newer work waits, so the next one still sees the published tip as the last observed.
          if (result === 'worker-base-unknown' && pendingFanOut.get(entry.workerName) === pending) return result;
          // A blocked receiver must not prevent publication of newer sender work.
          if (gitRevParseHead(config.repoRoot, entry.workerBranch) !== workerSha) return 'worker-base-unknown';
        }
        const tips = { workerSha, leaderSha: gitRevParseHead(config.repoRoot, leaderBranchName) };
        if (idle && !entry.noticeOwed && tips.leaderSha === entry.lastCheckedLeaderSha && !failedConfigChanged(entry)) return;
        entry.failedConfigKey = undefined;
        const rejectSignature = async (): Promise<PendingReason> => {
          // Keep the worker eligible for the next poll: trust material or policy may change.
          entry.consecutiveFailures += 1;
          const key = `${tips.leaderSha}:${tips.workerSha}`;
          if (entry.signatureBlockedKey !== key) {
            entry.signatureBlockedKey = key;
            await notifyMergeConflict(entry, ['(merge failed after clean check)'], 'unknown');
          }
          return draining && !tipsMatch(entry, tips) ? 'worker-base-unknown' : 'merge-conflict';
        };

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
        if (status === 'unreadable' && !draining) return 'worker-base-unknown';
        if (status === 'withdrawn') {
          entry.lastCheckedLeaderSha = tips.leaderSha;
          return 'worker-base-unknown';
        }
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
        const setupContext = leaderConfigContext(config.repoRoot, leaderBranchName, mergerPath);
        const setupConfig = readMergeConfig(setupContext, mergerPath, workerSha);
        const conversions = conversionArgs(mergerPath, setupConfig);
        const conversionsEnv = { ...process.env, ...conversions.env };
        const prepared = materializeTrackedAttributes(mergerPath, setupConfig, tips.leaderSha);
        let leaderWtBefore: string | undefined;
        try {
          leaderWtBefore = leaderWorktreePath(config.repoRoot, leaderBranchName);
        } catch {
          // A leader worktree that cannot take the update is reported when publication runs.
        }
        // Detach a legacy merger that still shares the leader branch. A detached one is reset, which runs no checkout hook that could edit
        // files before the merge. Work that cannot merge only refreshes the scratch index and files, without writing the shared leader ref.
        const detach = isDetachedHead(mergerPath) ? ['reset', '--hard'] : ['checkout', '--detach', '--force'];
        const refresh = status === 'eligible' ? detach : ['read-tree', '--reset', '-u'];
        withTrackedFilterPrograms(mergerPath, setupConfig, tips.leaderSha, prepared, () => {
          gitOutputWithEnv(mergerPath, conversionsEnv, ...conversions.args, ...refresh, '--no-recurse-submodules', tips.leaderSha);
        });

        // Checkout can run a hook that changes repository config.
        let configContext = leaderConfigContext(config.repoRoot, leaderBranchName, mergerPath);
        // Taken before the settings are used, so a change during the merge is noticed too.
        let usedConfigKey = configKey(configContext);
        let mergeConfig = readMergeConfig(configContext, mergerPath, workerSha);
        // Check the same commits even for unknown work, so drain can hand off actual conflicts.
        const conflicts = checkMergeConflicts(workerSha, tips.leaderSha, mergerPath, mergeConfig);
        if (conflicts.length > 0) {
          if (!tipsMatch(entry, tips)) return 'worker-base-unknown';
          if (status === 'eligible' && rebaseStateDir(wtPath)) return 'rebase-in-progress';
          const mergeBaseSha = gitOutput(config.repoRoot, 'merge-base', '--', tips.leaderSha, workerSha);
          entry.lastCheckedLeaderSha = tips.leaderSha;
          entry.failedConfigKey = usedConfigKey;
          const note = autoMergeCommandDirectoryHint(configContext, { conflict: true }, workerSha);
          await reportMergeConflict(entry, conflicts, mergeBaseSha || 'unknown', note);
          return draining && !tipsMatch(entry, tips) ? 'worker-base-unknown' : 'merge-conflict';
        }
        if (status === 'unknown' || status === 'unreadable') return 'worker-base-unknown';

        fetchLeaderOnce(mergerPath, cycle, true);
        if (rebaseStateDir(wtPath)) return 'rebase-in-progress';
        if (isHookPaused(wtPath) || !tipsMatch(entry, tips)) return 'worker-base-unknown';
        if (!canProcess(entry, deadline)) return 'drain-timeout';

        // The conflict preview and fetch can run hooks that change repository config.
        configContext = leaderConfigContext(config.repoRoot, leaderBranchName, mergerPath);
        usedConfigKey = configKey(configContext);
        mergeConfig = readMergeConfig(configContext, mergerPath, workerSha);
        // Checkout can run a hook. Check the worker phase again at the actual merge.
        // The merger is detached: the leader sha is the base. The merge commit reaches the leader below.
        const mergeOptions = leaderMergeOptions(
          configContext,
          gitConfigValue(configContext, `branch.${leaderBranchName}.mergeOptions`),
          effectiveGpgFormat(mergeConfig),
          mergerPath,
          workerSha,
        );
        const result = mergeWorkerBranch(entry.workerBranch, leaderBranchName, mergerPath, {
          ...tips,
          mergeOptions,
          mergeConfig,
          hookSource: leaderHookSource(config.repoRoot, leaderBranchName, mergerPath, tips.leaderSha),
          canMerge: () => !isHookPaused(wtPath) && !rebaseStateDir(wtPath)
            && !gitOutput(mergerPath, 'branch', '--show-current')
            && canProcess(entry, deadline),
        });
        if (!result) {
          if (!canProcess(entry, deadline)) return 'drain-timeout';
          return rebaseStateDir(wtPath) ? 'rebase-in-progress' : 'worker-base-unknown';
        }
        if (!result.success) {
          // A signature-verifying merge can fail here while trust material changes; keep it retryable.
          if (publicationSignatureRejected(config.repoRoot, leaderBranchName, mergerPath, tips.workerSha)) {
            return rejectSignature();
          }
          entry.lastCheckedLeaderSha = tips.leaderSha;
          entry.failedConfigKey = usedConfigKey;
          const files = result.conflicts.length ? result.conflicts : ['(merge failed after clean check)'];
          const note = autoMergeCommandDirectoryHint(configContext, { error: result.error, conflict: result.conflicts.length > 0 }, workerSha);
          await reportMergeConflict(entry, files, 'unknown', note);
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

        // Recorded before the leader can move. If the merge does not land, the commits stay out of the leader and do not count.
        const withdrawn = withdrawnCommitsMergedWithoutChange(workerSha, tips.leaderSha, candidate)
          .filter((sha) => !withdrawnCommits.has(sha));
        if (withdrawn.length > 0) {
          pinWithdrawnCommits(config.repoRoot, config.teamName, withdrawn);
          for (const sha of withdrawn) withdrawnCommits.add(sha);
        }
        // Make the record durable before the leader can move. If Git refuses it,
        // report a Git failure like any other and retry on the next poll.
        const pendingRecord = pinPendingMergedTip(config.repoRoot, config.teamName, workerSha, candidate, leaderBranchName);
        if (pendingRecord === 'failed') throw new Error('merged_tip_ref_failed');
        const dropPending = (): void => {
          if (pendingRecord !== 'settled') unpinMergedTip(config.repoRoot, config.teamName, workerSha);
        };

        // Candidate merge hooks can change repository config before post-merge runs.
        const publicationContext = leaderConfigContext(config.repoRoot, leaderBranchName, mergerPath);
        const hookConfig = readMergeConfig(publicationContext, mergerPath, tips.workerSha);
        const verifyBeforePublish = () => publicationSignatureRejected(
          config.repoRoot, leaderBranchName, mergerPath, tips.workerSha,
        );
        let landed: LeaderAdvance;
        try {
          landed = advanceLeader(
            config.repoRoot, leaderBranchName, tips.leaderSha, candidate, hookConfig, mergerPath, tips.workerSha,
            verifyBeforePublish, () => workerPublicationBlocker(entry, tips),
            {
              tip: workerSha,
              ref: mergedTipRef(config.repoRoot, config.teamName, workerSha),
              oldTarget: pendingRecord === 'settled' ? workerSha : candidate,
            },
          );
        } catch (err) {
          // Git can report a failure after the update landed. Drop the record only when the leader is known not to hold it.
          let mayHoldMerge = true;
          try {
            mayHoldMerge = isAncestor(candidate, gitRevParseHead(config.repoRoot, leaderBranchName));
          } catch {
            // Unreadable: a later start settles the record from Git's evidence.
          }
          if (!mayHoldMerge) dropPending();
          throw err;
        }
        if (landed.status === 'moved') {
          dropPending();
          await logEvent({ type: 'publication_blocked', worker: entry.workerName, reason: 'Leader or worker tip changed.' });
          return 'worker-base-unknown';
        }
        if (landed.status === 'rebase-in-progress') {
          dropPending();
          return 'rebase-in-progress';
        }
        if (landed.status === 'signature-rejected') {
          dropPending();
          return rejectSignature();
        }
        if (landed.status === 'blocked') {
          dropPending();
          const hint = autoMergeCommandDirectoryHint(publicationContext, { error: landed.detail }, tips.workerSha);
          return reportLeaderBlocked(
            entry, tips.leaderSha, workerSha,
            hint === undefined ? landed.detail : `${landed.detail}\n${hint}`,
            landed.worktreePath,
          );
        }
        entry.leaderBlockedKey = undefined;
        entry.signatureBlockedKey = undefined;
        entry.baseSha = undefined;
        rememberPendingFanOut(entry.workerName, tips, candidate, landed.checkoutRequired !== false);
        if (landed.rejectedHookTip) {
          const reason = `Post-merge hook produced ${landed.rejectedHookTip}, which does not retain leader ${tips.leaderSha} ` +
            `and worker ${tips.workerSha} history; published the plain merge ${candidate} instead.`;
          await logEvent({ type: 'hook_commit_rejected', worker: entry.workerName, reason });
          if (!canProcess(entry, deadline)) return 'drain-timeout';
          await appendToLeaderInbox(
            config.teamName,
            `## Auto-merge post-merge hook result was discarded\n\n${reason}`,
            config.cwd,
          ).catch(() => undefined);
          if (!canProcess(entry, deadline)) return 'drain-timeout';
        }

        // A post-merge hook can move the leader checkout before publication returns.
        let leaderWtAfterPublish: string | undefined;
        try {
          leaderWtAfterPublish = leaderWorktreePath(config.repoRoot, leaderBranchName);
        } catch (err) {
          return reportBlocked(entry, gitErrorText(err));
        }
        const checkedOut = leaderWtAfterPublish
          ? gitOutput(leaderWtAfterPublish, 'branch', '--show-current')
          : undefined;
        if ((leaderWtBefore && leaderWtAfterPublish !== leaderWtBefore)
          || (leaderWtAfterPublish !== undefined && checkedOut !== leaderBranchName)) {
          const where = leaderWtAfterPublish ?? leaderWtBefore ?? config.repoRoot;
          const branch = checkedOut ?? gitOutput(where, 'branch', '--show-current');
          const head = gitOutput(where, 'rev-parse', 'HEAD');
          return reportBlocked(entry, `Checkout changed during publication. Inspect ${branch || 'detached HEAD'} at ${head} ` +
            `and ${leaderBranchName} before continuing. The candidate was ${candidate}.`);
        }
        const publishedPending = pendingFanOut.get(entry.workerName);
        if (publishedPending?.checkoutRequired && leaderWtAfterPublish && checkedOut === leaderBranchName) {
          publishedPending.checkoutRequired = false;
          persistState();
        }
        return await finishPublication(entry, tips, candidate, deadline, cycle, {
          recordSettled: landed.recordSettled ?? false,
          recordExisted: pendingRecord === 'settled',
        });
      } catch (err) {
        entry.consecutiveFailures += 1;
        const message = err instanceof Error ? err.message : String(err);
        let hint: string | undefined;
        try {
          hint = autoMergeCommandDirectoryHint(
            leaderConfigContext(config.repoRoot, leaderBranchName, mergerPath),
            { error: message },
            workerSha,
          );
        } catch {
          // Keep reporting the original failure when checkout discovery is also unreadable.
        }
        await logEvent({
          type: 'merge_conflict',
          worker: entry.workerName,
          reason: `git_check_failed:${message}${hint === undefined ? '' : `\n${hint}`}`,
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
          setWorkerBase(entry, rebase.onto);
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
    if (!canProcess(entry, deadline)) return;
    await logEvent({ type: 'rebase_resolved', worker: entry.workerName });
  }

  async function runPollOnce(): Promise<void> {
    if (stopped || paused || polling || !ownsService()) return;
    polling = true;
    pollCycleCount += 1;
    const cycle: LeaderFetchCycle = { leaderFetched: false };
    try {
      for (const entry of workers.values()) {
        if (stopped || !ownsService()) break;
        // Cap per-worker exponential backoff so failures never starve a worker.
        const skipModulo = backoffTicks(entry.consecutiveFailures);
        if (pollTickCount % skipModulo === 0) await processWorker(entry, undefined, cycle);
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
      const knownBase = workerBaseShas.get(workerName);
      if (knownBase) entry.baseSha = knownBase;
      try {
        entry.lastObservedSha = gitRevParseHead(config.repoRoot, workerBranch);
        let pendingState = pendingPublicationStatus(entry);
        const deliveries = pendingState === 'none' || pendingState === 'confirmed' ? settleLostDeliveries(entry) : 'none';
        if (deliveries === 'unreadable') pendingState = 'unreadable';
        // Nothing merges while the publication is unreadable, and a withdrawal clears the base, so keep it for the retry.
        if (pendingState === 'unreadable') entry.baseSha ??= freshWorktreeBaseSha;
        const allowsSavedBase = pendingState === 'none' || pendingState === 'confirmed';
        const acceptedKnownBase = allowsSavedBase ? workerBaseShas.get(workerName) : undefined;
        let rememberedBase = acceptedKnownBase;
        if (acceptedKnownBase) {
          try {
            if (!isAncestor(acceptedKnownBase, entry.lastObservedSha)) {
              // The user reset the worker branch away from the remembered base.
              rememberedBase = undefined;
              workerBaseShas.delete(workerName);
              if (entry.baseSha === acceptedKnownBase) entry.baseSha = undefined;
            }
          } catch {
            // A failed Git read keeps the remembered base.
          }
        }
        const rebaseDir = rebaseStateDir(workerWorktreePath);
        if (rebaseDir) {
          // A rebase paused across the registration keeps its resolution and the commits after it. The base the worktree
          // started from is durable and is checked against both tips on every use, so it also survives an abort of this rebase.
          if (freshWorktreeBaseSha && allowsSavedBase && deliveries !== 'adopted') entry.baseSha = freshWorktreeBaseSha;
          adoptRebase(entry, rebaseDir);
        } else {
          let startupBase = allowsSavedBase ? freshWorktreeBaseSha : undefined;
          if (freshWorktreeBaseSha && rememberedBase) {
            try {
              // Prefer the remembered verified base when the startup metadata is older than it.
              if (isAncestor(freshWorktreeBaseSha, rememberedBase)) startupBase = undefined;
            } catch {
              // A failed comparison keeps the startup base, which workerStatus verifies anyway.
            }
          }
          const leaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
          const tips = { workerSha: entry.lastObservedSha, leaderSha };
          const status = workerStatus(entry, tips, startupBase);
          // Leave eligible or unreadable work for the first poll so transient Git failures are retried.
          if (status !== 'eligible' && status !== 'unreadable') entry.lastCheckedLeaderSha = leaderSha;
          // Registration passes its base only once, so the retry needs it. A withdrawn worker recovers from its own record.
          if (status === 'unreadable' && !withdrawnTips.has(workerName)) entry.baseSha ??= freshWorktreeBaseSha;
          // Keep the creation base for when a withdraw-before-restart is later restored to the leader.
          if (status === 'withdrawn' && freshWorktreeBaseSha) entry.baseSha = freshWorktreeBaseSha;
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
        // A live tip can be reconciled on a later poll or drain when Git is readable, which verifies this base first.
        // Until a poll checks it, the registration's notice to the leader stays owed.
        if (!withdrawnTips.has(workerName)) entry.baseSha ??= freshWorktreeBaseSha;
        entry.noticeOwed = true;
      }
      workers.set(workerName, entry);
      savedNotices.delete(workerName);
      persistState();
    },

    async unregisterWorker(workerName: string): Promise<void> {
      if (!ownsService()) return;
      // Receivers may already hold this publication, and nothing else records it. It blocks them only while the leader
      // lacks a part of it that they have, so it is remembered without asking Git, also for a reset that comes later.
      const pendingPublication = pendingFanOut.get(workerName);
      if (pendingPublication) {
        // Dropping the sender also drops the path that would record its landed tip in mergedTips and settle the
        // merged-tip ref. Record only a publication Git evidence shows reached the leader, before sender state goes.
        unsettledTips.set(pendingPublication.workerSha, pendingPublication.candidate);
        settleUnregisteredTips();
      }
      for (const receiverName of Object.keys(pendingPublication?.receiverBases ?? {})) {
        const { leaderSha, workerSha } = pendingPublication!;
        rememberLostParts(receiverName, [leaderSha, workerSha], leaderSha);
      }
      pendingFanOut.delete(workerName);
      for (const pending of pendingFanOut.values()) {
        if (pending.receiverBases) delete pending.receiverBases[workerName];
      }
      const hadBase = workerBaseShas.delete(workerName);
      const hadWithdrawn = withdrawnTips.delete(workerName);
      const hadLost = lostDeliveries.delete(workerName);
      const hadNotice = savedNotices.delete(workerName);
      if (workers.delete(workerName) || hadBase || hadWithdrawn || hadLost || hadNotice) persistState();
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
