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
import { existsSync, lstatSync, readFileSync, rmSync, statSync } from 'node:fs';
import { mkdir, appendFile } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

import { atomicWriteJson, ensureDirWithMode, validateResolvedPath } from './fs-utils.js';
import { safeRealpath } from '../lib/safe-realpath.js';
import { isRuntimeV2Enabled } from './runtime-flags.js';
import { sanitizeName } from './tmux-session.js';
import { teamOmcRoot } from './state-paths.js';
import { untrustedWorktreeGit, listTeamWorktrees, getWorktreePath, getBranchName, keptCommitRefs, listKeptCommits } from './git-worktree.js';
import { awkAssignment, awkProgramNames, sedScriptNames } from './inline-programs.js';
import { usesText } from './inline-code.js';
import { expandShellGlob } from './shell-glob.js';
import { checkMergeConflicts, isGitSpace, mergeWorkerBranch, validateBranchName, configureHarnessMergeAttributes, removeHarnessMergeAttributes } from './merge-coordinator.js';
import { asciiLowerCase, canonicalConfigKey, createPostMergeSuppressedHookDir, gitConfigParameterWord, mergeConfigArgs, postMergeHookConfigOverrides } from './merge-config.js';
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

interface PersistedState {
  lastShas: Record<string, string>;
  baseShas?: Record<string, string>;
  withdrawnShas?: { instanceId?: string; leaderBranch: string; workers: Record<string, WithdrawnRecord | string> };
  lostDeliveries?: { instanceId?: string; leaderBranch: string; workers: Record<string, LostDeliveries> };
  service?: { generation: number; attemptId: string; instanceId?: string };
  pendingFanOut?: { instanceId?: string; leaderBranch: string; workers: Record<string, PendingPublication> };
  /** Commits named above that no ref keeps, because Git refused it. Git may prune them while workers still hold parts. */
  unkeptShas?: string[];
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
  /** `${leaderSha}:${workerSha}` of the last publication signature refusal reported to the leader inbox. */
  signatureBlockedKey?: string;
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

/** True when the path exists in a checkout of `tree`, following the symlinks of that tree and not those on disk. */
function treeResolvesPath(cwd: string, tree: string | undefined, path: string | undefined): boolean {
  if (!tree || !path || path.includes('\n')) return false;
  try {
    const object = execFileSync('git', ['cat-file', '--batch-check', '--follow-symlinks'], {
      cwd,
      input: `${tree}:${path}\n`,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    return /^[0-9a-f]+ (?:blob|tree) \d+$/m.test(object);
  } catch {
    return false; // Git refuses a path that leaves the repository.
  }
}

/**
 * Where a checkout of `tree` finds the path: 'tree' for a versioned file or directory, or the absolute path that the
 * symlinks of the tree lead to in the leader's Git directory, among its untracked files or outside the checkout.
 * Undefined when the tree has neither the path nor a symlink on it.
 */
function treePathLocation(cwd: string, tree: string | undefined, path: string | undefined): string | undefined {
  if (!tree || !path) return undefined;
  if (treeResolvesPath(cwd, tree, path)) return 'tree';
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
      const target = gitOutput(cwd, 'cat-file', 'blob', `${tree}:${name}`);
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
  return treeResolvesPath(cwd, tree, name) ? 'tree' : join(safeRealpath(cwd), name);
}

/**
 * The hooks path when the merge decides whether it is versioned or where a symlink on it leads. Hooks run
 * after the merge updated the files, so the worker's version counts if the worker changed it, and the leader's otherwise.
 */
function mergedHooksPath(cwd: string, path: string, incomingTree: string | undefined): string | undefined {
  const unresolved = unresolvedCheckoutPath(cwd, path);
  const incoming = treePathLocation(cwd, incomingTree, unresolved);
  let base: string | undefined;
  if (incomingTree && unresolved) {
    try {
      base = gitOutput(cwd, 'merge-base', '--', 'HEAD', incomingTree);
    } catch {
      // Without a common commit, everything in the incoming tree is new.
    }
  }
  const changed = incoming !== treePathLocation(cwd, base, unresolved);
  if (changed && incoming === 'tree') return unresolved;
  const current = treePathLocation(cwd, 'HEAD', unresolved);
  // The worker deleted the path, so the merged checkout has no hooks there.
  if (changed && incoming === undefined && current !== undefined) return unresolved;
  const location = changed ? incoming : current;
  if (location === undefined || location === 'tree') return undefined;
  // One side can have the symlink and the other the versioned directory it leads to.
  const target = unresolvedCheckoutPath(cwd, location);
  return [incomingTree, 'HEAD'].some(tree => treeResolvesPath(cwd, tree, target)) ? target : location;
}

function treeTracksPath(cwd: string, tree: string | undefined, path: string): boolean {
  if (!tree) return false;
  if (treeResolvesPath(cwd, tree, unresolvedCheckoutPath(cwd, path))) return true;
  return cleanCheckoutPath(cwd, path).tracked.some(name => treeTracksName(cwd, tree, name));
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

const TEST_UNARY_FILE_OPERATOR = /^-[abcdefghkLNOprsSuwxG]$/;
const TEST_BINARY_FILE_OPERATORS = new Set(['-nt', '-ot', '-ef']);
const TEST_BINARY_OPERATORS = new Set([
  ...TEST_BINARY_FILE_OPERATORS, '=', '==', '!=', '=~', '<', '>', '-eq', '-ne', '-lt', '-le', '-gt', '-ge',
]);

/**
 * The positions of the arguments of `test` that it looks up as files. As in the
 * shell, the position decides what a word is: `-a` joins two expressions, tests
 * a file or is plain text. Up to four arguments have rules of their own.
 */
function testFileOperands(args: string[]): Set<number> {
  const files = new Set<number>();
  let at = 0;
  const readTerm = (): boolean => {
    while (args[at] === '!') at += 1;
    if (at >= args.length) return false;
    if (args[at] === '(') {
      at += 1;
      if (!readExpression() || args[at] !== ')') return false;
      at += 1;
    } else if (at + 2 < args.length && TEST_BINARY_OPERATORS.has(args[at + 1]!)) {
      if (TEST_BINARY_FILE_OPERATORS.has(args[at + 1]!)) files.add(at).add(at + 2);
      at += 3;
    } else if (at + 1 < args.length && /^-[A-Za-z]$/.test(args[at]!)) {
      if (TEST_UNARY_FILE_OPERATOR.test(args[at]!)) files.add(at + 1);
      at += 2;
    } else {
      at += 1;
    }
    return true;
  };
  const readExpression = (): boolean => {
    if (!readTerm()) return false;
    while (args[at] === '-a' || args[at] === '-o') {
      at += 1;
      if (!readTerm()) return false;
    }
    return true;
  };
  const readShort = (from: number, to: number): boolean => {
    const count = to - from;
    if (count < 2) return true;
    const operator = args[from + 1]!;
    if (count === 3 && (operator === '-a' || operator === '-o' || TEST_BINARY_OPERATORS.has(operator))) {
      if (TEST_BINARY_FILE_OPERATORS.has(operator)) files.add(from).add(from + 2);
      return true;
    }
    if (count > 4) return false;
    if (args[from] === '!') return readShort(from + 1, to);
    if (count > 2 && args[from] === '(' && args[to - 1] === ')') return readShort(from + 1, to - 1);
    if (count > 2) return false;
    if (TEST_UNARY_FILE_OPERATOR.test(args[from]!)) files.add(from + 1);
    return true;
  };
  if (readShort(0, args.length) || (readExpression() && at === args.length)) return files;
  // Not a valid expression as written, so any argument may be the file.
  const testsFile = args.some(word => TEST_UNARY_FILE_OPERATOR.test(word) || TEST_BINARY_FILE_OPERATORS.has(word));
  return new Set(testsFile ? args.keys() : []);
}

// Words that can stand before the program of a simple command.
const SHELL_PREFIX_WORDS = new Set([
  '!', '{', 'if', 'then', 'elif', 'else', 'while', 'until', 'do',
]);
/** Commands that run the command after them, with their options that take no argument and those that take the next word. */
const COMMAND_RUNNERS: Record<string, { flags: RegExp; withArgument?: string }> = {
  command: { flags: /^(?:-p|--)$/ },
  builtin: { flags: /^--$/ },
  exec: { flags: /^(?:-[cl]+|--)$/, withArgument: '-a' },
  env: { flags: /^(?:-|-i|--|--ignore-environment|-u.+|--unset=.*)$/, withArgument: '-u' },
};
/** Commands that use their operands only as text. */
const TEXT_COMMANDS = new Set(['printf', 'echo', 'expr', 'basename', 'dirname', ':', 'true', 'false']);
/**
 * What the value of an option is. An 'expression' or an 'expressionFile' replaces the expression operand. The value of
 * an 'optional' one is never the next word. An 'assignment' sets a variable of the expression, as operands can do then.
 */
type ExpressionOption = 'expression' | 'expressionFile' | 'file' | 'text' | 'optional' | 'assignment';
interface ExpressionCommand {
  short: Record<string, ExpressionOption>;
  long: Record<string, ExpressionOption>;
  /** The files and commands that the expression itself names, if it is a program. */
  expressionNames?: (expression: string, passesOn: boolean) => string[];
}
const GREP_COMMAND: ExpressionCommand = {
  short: { e: 'expression', f: 'expressionFile', A: 'text', B: 'text', C: 'text', m: 'text', D: 'text', d: 'text' },
  long: {
    regexp: 'expression', file: 'expressionFile', 'exclude-from': 'file', 'after-context': 'text', 'before-context': 'text',
    context: 'optional', 'max-count': 'text', 'binary-files': 'text', devices: 'text', directories: 'text', label: 'text',
    include: 'text', exclude: 'text', 'exclude-dir': 'text', color: 'optional', colour: 'optional',
  },
};
const AWK_COMMAND: ExpressionCommand = {
  short: { e: 'expression', f: 'expressionFile', E: 'expressionFile', v: 'assignment', i: 'file', F: 'text' },
  long: { source: 'expression', file: 'expressionFile', exec: 'expressionFile', assign: 'assignment', include: 'file', 'field-separator': 'text' },
  expressionNames: awkProgramNames,
};
/** Commands whose first operand is a pattern or a script, unless an option gives it. The other operands are files. */
const EXPRESSION_COMMANDS: Record<string, ExpressionCommand> = {
  grep: GREP_COMMAND,
  egrep: GREP_COMMAND,
  fgrep: GREP_COMMAND,
  sed: {
    short: { e: 'expression', f: 'expressionFile', l: 'optional', i: 'optional', I: 'optional' },
    long: { expression: 'expression', file: 'expressionFile', 'line-length': 'text', 'in-place': 'optional' },
    expressionNames: sedScriptNames,
  },
  awk: AWK_COMMAND,
  gawk: AWK_COMMAND,
  mawk: AWK_COMMAND,
};

/** Programs that take code as an argument, and the options in front of it. */
const INTERPRETER = /^(?:python|perl|ruby|node|bun|php|lua)[\d.]*$/;
const INLINE_CODE_OPTION = /^(?:-[A-Za-z]*[ceEpr]|--(?:eval|print))$/;

/**
 * The arguments of an EXPRESSION_COMMANDS program that may name files, and its expression, with the variables that the
 * arguments set. An unknown option may carry a file too.
 */
function expressionFileOperands({ short, long }: ExpressionCommand, args: string[]): { files: string[]; expression: string } {
  const files: string[] = [];
  const expressions: string[] = [];
  let operands: string[] = [];
  let assignments: string[] = [];
  let hasExpression = false;
  let hasExpressionFile = false;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === '--') {
      operands.push(...args.slice(at + 1));
      break;
    }
    if (!/^-[\s\S]/.test(arg)) {
      operands.push(arg);
      continue;
    }
    let option: ExpressionOption | undefined;
    let value: string | undefined;
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      const name = arg.slice(2, equals < 0 ? undefined : equals);
      if (equals >= 0) value = arg.slice(equals + 1);
      // A long option can be shortened.
      const known = Object.hasOwn(long, name) ? name : Object.keys(long).find(key => key.startsWith(name));
      option = known !== undefined ? long[known] : value !== undefined ? 'file' : undefined;
    } else {
      for (let end = 1; end < arg.length && option === undefined; end += 1) {
        const letter = arg[end]!;
        if (Object.hasOwn(short, letter)) {
          option = short[letter];
          value = arg.slice(end + 1) || undefined;
        } else if (!/[A-Za-z0-9]/.test(letter)) {
          option = 'file';
          value = arg.slice(end);
        }
      }
    }
    if (option === undefined || option === 'optional') continue;
    if (value === undefined) {
      at += 1;
      value = args[at];
    }
    if (option === 'expression' || option === 'expressionFile') hasExpression = true;
    if (option === 'expressionFile' || option === 'file') hasExpressionFile = true;
    if (option === 'assignment' && value !== undefined) assignments.push(value);
    if (option === 'expression' && value !== undefined) expressions.push(value);
    if ((option === 'file' || option === 'expressionFile') && value !== undefined) files.push(value);
  }
  if (!hasExpression) expressions.push(...operands.splice(0, 1));
  if (Object.values(short).includes('assignment')) {
    assignments = [...assignments, ...operands.filter(operand => SHELL_ASSIGNMENT.test(operand))];
    operands = operands.filter(operand => !SHELL_ASSIGNMENT.test(operand));
    // A variable can hold the name of a file that the program reads. Code from a file is not read here, so it may do that.
    if (hasExpressionFile) files.push(...assignments);
    else expressions.unshift(...assignments.map(awkAssignment));
  }
  return { files: [...files, ...operands], expression: expressions.join('\n') };
}
/** Only system directories: a program of the same name elsewhere may open its operands. */
const SYSTEM_BIN_PREFIX = /^\/(?:usr\/(?:local\/)?)?bin\/(?=[^/]+$)/;
const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

type LeaderPathKind = 'tree-path' | 'leader-path' | 'hooks-path' | 'program-path' | 'signing-key' | 'filter-command' | 'merge-driver' | 'default-key-command';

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
  if (/^filter\..+\.(?:clean|smudge|process)$/.test(key)) return 'filter-command';
  if (/^merge\..+\.driver$/.test(key)) return 'merge-driver';
  return undefined;
}

function hasPathSeparator(value: string): boolean {
  return value.includes('/') || (sep === '\\' && value.includes('\\'));
}

/** The word has no quotes any more, so shell syntax in it is part of a file name or a pattern for file names. */
function isLeaderCommandPath(value: string): boolean {
  return isLeaderDirectoryPath(value)
    || (value.length > 0
      && !isAbsolute(value)
      && !value.startsWith('-')
      && !value.startsWith('~'));
}

/** The file names an operand may carry inside one word: `--file=x`, `if=x`, `-fx`, `-nfx` and `-vname=x`. */
function attachedOperands(word: string): string[] {
  const named = /^(?:--|-[A-Za-z])?[A-Za-z_][\w-]*=([\s\S]+)$/.exec(word);
  const operands = named ? [named[1]!] : [];
  // Where the letters of short options end depends on the program, so each end is tried. A name without a separator or
  // a dot is taken as more letters.
  for (let end = 2; /^-[A-Za-z0-9]+$/.test(word.slice(0, end)) && end < word.length; end += 1) {
    const operand = word.slice(end);
    if (hasPathSeparator(operand) || operand.includes('.')) operands.push(operand);
  }
  return operands;
}

function shellQuotePath(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** The command substitution (`$(...)` or backquotes) that starts at `index`, and the index of its last character. */
function substitutionAt(command: string, index: number): { body: string; end: number } | undefined {
  if (command[index] === '`') {
    let body = '';
    for (let at = index + 1; at < command.length; at += 1) {
      if (command[at] === '`') return { body, end: at };
      if (command[at] === '\\' && at + 1 < command.length) {
        at += 1;
        if (!'`\\$'.includes(command[at]!)) body += '\\';
      }
      body += command[at]!;
    }
    return undefined;
  }
  if (!command.startsWith('$(', index)) return undefined;
  let depth = 1;
  let doubleQuoted = false;
  for (let at = index + 2; at < command.length; at += 1) {
    const char = command[at]!;
    if (char === '\\') {
      at += 1;
    } else if (char === '`' || command.startsWith('$(', at)) {
      const nested = substitutionAt(command, at);
      if (!nested) return undefined;
      at = nested.end;
    } else if (char === '"') {
      doubleQuoted = !doubleQuoted;
    } else if (doubleQuoted) {
      continue;
    } else if (char === "'") {
      at = command.indexOf("'", at + 1);
      if (at < 0) return undefined;
    } else if (char === '#' && /[\s;|&(]/.test(command[at - 1]!)) {
      at = command.indexOf('\n', at);
      if (at < 0) return undefined;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) return { body: command.slice(index + 2, at), end: at };
    }
  }
  return undefined;
}

type HereDocument = { body: string; quoted: boolean };
/** Stands for a here-document in the text of splitShellText(). A Git config value cannot contain it. */
const HERE_DOCUMENT_MARK = '\0';

/**
 * The command without its line continuations and comments (an unquoted `#` at the start of a word, up to the end of the
 * line), and its here-documents, each replaced by a mark. A here-document without its end line is left in the command.
 */
function splitShellText(command: string, readDocuments = true): { command: string; documents: HereDocument[] } {
  const documents: HereDocument[] = [];
  let pending: Array<{ delimiter: string; quoted: boolean; stripTabs: boolean }> = [];
  let text = '';
  let quote = '';
  let inWord = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (char === '\\' && quote !== "'") {
      const escaped = command.slice(index, index + 2);
      index += 1;
      // The shell drops a backslash before a newline, also inside a word.
      if (escaped === '\\\n') continue;
      text += escaped;
      inWord = true;
      continue;
    }
    // A command substitution has its own quotes, comments and here-documents.
    const substitution = quote === "'" ? undefined : substitutionAt(command, index);
    if (substitution) {
      text += command.slice(index, substitution.end + 1);
      index = substitution.end;
      inWord = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (char === '#' && !inWord) {
      const end = command.indexOf('\n', index);
      if (end < 0) break;
      index = end - 1;
      continue;
    } else if (command.startsWith('<<<', index)) {
      text += '<<<';
      index += 2;
      inWord = false;
      continue;
    } else if (readDocuments && command.startsWith('<<', index)) {
      const stripTabs = command[index + 2] === '-';
      let at = index + (stripTabs ? 3 : 2);
      while (command[at] === ' ' || command[at] === '\t' || command.startsWith('\\\n', at)) at += command[at] === '\\' ? 2 : 1;
      let delimiter = '';
      let delimiterQuote = '';
      let quoted = false;
      for (; at < command.length; at += 1) {
        const next = command[at]!;
        if (delimiterQuote) {
          if (next === delimiterQuote) delimiterQuote = '';
          else delimiter += next;
        } else if (next === "'" || next === '"') {
          delimiterQuote = next;
          quoted = true;
        } else if (next === '\\' && at + 1 < command.length) {
          at += 1;
          if (command[at] === '\n') continue;
          delimiter += command[at]!;
          quoted = true;
        } else if (isGitSpace(next) || ';|&<>()'.includes(next)) {
          break;
        } else {
          delimiter += next;
        }
      }
      if (!delimiter && !quoted) return splitShellText(command, false);
      pending.push({ delimiter, quoted, stripTabs });
      text += HERE_DOCUMENT_MARK;
      index = at - 1;
      inWord = false;
      continue;
    } else if (char === '\n' && pending.length > 0) {
      let at = index + 1;
      for (const { delimiter, quoted, stripTabs } of pending) {
        let body = '';
        for (;;) {
          if (at >= command.length) return splitShellText(command, false);
          const newline = command.indexOf('\n', at);
          const end = newline < 0 ? command.length : newline;
          const line = stripTabs ? command.slice(at, end).replace(/^\t+/, '') : command.slice(at, end);
          at = end + 1;
          if (line === delimiter) break;
          body += `${line}\n`;
        }
        documents.push({ body, quoted });
      }
      pending = [];
      text += '\n';
      index = at - 1;
      inWord = false;
      continue;
    } else {
      inWord = !isGitSpace(char) && !';|&<>()'.includes(char);
    }
    text += char;
  }
  return pending.length > 0 ? splitShellText(command, false) : { command: text, documents };
}

const DIRECTORY_COMMAND = '\\s*(?:pwd(?:\\s+-[LP])?|git\\s+rev-parse\\s+--(?:show-toplevel|(?:absolute-)?git-dir|git-common-dir))\\s*';
/** `$NAME`, `$1`, `${NAME}`, `${1}`, or a command substitution that prints the checkout or its Git directory. */
const SHELL_VARIABLE = `[A-Za-z_][A-Za-z0-9_]*|[0-9]`;
const SHELL_BRACED_VARIABLE = `[A-Za-z_][A-Za-z0-9_]*|[0-9]+`;
const SHELL_EXPANSION = `\\$(?:(${SHELL_VARIABLE})|\\{(${SHELL_BRACED_VARIABLE})\\}|\\((${DIRECTORY_COMMAND})\\))|\`(${DIRECTORY_COMMAND})\``;

/**
 * Stands for the checkout root in a path that came from the shell working directory (`$PWD`, `pwd`, `git rev-parse`).
 * No real path starts here, so the value stays distinct from a literal absolute path through assignments, exports,
 * arguments and later `cd`. It is decoded before any file lookup or Git call.
 */
const LEADER_DIRECTORY_MARKER = 'omc_leader_directory_root';
const LEADER_DIRECTORY_ROOT = `/__${LEADER_DIRECTORY_MARKER}__`;
/** Stands for a `for` loop word whose value is unknown, so a path built from it is an unresolved dependency. */
const UNRESOLVED_LOOP_WORD = '<omc:unresolved-loop-word>';

function containsLeaderDirectoryMarker(value: string): boolean {
  return value.includes(LEADER_DIRECTORY_MARKER);
}

function containsUnresolvedLoopWord(value: string): boolean {
  return value.includes(UNRESOLVED_LOOP_WORD);
}

function isLeaderDirectoryPath(value: string): boolean {
  return value === LEADER_DIRECTORY_ROOT || value.startsWith(`${LEADER_DIRECTORY_ROOT}/`);
}

function leaderDirectoryPath(value: string): string {
  return value === LEADER_DIRECTORY_ROOT ? '.' : value.slice(LEADER_DIRECTORY_ROOT.length + 1);
}

function leaderDirectoryValue(path: string): string {
  const suffix = path === '.' || path === '' ? '' : path.replace(/^\.\/+/, '');
  return suffix ? `${LEADER_DIRECTORY_ROOT}/${suffix}` : LEADER_DIRECTORY_ROOT;
}

/** The shell-visible value of a working directory: a marker for a cwd-derived directory, a literal path for a fixed one. */
function directoryValue(directory: string): string {
  return isAbsolute(directory) ? directory : leaderDirectoryValue(directory);
}

/** Removes `.` and folds `..` before any symlink is resolved, as `cd -L` does. */
function logicalPathText(path: string): string {
  const absolute = isAbsolute(path);
  const root = absolute ? parse(path).root : '';
  const parts: string[] = [];
  for (const part of path.slice(root.length).split(process.platform === 'win32' ? /[\\/]+/ : /\/+/)) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts.at(-1) !== '..') parts.pop();
      else if (!absolute) parts.push('..');
    } else {
      parts.push(part);
    }
  }
  const joined = parts.join('/');
  return absolute ? `${root}${joined}` : joined || '.';
}

/** The working directory relative to the checkout root, with symlinks followed before `..`. */
function shellRelativePath(cwd: string, path: string): string {
  const absolute = cleanCheckoutPath(cwd, path).absolute;
  return relative(resolve(cwd), absolute).split(sep).join('/') || '.';
}

/** The physical directory of a path, with every symlink resolved, relative to the checkout root. */
function physicalCheckoutPath(cwd: string, path: string): string {
  const absolute = safeRealpath(cleanCheckoutPath(cwd, path).absolute);
  const relativePath = relative(safeRealpath(cwd), absolute).split(sep).join('/');
  return relativePath || '.';
}

/** A path name relative to the shell working directory as a path relative to the checkout root. */
function shellPathName(cwd: string, directory: string, name: string): string | undefined {
  const path = isAbsolute(name) ? shellRelativePath(cwd, name)
    : directory === '.' ? name
      : shellRelativePath(cwd, `${directory}/${name}`);
  return isAbsolute(path) ? undefined : path;
}

/** A file name pattern from the shell working directory, relative to the checkout root. */
function shellPattern(directory: string, pattern: string): string {
  if (directory === '.' || pattern.startsWith('/')) return pattern;
  const parts: string[] = [];
  for (const part of `${directory}/${pattern}`.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length > 0 && parts.at(-1) !== '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/') || '.';
}

/** Whether a path name in text from the shell working directory names a file in the leader checkout only. */
function leaderPathNameMention(cwd: string, name: string, directory: string | undefined, incomingTree?: string): boolean {
  if (!isLeaderCommandPath(name)) return false;
  if (isLeaderDirectoryPath(name)) {
    const path = leaderDirectoryPath(name);
    return !containsLeaderDirectoryMarker(path)
      && absoluteLeaderTreePath(cwd, path, incomingTree) !== undefined;
  }
  if (containsLeaderDirectoryMarker(name) || isAbsolute(name)) return false;
  if (directory === undefined) return hasPathSeparator(name);
  if (isAbsolute(directory)) return false;
  if (containsUnresolvedLoopWord(name)) return hasPathSeparator(name);
  const path = shellPathName(cwd, directory, name);
  if (path === undefined) return false;
  return (hasPathSeparator(name) || existsSync(join(cwd, path)))
    && absoluteLeaderTreePath(cwd, path, incomingTree) !== undefined;
}

/** The value of a SHELL_EXPANSION match in a shell in `directory`; undefined when unknown. */
function shellExpansionValue(
  cwd: string,
  match: RegExpExecArray,
  variables: Map<string, string>,
  directory: string | undefined = '.',
): string | undefined {
  const name = match[1] ?? match[2];
  if (name !== undefined) return variables.get(name);
  return shellDirectoryCommandValue(cwd, match[3] ?? match[4] ?? '', directory);
}

/** What a directory command substitution prints, as a value anchored to where it came from so that a later cd cannot change it. */
function shellDirectoryCommandValue(cwd: string, command: string, directory: string | undefined): string | undefined {
  if (directory === undefined) return undefined;
  const gitDirectory = /--(?:absolute-git-dir|git-dir|git-common-dir)/.exec(command);
  if (gitDirectory) {
    try {
      const path = safeRealpath(resolve(cwd, gitOutput(cwd, 'rev-parse', gitDirectory[0])));
      const relativePath = relative(safeRealpath(cwd), path).split(sep).join('/') || '.';
      return isAbsolute(relativePath) ? relativePath : leaderDirectoryValue(relativePath);
    } catch {
      return undefined;
    }
  }
  if (/--show-toplevel/.test(command)) return leaderDirectoryValue('.');
  if (/^\s*pwd\s+-P(?:\s|$)/.test(command)) {
    if (isAbsolute(directory)) return safeRealpath(directory);
    const physical = physicalCheckoutPath(cwd, directory);
    return isAbsolute(physical) ? physical : leaderDirectoryValue(physical);
  }
  return isAbsolute(directory) ? directory : leaderDirectoryValue(directory);
}

/** The index of the `}` that ends the parameter expansion whose `${` is at `index`. */
function parameterEnd(text: string, index: number, doubleQuoted: boolean): number | undefined {
  let innerQuoted = false;
  for (let at = index + 2; at < text.length; at += 1) {
    const char = text[at]!;
    let end: number | undefined = at;
    if (char === '\\') end = at + 1;
    else if (text.startsWith('${', at)) end = parameterEnd(text, at, doubleQuoted || innerQuoted);
    else if (char === '`' || text.startsWith('$(', at)) end = substitutionAt(text, at)?.end;
    else if (char === '"') innerQuoted = !innerQuoted;
    else if (char === "'" && !doubleQuoted && !innerQuoted) end = text.indexOf("'", at + 1);
    else if (char === '}' && !innerQuoted) return at;
    if (end === undefined || end < at) return undefined;
    at = end;
  }
  return undefined;
}

/**
 * The text with the `${NAME:-word}` at `index` (also `-`, `=`, `+` and `?`, with or without the colon) replaced by what
 * the shell uses: the word, or the plain `${NAME}`. Undefined when there is no such expansion. `context` tells how the
 * shell reads the word: inside double quotes, as part of an assignment (not split), or as plain words.
 */
function resolveDefaultValue(
  cwd: string,
  text: string,
  index: number,
  variables: Map<string, string>,
  context: 'quoted' | 'assignment' | 'words',
  directory: string | undefined = '.',
): string | undefined {
  const start = /^\$\{([A-Za-z_][A-Za-z0-9_]*|[0-9]+)(:?)([-=+?])/.exec(text.slice(index));
  const end = start ? parameterEnd(text, index, context === 'quoted') : undefined;
  if (!start || end === undefined) return undefined;
  const [opening, name, colon, operator] = start;
  const word = text.slice(index + opening.length, end);
  const value = variables.get(name!);
  const isSet = value !== undefined && !(colon && value === '');
  let used = `\${${name}}`;
  if (operator === '+' ? isSet : !isSet && operator !== '?') {
    // Quotes inside a quoted expansion do not end the outer ones. Elsewhere, operators in the word are plain text.
    used = word.replace(/\\[\s\S]|\$\([^)]*\)|`[^`]*`|'[^']*'|"[^"]*"|[\s;|&<>()]/g, (part) => {
      if (context === 'quoted') return part.startsWith('"') ? part.slice(1, -1) : part;
      return /^[;|&<>()]$/.test(part) || (context === 'assignment' && /^\s$/.test(part)) ? `\\${part}` : part;
    });
  } else if (operator === '+') {
    used = '';
  }
  if (operator === '=' && !isSet) {
    const assigned = resolveDefaultValues(cwd, word, variables, directory)
      .replace(new RegExp(SHELL_EXPANSION, 'g'), (match, plain?: string, braced?: string, command?: string, quoted?: string) => (
        variables.get(plain ?? braced ?? '')
          ?? (command !== undefined || quoted !== undefined ? shellDirectoryCommandValue(cwd, command ?? quoted ?? '', directory) : match) ?? match
      ))
      .replace(/\\([\s\S])|["']/g, '$1');
    variables.set(name!, assigned);
  }
  return text.slice(0, index) + used + text.slice(end + 1);
}

/** The text of a here-document or an assigned value with every default value resolved. */
function resolveDefaultValues(
  cwd: string,
  text: string,
  variables: Map<string, string>,
  directory: string | undefined = '.',
): string {
  let resolved = text;
  for (let index = 0; index < resolved.length; index += 1) {
    if (resolved[index] === '\\') {
      index += 1;
      continue;
    }
    const next = resolveDefaultValue(cwd, resolved, index, variables, 'quoted', directory);
    if (next === undefined) continue;
    resolved = next;
    index -= 1;
  }
  return resolved;
}

/** One command of a pipeline, or a group of commands. `outer` is the command that the group around it forms. */
interface ShellSegment {
  passesOn: boolean;
  outer?: ShellSegment;
}

/**
 * What an operator or group does to variables: `open` and `close` a group, `define` a function, `leave` a subshell, `pipe`
 * the command before it, put it into the `background`, or `end` it, also with `and` or `or` before the next one. A `branch`
 * or the `default` one starts a part of a group that may not run, `next` ends it, and `else` starts the last one.
 */
type ShellScopeChange = 'open' | 'define' | 'close' | 'leave' | 'pipe' | 'background' | 'end' | 'and' | 'or'
  | 'branch' | 'default' | 'next' | 'else';

interface ShellFlow {
  passesOn: (index: number) => boolean;
  scopeChanges: Map<number, ShellScopeChange>;
  /** Whether the word that ends there is the subject or a pattern of `case`, which the shell only compares. */
  isCompared: (index: number) => boolean;
  /** The functions the command defines, at the index where the body starts. */
  functions: Map<number, { name: string; body: string; end: number }>;
}

/** The body of a function and the here-documents in it. */
interface ShellFunction {
  body: string;
  documents: HereDocument[];
}

/** The functions that a command can call, and how many command substitutions are around it. */
interface ShellFunctions {
  known: ReadonlyMap<string, ShellFunction>;
  depth: number;
}

/** Variables, function definitions and working directory at one point in the shell command. */
interface ShellState {
  variables: ReadonlyMap<string, string>;
  /** Sorted by name, so equal definitions compare and serialize the same way. */
  functions: ReadonlyArray<[string, ShellFunction]>;
  /** The working directory relative to the checkout root, undefined when unknown. */
  directory: string | undefined;
  /** The working directory before the last `cd`, for `cd -`. */
  previousDirectory: string | undefined;
}

/** A `for NAME in WORDS` command whose words are being read. */
interface ShellForHeader {
  name: string;
  words: string[];
  stage: 'name' | 'after-name' | 'words' | 'do';
  hasIn: boolean;
}

/** A loop whose body is being read, with the value its variable has afterwards. */
interface ShellForLoop {
  name: string;
  last: string | undefined;
}

/** Variables and functions when a group, its current list of commands and its current command started, and what decides if they run. */
interface ShellScope {
  entry: ShellState;
  listStart: ShellState;
  commandStart: ShellState;
  /** Whether a pipe leads into the current command. */
  piped: boolean;
  /** The `&&` or `||` before the current command, the result it depends on if known, and whether it is skipped for that. */
  operator?: 'and' | 'or';
  result?: 'ok' | 'failed';
  skipped: boolean;
  /** State when no branch runs, those after each finished branch, and whether one of the branches always runs. */
  base?: ShellState;
  outcomes: ShellState[];
  inBranch: boolean;
  complete: boolean;
  /** The loop variable this `done` closes. */
  forLoop?: ShellForLoop;
  /** A loop with no words, whose body never runs. */
  skipBody?: boolean;
}

/** How many combinations of branches that change variables are read in one command. */
const SHELL_BRANCH_LIMIT = 64;
/** How many function calls are read in one run of a command, and in how many substitutions inside each other. */
const SHELL_CALL_LIMIT = 64;
const SHELL_CALL_DEPTH = 8;

function sameVariables(first: ReadonlyMap<string, string>, second: ReadonlyMap<string, string>): boolean {
  return first.size === second.size && [...first].every(([name, value]) => second.get(name) === value);
}

function sameState(first: ShellState, second: ShellState): boolean {
  return first.directory === second.directory && first.previousDirectory === second.previousDirectory
    && sameVariables(first.variables, second.variables) && first.functions.length === second.functions.length
    && first.functions.every(([name, defined], index) => {
      const [otherName, other] = second.functions[index]!;
      return name === otherName && defined.body === other.body && defined.documents.length === other.documents.length
        && defined.documents.every((document, at) => {
          const otherDocument = other.documents[at]!;
          return document.body === otherDocument.body && document.quoted === otherDocument.quoted;
        });
    });
}

/** Special built-in commands: an assignment in front of them stays, and in front of any other command it does not. */
const SHELL_SPECIAL_BUILTINS = new Set([
  ':', '.', 'break', 'continue', 'eval', 'exec', 'exit', 'export', 'readonly', 'return', 'set', 'shift', 'times', 'trap', 'unset',
]);

/** Built-in commands whose arguments are assignments. */
const SHELL_ASSIGNING_BUILTINS = new Set(['export', 'readonly', 'declare', 'typeset', 'local']);

const SHELL_GROUP_ENDS: Record<string, string> = { '{': '}', if: 'fi', case: 'esac', for: 'done', while: 'done', until: 'done', select: 'done' };

/**
 * Tells for an index in the command whether text printed there may reach something that opens it: through a pipe after
 * that command or after a group around it, a process substitution or a file. Only operators the shell reads count, not
 * quoted ones, `||`, `>&2` or `> /dev/null`. Command substitutions are read on their own. When a function or `exec`
 * can connect commands in another way, or a quote or substitution does not end, one such operator counts for all.
 * `scopeChanges` holds the places where variables may return to earlier values.
 */
function shellFlow(command: string): ShellFlow {
  const scopeChanges = new Map<number, ShellScopeChange>();
  const segments: Array<{ end: number; segment: ShellSegment }> = [];
  const functions: ShellFlow['functions'] = new Map();
  const groups: Array<{ closer: string; outer: ShellSegment; defines?: { name: string; start: number } }> = [];
  let current: ShellSegment = { passesOn: false };
  let anyPassesOn = false;
  let separable = true;
  let commandPosition = true;
  const passOn = (): void => {
    current.passesOn = true;
    anyPassesOn = true;
  };
  const switchTo = (end: number, next: ShellSegment): void => {
    segments.push({ end, segment: current });
    current = next;
    commandPosition = true;
  };
  let functionName = '';
  const open = (end: number, closer: string, passesOn = false, functionStart?: number): void => {
    groups.push({ closer, outer: current, ...(functionStart === undefined ? {} : { defines: { name: functionName, start: functionStart } }) });
    if (passesOn) anyPassesOn = true;
    switchTo(end, { passesOn, outer: current });
  };
  let patternNext = false;
  let patternStart = 0;
  const comparedParts: Array<{ start: number; end: number }> = [];
  const endPattern = (end: number): void => {
    if (patternNext) comparedParts.push({ start: patternStart, end });
    patternNext = false;
  };
  let functionNext = false;
  const close = (end: number, closer: string): void => {
    // The `)` of a case pattern closes nothing.
    if (groups.at(-1)?.closer !== closer) {
      const matchesAll = /(?:^|[\s|(;])\*\s*$/.test(command.slice(0, end - 1));
      scopeChanges.set(end - closer.length, !patternNext ? 'end' : matchesAll ? 'default' : 'branch');
      endPattern(end - closer.length);
      switchTo(end, { passesOn: false, outer: current.outer });
      return;
    }
    scopeChanges.set(end - closer.length, closer === ')' ? 'leave' : 'close');
    const { outer, defines } = groups.pop()!;
    if (defines) functions.set(defines.start, { name: defines.name, body: command.slice(defines.start, end), end });
    switchTo(end, outer);
    commandPosition = false;
  };
  const token = /\\[\s\S]|'[^']*'|"|`|\$\(|\$\{|<<<|[<>]\(|>\s*\/dev\/null(?![^\s;|&<>()])|>&[0-9-]|<&|&?>[>|&]?|<>?|\|\||&&|\|&?|;;&?|[;&\n()]|[^\s\\'"`$<>|&;()]+|\S/g;
  let doubleQuoted = false;
  let afterConnector = false;
  for (let match = token.exec(command); match; match = token.exec(command)) {
    const text = match[0];
    const end = token.lastIndex;
    // A command may start on a line after the pipe, `&&` or `||`, and a function body after its name.
    const continuesList: boolean = afterConnector && text === '\n';
    afterConnector = continuesList || (!doubleQuoted && /^(?:\|&?|\|\||&&)$/.test(text));
    const definesFunction: boolean = functionNext;
    functionNext = definesFunction && text === '\n';
    if (text === '`' || text === '$(' || text === '${') {
      const last = text === '${' ? parameterEnd(command, match.index, doubleQuoted) : substitutionAt(command, match.index)?.end;
      if (last === undefined) {
        separable = false;
        anyPassesOn = true;
        break;
      }
      token.lastIndex = last + 1;
      commandPosition = false;
    } else if (text === '"') {
      doubleQuoted = !doubleQuoted;
      commandPosition = false;
    } else if (doubleQuoted) {
      // Only substitutions and escapes count inside double quotes, so go on after the first character of anything else.
      if (!text.startsWith('\\')) token.lastIndex = match.index + 1;
    } else if (text === '<(' || text === '>(') {
      if (text === '>(') passOn();
      scopeChanges.set(end - 1, 'open');
      open(end, ')', text === '<(');
    } else if (/^&?>/.test(text)) {
      if (!/^>(?:\s*\/dev\/null|&[0-9-])$/.test(text)) passOn();
    } else if (text === '|' || text === '|&') {
      passOn();
      scopeChanges.set(match.index, 'pipe');
      switchTo(end, { passesOn: false, outer: current.outer });
    } else if (text === '(') {
      const functionParentheses = /^\(\s*\)/.exec(command.slice(match.index));
      if (functionParentheses) {
        separable = false;
        functionNext = true;
        functionName = /[^\s;|&<>()]*(?=\s*$)/.exec(command.slice(0, match.index))![0];
        commandPosition = true;
        token.lastIndex = match.index + functionParentheses[0].length;
      } else if (!patternNext) {
        scopeChanges.set(match.index, 'open');
        open(end, ')', false, definesFunction ? match.index : undefined);
      }
    } else if (text === ')') {
      close(end, ')');
    } else if (/^(?:;;&?|;|&&?|\|\||\n)$/.test(text)) {
      if (text.startsWith(';;') && groups.at(-1)?.closer === 'esac') {
        scopeChanges.set(match.index, 'next');
        patternNext = true;
        patternStart = end;
      } else if (!continuesList) {
        scopeChanges.set(match.index, text === '&' ? 'background' : text === '&&' ? 'and' : text === '||' ? 'or' : 'end');
      }
      switchTo(end, { passesOn: false, outer: current.outer });
    } else if (commandPosition && !text.startsWith('<')) {
      if (text === 'exec' || text === 'function' || text === 'coproc') separable = false;
      if (Object.hasOwn(SHELL_GROUP_ENDS, text)) {
        scopeChanges.set(match.index, definesFunction ? 'define' : 'open');
        open(end, SHELL_GROUP_ENDS[text]!, false, definesFunction ? match.index : undefined);
        patternNext = text === 'case';
        patternStart = end;
        commandPosition = text === '{' || text === 'if' || text === 'while' || text === 'until';
      } else if (Object.values(SHELL_GROUP_ENDS).includes(text)) {
        endPattern(match.index);
        close(end, text);
      } else {
        const closer = groups.at(-1)?.closer;
        if ((text === 'then' && closer === 'fi') || (text === 'do' && closer === 'done')) scopeChanges.set(match.index, 'branch');
        else if (text === 'elif' && closer === 'fi') scopeChanges.set(match.index, 'next');
        else if (text === 'else' && closer === 'fi') scopeChanges.set(match.index, 'else');
        commandPosition = SHELL_PREFIX_WORDS.has(text) || SHELL_ASSIGNMENT.test(text);
      }
    }
  }
  if (doubleQuoted) separable = false;
  segments.push({ end: Infinity, segment: current });
  const passesOn = (index: number): boolean => {
    if (!separable) return anyPassesOn;
    for (let segment: ShellSegment | undefined = segments.find(({ end }) => end > index)!.segment; segment; segment = segment.outer) {
      if (segment.passesOn) return true;
    }
    return false;
  };
  const isCompared = (index: number): boolean => comparedParts.some(({ start, end }) => start < index && index <= end);
  return { passesOn, scopeChanges, isCompared, functions };
}

/**
 * Whether a shell command mentions a relative path that exists only in the
 * leader checkout. This is only a yes/no trigger: the command itself is never
 * rewritten. A path that only appears as an operand to a command that treats
 * its operands as strings is data, so it does not count: TEXT_COMMANDS, also
 * with the path of a system directory or after env, and the arguments of test/[
 * that it does not look up as files (testFileOperands). The pattern of grep and the script of sed or awk are no
 * files either (expressionFileOperands), but a script, like the code given to another interpreter, may name some.
 * A command whose output goes
 * into a pipe or a file may pass printed text on to something that opens it, so
 * there every path counts (shellFlow). The command string of `sh -c` and of `eval` and the
 * commands of a command substitution are read the same way. A here-document is a script for a shell, text for `cat` and
 * for commands that do not read it, and may name files for any other program.
 * `$PWD`, `$(pwd)`, the directories `git rev-parse` prints, environment
 * variables and variables the command itself assigns are expanded first, also with a default value (`${NAME:-word}`).
 * File name patterns outside quotes stand for the files in the leader checkout that they match.
 * An assignment in a subshell, a pipeline or the background, or in front of a command, does not reach later commands.
 * One in a branch, a loop, a function or after `&&` or `||` may not run, so the command is read again for each outcome.
 * The body of a function is read at each call, with the variables and arguments of that call.
 */
function commandMentionsLeaderPath(
  cwd: string,
  commandText: string,
  incomingTree?: string,
  outputIsShown = true,
  inherited: ReadonlyMap<string, string> = new Map([...Object.entries(process.env) as Array<[string, string]>, ['PWD', leaderDirectoryValue('.')]]),
  functions: ShellFunctions = { known: new Map(), depth: 0 },
  directory: string | undefined = '.',
): boolean {
  const choices: Array<{ taken: number; count: number }> = [];
  const seen = new Set<string>();
  const values = new Set<string>();
  for (let run = 0; run < SHELL_BRANCH_LIMIT; run += 1) {
    let next = 0;
    const search: ShellSearch = {
      values,
      stopped: false,
      exhausted: false,
      choose: (count, state) => {
        if (search.stopped) return 0;
        if (next === choices.length) {
          // An earlier run got here with the same variables and functions and has tried everything that can follow.
          const key = state();
          if (seen.has(key)) {
            search.stopped = true;
            return 0;
          }
          seen.add(key);
          choices.push({ taken: 0, count });
        }
        next += 1;
        return choices[next - 1]!.taken;
      },
    };
    if (shellRunMentionsLeaderPath(cwd, commandText, incomingTree, outputIsShown, inherited, functions, search, directory)) return true;
    if (search.exhausted) break;
    while (choices.length > 0 && choices.at(-1)!.taken + 1 === choices.at(-1)!.count) choices.pop();
    if (choices.length === 0) return false;
    choices.at(-1)!.taken += 1;
  }
  // Too many combinations or calls to read them all, so any value that a variable can have counts as if the command opened it.
  for (const [, value] of commandText.matchAll(/\$\{\w+:?[-=+]([^}]*)\}/g)) values.add(value!);
  return [...values].some(value => containsUnresolvedLoopWord(value) || leaderPathWords(cwd, value, incomingTree).length > 0);
}

/** The positions of the words of a text that name a path in the leader checkout only. */
function leaderPathWords(cwd: string, text: string, incomingTree?: string, directory: string | undefined = '.'): number[] {
  return [...text.matchAll(/[^\s'"`$(){};|&<>=,]+/g)].filter(([name]) => leaderPathNameMention(cwd, name, directory, incomingTree)).map(match => match.index);
}

/** The positions in inline interpreter code of paths in the leader checkout, with each quoted file name kept whole. */
function inlineCodePathWords(cwd: string, code: string, incomingTree?: string, directory: string | undefined = '.'): number[] {
  const positions = new Set(leaderPathWords(cwd, code, incomingTree, directory));
  const quoted = /'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`/g;
  for (const match of code.matchAll(quoted)) {
    const name = match[0].slice(1, -1);
    if (leaderPathNameMention(cwd, name, directory, incomingTree)) positions.add(match.index + 1);
  }
  return [...positions].sort((first, second) => first - second);
}

/** What the runs of commandMentionsLeaderPath share. */
interface ShellSearch {
  /** Picks one of several possible outcomes of a branch. `state` tells all that decides what the rest of the run finds. */
  choose: (count: number, state: () => string) => number;
  /** An earlier run has read the rest from here. */
  stopped: boolean;
  /** The run has more function calls than are read. */
  exhausted: boolean;
  /** Every value that a variable got. */
  values: Set<string>;
}

/** commandMentionsLeaderPath for one run of the command. */
function shellRunMentionsLeaderPath(
  cwd: string,
  commandText: string,
  incomingTree: string | undefined,
  outputIsShown: boolean,
  inherited: ReadonlyMap<string, string>,
  { known, depth }: ShellFunctions,
  search: ShellSearch,
  initialDirectory: string | undefined = '.',
): boolean {
  const variables = new Map(inherited);
  const functions = new Map(known);
  let directory: string | undefined = initialDirectory;
  let previousDirectory: string | undefined;
  const { command: splitCommand, documents } = splitShellText(commandText);
  let command = splitCommand;
  let nextDocument = 0;
  let commandDocuments: HereDocument[] = [];
  let word = '';
  // The word with a backslash before each quoted character, so that the others can form a file name pattern.
  let pattern = '';
  let started = false;
  const add = (text: string, quoted: boolean): void => {
    word += text;
    pattern += quoted ? text.replace(/[^\w/.]/gu, '\\$&') : text;
  };
  const trackedNames = new Set<string>();
  let quote = '';
  let program: string | undefined;
  let runner: string | undefined;
  let runnerArgumentNext = false;
  let mentionsPath = false;
  let testArguments: Array<{ word: string; leaderPath: boolean }> = [];
  let expressionArguments: string[] = [];
  let setPositional = false;
  let positionalArguments: string[] = [];
  let inputRedirection = false;
  let opensPath = false;
  let shellOptions = false;
  let shellCommandNext = false;
  let optionArgumentNext = false;
  let cdKind: 'operand' | 'previous' | 'unknown' = 'operand';
  let cdOperand: string | undefined;
  let cdSeen = false;
  let cdOptionsDone = false;
  let cdPhysical = false;
  let position = 0;
  let flow = shellFlow(command);
  if (functions.size > 0 || flow.functions.size > 0) {
    // A call in the last word is read like any other.
    command += '\n';
    flow = shellFlow(command);
  }
  let wordStart = 0;
  let calls = 0;
  const snapshot = (): ShellState => ({
    variables: new Map(variables),
    functions: [...functions].sort(([first], [second]) => (first < second ? -1 : 1)),
    directory,
    previousDirectory,
  });
  const restoreState = (saved: ShellState): void => {
    variables.clear();
    for (const [name, value] of saved.variables) variables.set(name, value);
    functions.clear();
    for (const [name, defined] of saved.functions) functions.set(name, defined);
    directory = saved.directory;
    previousDirectory = saved.previousDirectory;
  };
  const newScope = (): ShellScope => {
    const entry = snapshot();
    return { entry, listStart: entry, commandStart: entry, piped: false, skipped: false, outcomes: [], inBranch: false, complete: false };
  };
  const scopes: ShellScope[] = [newScope()];
  // Assignments in front of the current command: the values they replaced, and what the command gets in its environment.
  const replacedValues = new Map<string, string | undefined>();
  const commandEnvironment = new Map<string, string>();
  // Variables that `env -u`, `env -i` or `exec -c` keep from the current command.
  const removedFromEnvironment = new Set<string>();
  let unsetFunctions = false;
  let unsetVariables = false;
  let unsetOperandsSeen = false;
  let inlineCodeNext = false;
  let forHeader: ShellForHeader | undefined;
  let unresolvedWord = false;
  /** Picks an outcome for a scope that `scopes` may no longer hold. */
  const choose = (count: number, chosen: ShellScope): number => search.choose(count, () => {
    const changes = (values: ReadonlyMap<string, string>): unknown => [
      [...values].filter(([name, value]) => inherited.get(name) !== value).sort(([first], [second]) => (first < second ? -1 : 1)),
      [...inherited.keys()].filter(name => !values.has(name)),
    ];
    return JSON.stringify([position, command, count, snapshot(), ...scopes, chosen], (_key, value: unknown) => (
      value instanceof Map ? changes(value as Map<string, string>) : value
    ));
  });
  const finishCommand = (scope: ShellScope): void => {
    if (scope.piped || scope.skipped) restoreState(scope.commandStart);
    if (scope.skipped) return;
    scope.result = undefined;
    if (scope.operator && !sameState(snapshot(), scope.commandStart) && choose(2, scope) === 1) {
      // The command did not run, which tells the result of the one before it.
      restoreState(scope.commandStart);
      scope.result = scope.operator === 'and' ? 'failed' : 'ok';
    }
  };
  const startCommand = (scope: ShellScope, operator?: 'and' | 'or'): void => {
    scope.commandStart = snapshot();
    if (!operator) {
      scope.listStart = scope.commandStart;
      scope.result = undefined;
    }
    scope.operator = operator;
    scope.skipped = scope.skipBody === true
      || (operator === 'and' && scope.result === 'failed') || (operator === 'or' && scope.result === 'ok');
    scope.piped = false;
  };
  const finishBranches = (scope: ShellScope): void => {
    if (!scope.base) return;
    const outcomes = [...scope.outcomes, ...(scope.inBranch ? [snapshot()] : []), ...(scope.complete ? [] : [scope.base])];
    const different = outcomes.filter((outcome, index) => outcomes.findIndex(other => sameState(other, outcome)) === index);
    if (different.length > 0) restoreState(different[different.length > 1 ? choose(different.length, scope) : 0]!);
  };
  const changeScope = (change: ShellScopeChange | undefined): void => {
    if (!change) return;
    const scope = scopes.at(-1)!;
    if (change === 'open' || change === 'define') {
      const opened = newScope();
      if (change === 'define') Object.assign(opened, { base: opened.entry, inBranch: true });
      scopes.push(opened);
      return;
    }
    if (change === 'pipe') {
      restoreState(scope.commandStart);
      scope.piped = true;
      return;
    }
    if ((change === 'close' || change === 'leave') && scopes.length === 1) return;
    finishCommand(scope);
    if (change === 'close' || change === 'leave') {
      scopes.pop();
      if (change === 'leave') restoreState(scope.entry);
      else finishBranches(scope);
      if (change === 'close' && scope.forLoop) {
        const { name, last } = scope.forLoop;
        if (last === undefined) variables.delete(name);
        else variables.set(name, last);
      }
      return;
    }
    if (change === 'background') restoreState(scope.listStart);
    if (change === 'next' || change === 'else') {
      if (scope.inBranch) scope.outcomes.push(snapshot());
      if (scope.base) restoreState(scope.base);
      scope.inBranch = change === 'else';
    } else if (change === 'branch' || change === 'default') {
      scope.base = snapshot();
      scope.inBranch = true;
    }
    if (change === 'else' || change === 'default') scope.complete = true;
    startCommand(scope, change === 'and' || change === 'or' ? change : undefined);
  };
  const printedTextIsData = (): boolean => outputIsShown && !flow.passesOn(position);
  const isShellCommandText = (): boolean => {
    if (inputRedirection) return false;
    if (program === 'eval') return true;
    if (optionArgumentNext) {
      optionArgumentNext = false;
      return false;
    }
    if (shellOptions && /^[-+]/.test(word)) {
      if (/^-[A-Za-z]*c/.test(word)) shellCommandNext = true;
      optionArgumentNext = /^[-+][A-Za-z]*[oO]$/.test(word);
      return false;
    }
    const commandText = shellCommandNext;
    shellCommandNext = false;
    // The first other word after a shell is its command text or its script.
    shellOptions = !commandText && /^(?:.*[\\/])?(?:ba|da|z|k|a)?sh(?:\.exe)?$/i.test(word);
    return commandText;
  };
  const stringOnlyCommand = (): boolean => {
    if (program === undefined) return false;
    if (TEXT_COMMANDS.has(program)) return true;
    if (program !== 'test' && program !== '[') return false;
    const args = program === '[' && testArguments.at(-1)?.word === ']' ? testArguments.slice(0, -1) : testArguments;
    const files = testFileOperands(args.map(argument => argument.word));
    return !args.some((argument, position) => argument.leaderPath && files.has(position));
  };
  const rememberAssignment = (): void => {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=([\s\S]*)$/.exec(word);
    if (assignment) {
      const [, name, append, value] = assignment;
      variables.set(name!, append ? (variables.get(name!) ?? '') + value! : value!);
      search.values.add(variables.get(name!)!);
    }
  };
  /** The word is the program unless it is a shell keyword, an assignment, or belongs to a command that runs another. */
  const readProgram = (): void => {
    if (runnerArgumentNext) {
      runnerArgumentNext = false;
      if (runner === 'env') removedFromEnvironment.add(word);
      return;
    }
    if (SHELL_PREFIX_WORDS.has(word) || SHELL_ASSIGNMENT.test(word)) {
      const assigned = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(word)?.[1];
      if (assigned !== undefined && !replacedValues.has(assigned)) replacedValues.set(assigned, variables.get(assigned));
      if (assigned !== undefined) removedFromEnvironment.delete(assigned);
      rememberAssignment();
      return;
    }
    const options = runner === undefined ? undefined : COMMAND_RUNNERS[runner];
    if (options?.withArgument === word) {
      runnerArgumentNext = true;
      return;
    }
    if (options?.flags.test(word)) {
      const removed = runner === 'env' ? /^(?:-u|--unset=)([\s\S]+)$/.exec(word)?.[1] : undefined;
      if (removed !== undefined) removedFromEnvironment.add(removed);
      if (runner === 'env' ? /^(?:-|-i|--ignore-environment)$/.test(word) : runner === 'exec' && word.includes('c')) {
        // A shell sets PWD itself.
        for (const name of variables.keys()) if (name !== 'PWD') removedFromEnvironment.add(name);
      }
      return;
    }
    const name = word.replace(SYSTEM_BIN_PREFIX, '');
    if (Object.hasOwn(COMMAND_RUNNERS, name)) runner = name;
    else program = name;
    if (program === undefined || (runner === undefined && SHELL_SPECIAL_BUILTINS.has(program))) return;
    // The shell expands the arguments with the values from before these assignments.
    for (const [assigned, previous] of replacedValues) {
      commandEnvironment.set(assigned, variables.get(assigned)!);
      if (previous === undefined) variables.delete(assigned);
      else variables.set(assigned, previous);
    }
    replacedValues.clear();
  };
  const startedShellVariables = (): ReadonlyMap<string, string> => new Map(
    [...variables, ...commandEnvironment].filter(([name]) => !removedFromEnvironment.has(name)),
  );
  const namesLeaderPath = (name: string, isOperand = true): boolean => {
    if (!isLeaderCommandPath(name)) return false;
    if (isLeaderDirectoryPath(name)) {
      const path = leaderDirectoryPath(name);
      return !containsLeaderDirectoryMarker(path) && !trackedNames.has(path)
        && absoluteLeaderTreePath(cwd, path, incomingTree) !== undefined;
    }
    if (containsLeaderDirectoryMarker(name) || isAbsolute(name)) return false;
    if (directory === undefined) return hasPathSeparator(name) || isOperand;
    if (isAbsolute(directory)) return false;
    if (containsUnresolvedLoopWord(name)) return hasPathSeparator(name) || isOperand;
    const path = shellPathName(cwd, directory, name);
    if (path === undefined) return false;
    return !trackedNames.has(path)
      && (hasPathSeparator(name) || (isOperand && existsSync(join(cwd, path))))
      && absoluteLeaderTreePath(cwd, path, incomingTree) !== undefined;
  };
  /** The files that the shell puts in place of the word. None for a redirection, where `sh` takes the name as it is. */
  const matchedFiles = (): string[] => {
    if (inputRedirection || !/[*?[]/.test(pattern) || (program === undefined && SHELL_ASSIGNMENT.test(word))) return [];
    if (isLeaderDirectoryPath(pattern)) {
      const rootPattern = leaderDirectoryPath(pattern);
      if (containsLeaderDirectoryMarker(rootPattern)) return [];
      const files = expandShellGlob(cwd, rootPattern);
      if (files.length === 0) return files;
      try {
        for (const name of gitOutput(cwd, 'ls-files', '-z', '--', `:(glob)${rootPattern}`).split('\0')) {
          if (name && lstatSync(join(cwd, name)).isFile()) trackedNames.add(name);
        }
      } catch {
        // Each name is looked up on its own.
      }
      return files.map(name => leaderDirectoryValue(name));
    }
    if (containsLeaderDirectoryMarker(pattern) || directory === undefined) return [];
    if (isAbsolute(directory)) return expandShellGlob(directory, pattern);
    const base = directory === '.' ? cwd : resolve(cwd, directory);
    const files = expandShellGlob(base, pattern);
    if (files.length === 0) return files;
    try {
      // One call answers for most files what would otherwise take several calls for each.
      const rootPattern = shellPattern(directory, pattern);
      for (const name of gitOutput(cwd, 'ls-files', '-z', '--', `:(glob)${rootPattern}`).split('\0')) {
        if (name && lstatSync(join(cwd, name)).isFile()) trackedNames.add(name);
      }
    } catch {
      // Each name is looked up on its own.
    }
    return files;
  };
  /** The words after a function call, up to the next command separator. */
  const callArguments = (): string => {
    const first = command[position];
    if (first !== ' ' && first !== '\t') return '';
    let end = position;
    let callQuote = '';
    for (; end < command.length; end += 1) {
      const char = command[end]!;
      if (callQuote === "'") {
        if (char === "'") callQuote = '';
        continue;
      }
      if (char === '\\') {
        end += 1;
        continue;
      }
      if (callQuote === '"') {
        if (char === '"') callQuote = '';
        else if (char === '`' || (char === '$' && command[end + 1] === '(')) {
          const substitution = substitutionAt(command, end);
          if (substitution) end = substitution.end;
        }
        continue;
      }
      if (char === "'" || char === '"') {
        callQuote = char;
        continue;
      }
      if (char === '`' || (char === '$' && command[end + 1] === '(')) {
        const substitution = substitutionAt(command, end);
        if (substitution) {
          end = substitution.end;
          continue;
        }
      }
      if (isGitSpace(char) && char !== '\n' && char !== '\r') continue;
      if (';|&\n\r<>()'.includes(char)) break;
    }
    return command.slice(position, end);
  };
  /**
   * If the word calls a function, puts the body in front of the call and reads on from there. The body runs in the
   * calling shell, and the arguments still count as operands of an unknown program.
   */
  const readCall = (): boolean => {
    if (scopes.some(scope => scope.skipBody)) return false;
    if (!started || program !== undefined || runner !== undefined || inputRedirection || flow.isCompared(position)) return false;
    const called = functions.get(word);
    if (!called || /^\s*\(\s*\)/.test(command.slice(position))) return false;
    calls += 1;
    if (calls > SHELL_CALL_LIMIT) {
      search.exhausted = true;
      return false;
    }
    const argumentsText = callArguments();
    const previousPositional: string[] = [];
    for (let at = 1; variables.has(String(at)); at += 1) previousPositional.push(variables.get(String(at))!);
    const restorePositional = previousPositional.length > 0
      ? `set -- ${previousPositional.map(shellQuotePath).join(' ')}\n`
      : 'set --\n';
    // An assignment in front of the call holds for the body only.
    const restored = [...replacedValues].map(([name, value]) => (value === undefined ? `unset ${name}\n` : `${name}=${shellQuotePath(value)}\n`));
    replacedValues.clear();
    // The group is skipped as a whole after `&&` or `||`. After a `return` the rest of the body may not run either.
    const body = /\breturn\b/.test(called.body) ? `if :\nthen\n${called.body}\nfi` : called.body;
    command = `${command.slice(0, wordStart)}{\nset --${argumentsText}\n${body}\n}\n${restorePositional}${restored.join('')}called_function${command.slice(position)}`;
    documents.splice(nextDocument, 0, ...called.documents);
    flow = shellFlow(command);
    word = '';
    pattern = '';
    started = false;
    return true;
  };
  /** Applies the working directory change of the command that just ended. */
  const changeDirectory = (): void => {
    if (program === 'pushd' || program === 'popd') {
      const old = directory;
      directory = undefined;
      previousDirectory = old;
      if (old !== undefined) variables.set('OLDPWD', directoryValue(old));
      else variables.delete('OLDPWD');
      variables.delete('PWD');
      return;
    }
    if (program !== 'cd' || (runner !== undefined && !['command', 'builtin', 'exec'].includes(runner))) return;
    const remember = (next: string | undefined, old: string | undefined): void => {
      directory = next;
      previousDirectory = old;
      if (old !== undefined) {
        const previous = directoryValue(old);
        variables.set('OLDPWD', previous);
        search.values.add(previous);
      } else variables.delete('OLDPWD');
      if (next !== undefined) {
        const current = directoryValue(next);
        variables.set('PWD', current);
        search.values.add(current);
      } else variables.delete('PWD');
    };
    if (cdKind === 'previous') {
      if (previousDirectory === undefined) return;
      const next = cdPhysical && !isAbsolute(previousDirectory)
        ? physicalCheckoutPath(cwd, previousDirectory)
        : previousDirectory;
      remember(next, directory);
      return;
    }
    if (cdKind === 'unknown') {
      remember(undefined, directory);
      return;
    }
    const text = cdSeen ? cdOperand : variables.get('HOME');
    if (text === undefined || text === '' || text.includes('$') || text.includes('`')) {
      remember(undefined, directory);
      return;
    }
    if (containsLeaderDirectoryMarker(text) && !isLeaderDirectoryPath(text)) {
      remember(undefined, directory);
      return;
    }
    let path: string | undefined;
    if (isLeaderDirectoryPath(text)) {
      const marked = leaderDirectoryPath(text);
      if (containsLeaderDirectoryMarker(marked)) path = undefined;
      else path = cdPhysical ? physicalCheckoutPath(cwd, marked) : logicalPathText(marked);
    } else if (isAbsolute(text)) {
      path = cdPhysical ? safeRealpath(resolve(cwd, text)) : resolve(cwd, text);
    } else if (directory === undefined) {
      path = undefined;
    } else if (isAbsolute(directory)) {
      path = cdPhysical ? safeRealpath(resolve(directory, text)) : resolve(directory, text);
    } else {
      const combined = directory === '.' ? text : `${directory}/${text}`;
      path = cdPhysical ? physicalCheckoutPath(cwd, combined) : logicalPathText(combined);
    }
    if (path === undefined) {
      remember(undefined, directory);
      return;
    }
    let isDirectory = false;
    try {
      isDirectory = statSync(resolve(cwd, path)).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) return;
    remember(path, directory);
  };
  const positionalWordList = (): string[] => [...variables]
    .filter(([name]) => /^[1-9][0-9]*$/.test(name))
    .sort(([first], [second]) => Number(first) - Number(second))
    .map(([, value]) => value);
  const beginForBody = (name: string, entries: string[]): void => {
    const scope = scopes.at(-1);
    if (entries.length > 0) {
      let index = 0;
      if (entries.length > 1) {
        index = search.choose(entries.length, () => JSON.stringify(
          [position, command, 'for', name, entries, snapshot(), ...scopes],
          (_key, value: unknown) => (
            value instanceof Map ? [...value].sort(([first], [second]) => (first < second ? -1 : 1)) : value
          ),
        ));
      }
      const chosen = entries[index] ?? entries[0]!;
      variables.set(name, chosen);
      search.values.add(chosen);
      if (scope) scope.complete = true;
    } else {
      variables.delete(name);
      if (scope) {
        scope.skipBody = true;
        scope.skipped = true;
        scope.complete = true;
      }
    }
    if (scope) scope.forLoop = { name, last: entries.length > 0 ? entries[entries.length - 1] : undefined };
  };
  const handleForHeaderWord = (): boolean => {
    if (!forHeader) {
      if (program === undefined && runner === undefined && !inputRedirection && word === 'for') {
        forHeader = { name: '', words: [], stage: 'name', hasIn: false };
        return true;
      }
      return false;
    }
    const header = forHeader;
    if (header.stage === 'name') {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
        forHeader = undefined;
        return false;
      }
      header.name = word;
      header.stage = 'after-name';
      return true;
    }
    if (header.stage === 'after-name') {
      if (word === 'in') {
        header.hasIn = true;
        header.stage = 'words';
        return true;
      }
      if (word === 'do') {
        forHeader = undefined;
        beginForBody(header.name, positionalWordList());
        return true;
      }
      forHeader = undefined;
      return false;
    }
    if (header.stage === 'words') {
      header.words.push(unresolvedWord ? UNRESOLVED_LOOP_WORD : word);
      return true;
    }
    if (word === 'do') {
      forHeader = undefined;
      beginForBody(header.name, header.hasIn ? header.words : positionalWordList());
      return true;
    }
    forHeader = undefined;
    return false;
  };
  const check = (): void => {
    if (!started) return;
    // The shell only compares the subject and the patterns of `case`, so they open no file.
    if (!flow.isCompared(position)) {
      const files = matchedFiles();
      for (const name of files.length > 0 ? files : [word]) {
        word = name;
        checkWord();
      }
    }
    word = '';
    pattern = '';
    started = false;
    unresolvedWord = false;
  };
  const checkWord = (): void => {
    if (scopes.some(scope => scope.skipBody)) return;
    if (handleForHeaderWord()) return;
    const callable = program === 'eval' && depth < SHELL_CALL_DEPTH ? { known: functions, depth: depth + 1 } : undefined;
    if (isShellCommandText()
      && commandMentionsLeaderPath(cwd, word, incomingTree, printedTextIsData(), startedShellVariables(), callable, directory)) opensPath = true;
    // A bare word is a file or directory only as an operand or a redirection (`python3 filter.py`, `cd .git`): as the
    // program it is looked up in PATH.
    const leaderPath = namesLeaderPath(word, inputRedirection || program !== undefined);
    const takesExpression = !inputRedirection && program !== undefined && Object.hasOwn(EXPRESSION_COMMANDS, program);
    // The shell itself uses an assignment, and test takes each argument as a whole.
    const attachedPath = !inputRedirection && program !== undefined && !SHELL_ASSIGNING_BUILTINS.has(program) && !['test', '['].includes(program)
      && attachedOperands(word).some(name => namesLeaderPath(name));
    if (inputRedirection) {
      // The shell opens an input redirection, whatever the program is.
      if (leaderPath) opensPath = true;
      inputRedirection = false;
    } else if (program === undefined) {
      readProgram();
    } else if (SHELL_ASSIGNING_BUILTINS.has(program)) {
      rememberAssignment();
    } else if (program === 'unset') {
      if (!unsetOperandsSeen && word.startsWith('-') && word.length > 1) {
        unsetFunctions = word.includes('f');
        unsetVariables = word.includes('v');
      } else {
        unsetOperandsSeen = true;
        if (unsetFunctions && !unsetVariables) functions.delete(word);
        else if (unsetVariables && !unsetFunctions) variables.delete(word);
        else if (unsetFunctions && unsetVariables) {
          functions.delete(word);
          variables.delete(word);
        } else variables.delete(word);
      }
    } else if (program === 'read') {
      // The value comes from the input, so it is not known here.
      variables.delete(word);
    } else if (program === 'set') {
      if (word === '--' && !setPositional) {
        setPositional = true;
        for (const name of variables.keys()) if (/^\d+$/.test(name)) variables.delete(name);
      } else if (setPositional) {
        positionalArguments.push(word);
        variables.set(String(positionalArguments.length), word);
        search.values.add(word);
      }
    } else if (program === 'cd') {
      if (cdSeen) {
        cdKind = 'unknown';
      } else if (!cdOptionsDone && word === '--') {
        cdOptionsDone = true;
      } else if (!cdOptionsDone && word === '-') {
        cdKind = 'previous';
        cdSeen = true;
      } else if (!cdOptionsDone && word.startsWith('-')) {
        if (!/^-[LPe]+$/.test(word)) {
          cdKind = 'unknown';
          cdSeen = true;
        } else {
          const mode = [...word.slice(1)].filter(letter => letter === 'L' || letter === 'P').at(-1);
          if (mode === 'L') cdPhysical = false;
          else if (mode === 'P') cdPhysical = true;
        }
      } else {
        cdKind = 'operand';
        cdOperand = word;
        cdSeen = true;
      }
    } else if (INTERPRETER.test(program)) {
      const isCode = inlineCodeNext || /^-[\s\S]*[\s'"(]/.test(word);
      const names = isCode ? inlineCodePathWords(cwd, word, incomingTree, directory) : [];
      const code = word;
      const templates = /^(?:node|bun)/.test(program);
      if (names.some(at => !printedTextIsData() || usesText(code, at, templates))) opensPath = true;
      inlineCodeNext = INLINE_CODE_OPTION.test(word);
    } else if (program === 'test' || program === '[') {
      testArguments.push({ word, leaderPath });
    } else if (takesExpression) {
      expressionArguments.push(word);
    }
    if (!takesExpression && program !== 'unset' && program !== 'set' && (leaderPath || attachedPath)) mentionsPath = true;
  };
  const documentNamesPath = (body: string): boolean => leaderPathWords(cwd, body, incomingTree, directory).length > 0;
  const documentMentionsPath = ({ body: text, quoted }: HereDocument): boolean => {
    const body = quoted ? text : resolveDefaultValues(cwd, text, variables, directory).replace(new RegExp(`\\\\[\\s\\S]|${SHELL_EXPANSION}`, 'g'), (...match) => (
      match[0] === '\\\n' ? '' : match[0].startsWith('\\') ? match[0] : shellExpansionValue(cwd, match as unknown as RegExpExecArray, variables, directory) ?? match[0]
    ));
    // The shell runs command substitutions in a here-document whose end word is not quoted.
    if (!quoted && /\$\(|`/.test(body) && documentNamesPath(body)) return true;
    if (shellOptions) return commandMentionsLeaderPath(cwd, body, incomingTree, printedTextIsData(), startedShellVariables(), undefined, directory);
    if (program !== undefined && (TEXT_COMMANDS.has(program) || program === 'test' || program === '[')) return false;
    if (program === 'cat' && printedTextIsData()) return false;
    return documentNamesPath(body);
  };
  const expressionCommandOpensPath = (): boolean => {
    if (program === undefined || !Object.hasOwn(EXPRESSION_COMMANDS, program)) return false;
    const expressionCommand = EXPRESSION_COMMANDS[program]!;
    const { files, expression } = expressionFileOperands(expressionCommand, expressionArguments);
    return files.some(file => [file, ...attachedOperands(file)].some(name => namesLeaderPath(name)))
      || (expressionCommand.expressionNames?.(expression, !printedTextIsData()) ?? []).some(name => namesLeaderPath(name) || documentNamesPath(name));
  };
  const mentionsFile = (): boolean => !scopes.some(({ skipped }) => skipped)
    && (opensPath || (mentionsPath && !(printedTextIsData() && stringOnlyCommand())) || expressionCommandOpensPath()
      || commandDocuments.some(documentMentionsPath));
  const expansion = new RegExp(SHELL_EXPANSION, 'y');
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    position = index;
    if (!started) wordStart = index;
    const defined = quote || started ? undefined : flow.functions.get(index);
    if (defined) {
      const count = defined.body.split(HERE_DOCUMENT_MARK).length - 1;
      if (!scopes.some(scope => scope.skipBody)) {
        functions.set(defined.name, { body: defined.body, documents: documents.slice(nextDocument, nextDocument + count) });
      }
      nextDocument += count;
      index = defined.end - 1;
      continue;
    }
    if (!quote && (char === HERE_DOCUMENT_MARK || isGitSpace(char) || ';|&<>()'.includes(char)) && readCall()) {
      index = wordStart - 1;
      continue;
    }
    if (quote !== "'" && (char === '$' || char === '`')) {
      const assigns = program === undefined && SHELL_ASSIGNMENT.test(word);
      const resolved = resolveDefaultValue(cwd, command, index, variables, quote ? 'quoted' : assigns ? 'assignment' : 'words', directory);
      if (resolved !== undefined) {
        command = resolved;
        flow = shellFlow(command);
        index -= 1;
        continue;
      }
      expansion.lastIndex = index;
      const match = expansion.exec(command);
      const value = match ? shellExpansionValue(cwd, match, variables, directory) : undefined;
      if (match && value === undefined) unresolvedWord = true;
      if (match && value !== undefined) {
        // Outside quotes the shell splits a value into words, except in an assignment.
        const splits = !quote && !assigns;
        for (const [position, part] of (splits ? value.split(/[ \t\n]+/) : [value]).entries()) {
          if (position > 0) check();
          add(part, !splits);
          if (part || !splits) started = true;
        }
        index += match[0].length - 1;
        continue;
      }
      const substitution = substitutionAt(command, index);
      if (substitution) {
        const { body, end } = substitution;
        unresolvedWord = true;
        // Arithmetic runs only the substitutions inside it.
        const script = body.startsWith('(') && body.endsWith(')') ? `: "${body}"` : body;
        const callable = depth < SHELL_CALL_DEPTH ? { known: functions, depth: depth + 1 } : undefined;
        if (commandMentionsLeaderPath(cwd, script, incomingTree, false, variables, callable, directory)) opensPath = true;
        add(command.slice(index, end + 1), true);
        started = true;
        index = end;
        continue;
      }
    }
    if (quote === "'") {
      if (char === "'") {
        quote = '';
        continue;
      }
      add(char, true);
      started = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = '';
        continue;
      }
      if (char === '\\' && index + 1 < command.length) {
        const next = command[index + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          index += 1;
          add(next, true);
          started = true;
          continue;
        }
      }
      add(char, true);
      started = true;
      continue;
    }
    if (char === HERE_DOCUMENT_MARK) {
      check();
      commandDocuments.push(documents[nextDocument]!);
      nextDocument += 1;
      continue;
    }
    if (isGitSpace(char) || ';|&<>()'.includes(char)) {
      check();
      if (char === '<') {
        inputRedirection = true;
      } else if (!isGitSpace(char) || char === '\n') {
        if (mentionsFile()) return true;
        if (!scopes.some(scope => scope.skipBody)) changeDirectory();
        if (forHeader && (char === ';' || char === '\n') && (forHeader.stage === 'words' || forHeader.stage === 'after-name')) {
          forHeader.stage = 'do';
        }
        replacedValues.clear();
        commandEnvironment.clear();
        removedFromEnvironment.clear();
        unsetFunctions = false;
        unsetVariables = false;
        unsetOperandsSeen = false;
        cdPhysical = false;
        inlineCodeNext = false;
        changeScope(flow.scopeChanges.get(index));
        if (search.stopped) return false;
        commandDocuments = [];
        opensPath = false;
        program = undefined;
        runner = undefined;
        runnerArgumentNext = false;
        mentionsPath = false;
        testArguments = [];
        expressionArguments = [];
        setPositional = false;
        positionalArguments = [];
        shellOptions = false;
        shellCommandNext = false;
        optionArgumentNext = false;
        cdKind = 'operand';
        cdOperand = undefined;
        cdSeen = false;
        cdOptionsDone = false;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (char === '\\') {
      if (index + 1 < command.length) {
        index += 1;
        add(command[index]!, true);
        started = true;
      }
      continue;
    }
    // A word such as `{`, `then` or `done` that opens, divides or closes a group.
    if (!started) changeScope(flow.scopeChanges.get(index));
    if (search.stopped) return false;
    add(char, false);
    started = true;
  }
  position = command.length;
  check();
  return mentionsFile();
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

function mergerPathRelativeToLeader(leaderRoot: string, mergerRoot: string): string | undefined {
  const rel = relative(safeRealpath(leaderRoot), safeRealpath(mergerRoot));
  if (!rel || rel === '.') return undefined;
  return `${rel.split(sep).join('/')}/`;
}

function shellSingleQuotedContent(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function shellDoubleQuotedContent(value: string): string {
  return value.replace(/[\\"$`]/g, '\\$&');
}

/**
 * Prefix %O, %A and %B with the merger path relative to the leader, keeping
 * the surrounding quoting of the configured driver. Git substitutes those
 * placeholders raw (ll-merge.c), while %%, %L, %P, %S, %X and %Y keep their
 * own expansion, so only the temporary-file placeholders change.
 */
function prefixMergeDriverTemporaries(command: string, relativeMerger: string): string {
  let output = '';
  let quote = '';
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote === "'") {
      if (char === "'") {
        quote = '';
        output += char;
        continue;
      }
      if (char === '%' && index + 1 < command.length) {
        const next = command[index + 1]!;
        if (next === '%') {
          output += '%%';
          index += 1;
          continue;
        }
        if (next === 'O' || next === 'A' || next === 'B') {
          output += shellSingleQuotedContent(relativeMerger) + '%' + next;
          index += 1;
          continue;
        }
      }
      output += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = '';
        output += char;
        continue;
      }
      if (char === '\\' && index + 1 < command.length) {
        const next = command[index + 1]!;
        if (next !== '%') {
          output += char + next;
          index += 1;
          continue;
        }
        output += char;
        continue;
      }
      if (char === '%' && index + 1 < command.length) {
        const next = command[index + 1]!;
        if (next === '%') {
          output += '%%';
          index += 1;
          continue;
        }
        if (next === 'O' || next === 'A' || next === 'B') {
          output += shellDoubleQuotedContent(relativeMerger) + '%' + next;
          index += 1;
          continue;
        }
      }
      output += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      output += char;
      continue;
    }
    if (char === '\\' && index + 1 < command.length) {
      const next = command[index + 1]!;
      if (next === '%') {
        output += char;
        continue;
      }
      output += char + next;
      index += 1;
      continue;
    }
    if (char === '%' && index + 1 < command.length) {
      const next = command[index + 1]!;
      if (next === '%') {
        output += '%%';
        index += 1;
        continue;
      }
      if (next === 'O' || next === 'A' || next === 'B') {
        output += shellQuotePath(relativeMerger) + '%' + next;
        index += 1;
        continue;
      }
    }
    output += char;
  }
  return output;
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
 * A filter or merge-driver command that names a leader-only relative path runs
 * unchanged from the leader checkout, as native Git runs it: literal arguments,
 * `.git/` paths, untracked helpers and redirections keep their meaning, and a
 * command mixing such a path with a tracked script uses the leader's tracked
 * copy as native Git does. A command without such a path stays in the merger,
 * so its tracked scripts come from the candidate checkout.
 */
function leaderConfigPath(cwd: string, kind: LeaderPathKind, value: string, mergerRoot: string, incomingTree?: string): string | undefined {
  if (!value) return undefined;
  if (kind === 'program-path') {
    const optional = value.startsWith(OPTIONAL_PATH_PREFIX) ? OPTIONAL_PATH_PREFIX : '';
    const path = value.slice(optional.length);
    if (!path || isAbsolute(path) || !hasPathSeparator(path) || gitExpandsConfigPath(path)) return undefined;
    return `${optional}${cleanCheckoutPath(cwd, path).absolute}`;
  }
  if (kind === 'default-key-command') {
    if (!commandMentionsLeaderPath(cwd, value, incomingTree)) return undefined;
    const prefix = leaderShellCommandPrefix(cwd);
    return prefix === undefined ? undefined : `${prefix} ${value}`;
  }
  if (kind === 'filter-command' || kind === 'merge-driver') {
    if (!commandMentionsLeaderPath(cwd, value, incomingTree)) return undefined;
    let command = value;
    if (kind === 'merge-driver') {
      const relativeMerger = mergerPathRelativeToLeader(cwd, mergerRoot);
      if (relativeMerger === undefined) return undefined;
      command = prefixMergeDriverTemporaries(value, relativeMerger);
    }
    return `${enterLeaderCommandPrefix(cwd)}${command}`;
  }
  if (kind === 'signing-key') {
    if (value.startsWith('ssh-') || value.startsWith('key::') || isAbsolute(value) || gitExpandsConfigPath(value)) return undefined;
    return cleanCheckoutPath(cwd, value).absolute;
  }
  const optional = value.startsWith(OPTIONAL_PATH_PREFIX) ? OPTIONAL_PATH_PREFIX : '';
  const path = value.slice(optional.length);
  if (!path || gitExpandsConfigPath(path)) return undefined;
  if (kind === 'hooks-path' || kind === 'tree-path') {
    const merged = kind === 'hooks-path' ? mergedHooksPath(cwd, path, incomingTree) : undefined;
    if (merged !== undefined) return `${optional}${merged}`;
    const privatePath = absoluteLeaderPrivatePath(cwd, path);
    if (privatePath !== undefined) return `${optional}${privatePath}`;
    // The merge can retarget a versioned symlink, so a path that needs no untracked directory is left for the candidate.
    const unresolved = unresolvedCheckoutPath(cwd, path);
    if ([incomingTree, 'HEAD'].some(tree => treeResolvesPath(cwd, tree, unresolved))) return `${optional}${unresolved}`;
    const resolved = cleanCheckoutPath(cwd, path);
    const tracked = resolved.tracked.find(name => leaderTracksName(cwd, name) || treeTracksName(cwd, incomingTree, name));
    if (tracked !== undefined) return `${optional}${tracked}`;
    if (existsSync(resolved.absolute)) return `${optional}${resolved.absolute}`;
    return undefined;
  }
  // Verification and program settings must never read the worker's copy.
  if (isAbsolute(path)) return undefined;
  return `${optional}${cleanCheckoutPath(cwd, path).absolute}`;
}

function effectiveGpgFormat(settings: string[]): string {
  return settings.reduce((format, setting) => {
    const separator = setting.indexOf('=');
    if (separator < 0 || canonicalConfigKey(setting.slice(0, separator)) !== 'gpg.format') return format;
    return setting.slice(separator + 1);
  }, 'openpgp');
}

// Detached HEAD skips onbranch includes. Share only merge-related settings
// in Git's config order, leaving credentials and worktree routing local.
function readMergeConfig(cwd: string, mergerRoot: string, incomingTree?: string): string[] {
  let settings: string[];
  try {
    settings = gitOutputRaw(cwd, 'config', '--null', '--get-regexp',
      '^(core\\.(hookspath|attributesfile|autocrlf|eol|safecrlf)|commit\\.gpgsign|gpg\\..*|' +
      'filter\\..+\\.(clean|smudge|process|required)|' +
      'user\\.(signingkey|useconfigonly)|(user|author|committer)\\.(name|email)|' +
      'merge\\.(verifysignatures|default|renormalize|renames|renamelimit|directoryrenames|.+\\.(driver|recursive)))$')
      .split('\0').filter(Boolean).map(setting => setting.replace('\n', '='));
  } catch (err) {
    if ((err as { status?: number }).status === 1) return []; // No matching keys.
    throw err;
  }
  const gpgFormat = effectiveGpgFormat(settings);
  return settings.map(setting => {
    const separator = setting.indexOf('=');
    if (separator < 0) return setting;
    const keyText = setting.slice(0, separator);
    const kind = leaderPathKind(canonicalConfigKey(keyText), gpgFormat);
    if (!kind) return setting;
    const resolved = leaderConfigPath(cwd, kind, setting.slice(separator + 1), mergerRoot, incomingTree);
    return resolved === undefined ? setting : `${keyText}=${resolved}`;
  });
}

interface MergeSignaturePolicy {
  verify: boolean;
  gpg: string[];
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
  const exact = MERGE_OPTION_DEFINITIONS.find(option => option.name === name);
  if (exact) return { option: exact, negated: false };
  const negatedName = name.startsWith('no-') ? name.slice(3) : undefined;
  if (negatedName) {
    const negatedExact = MERGE_OPTION_DEFINITIONS.find(
      option => option.name === negatedName && option.negatable !== false,
    );
    if (negatedExact) return { option: negatedExact, negated: true };
  }
  const candidates: ResolvedMergeOption[] = [];
  for (const option of MERGE_OPTION_DEFINITIONS) {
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
function mergeSignaturePolicy(settings: string[], mergeOptions: string): MergeSignaturePolicy {
  let verify = false;
  const gpg: string[] = [];
  for (const setting of settings) {
    const separator = setting.indexOf('=');
    const key = separator < 0 ? setting : setting.slice(0, separator);
    const canonical = canonicalConfigKey(key);
    if (canonical === 'merge.verifysignatures') {
      verify = gitConfigBoolean(separator < 0 ? undefined : setting.slice(separator + 1));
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

function hasGpgMinTrustLevel(settings: string[]): boolean {
  return settings.some(setting => {
    const separator = setting.indexOf('=');
    const key = separator < 0 ? setting : setting.slice(0, separator);
    return canonicalConfigKey(key) === 'gpg.mintrustlevel';
  });
}

/**
 * Verify the worker tip with the same rules as `git merge --verify-signatures`,
 * without running any hooks. Without gpg.minTrustLevel, merge requires at least
 * marginal trust (reported as `G` by `%G?`); with it set, merge defers to Git's
 * configured signature threshold, which `verify-commit` enforces.
 */
function verifyWorkerSignature(context: string, settings: string[], workerSha: string): boolean {
  const configArgs = mergeConfigArgs(context, settings);
  try {
    if (hasGpgMinTrustLevel(settings)) {
      execFileSync('git', [...configArgs, 'verify-commit', workerSha], {
        cwd: context,
        stdio: 'pipe',
        windowsHide: true,
      });
      return true;
    }
    // log.showSignature would print GPG output before the format.
    const validity = execFileSync('git', [
      '--no-pager', ...configArgs, 'log', '-1', '--no-show-signature', '--format=%G?', workerSha,
    ], {
      cwd: context,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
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

function leaderMergeConfig(repoRoot: string, leaderBranch: string, mergerRoot: string, detachedFallback = mergerRoot, incomingTree?: string): string[] {
  return readMergeConfig(leaderConfigContext(repoRoot, leaderBranch, detachedFallback), mergerRoot, incomingTree);
}

// Materialize files with the leader's filters without enabling its checkout hooks.
function conversionArgs(cwd: string, settings: string[]): string[] {
  const conversions = settings.filter(setting => {
    const separator = setting.indexOf('=');
    const key = canonicalConfigKey(separator < 0 ? setting : setting.slice(0, separator));
    return key.startsWith('filter.') || /^core\.(attributesfile|autocrlf|eol|safecrlf)$/.test(key);
  });
  return mergeConfigArgs(cwd, conversions);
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
  leaderCheckout?: string,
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
  execFileSync('git', [...conversions, 'read-tree', '--reset', '-u', '--no-recurse-submodules', 'HEAD'], {
    cwd: mergerPath,
    stdio: 'pipe',
    windowsHide: true,
  });
  const headSha = gitOutput(mergerPath, 'rev-parse', 'HEAD');
  runHook(mergerPath, 'post-checkout', ['0'.repeat(headSha.length), headSha, '1'], settings, { leaderCheckout });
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
    createMergerWorktree(repoRoot, mergerPath, leaderBranch, mergerPath, leaderContext);
    return;
  }
  if (registered) {
    const conversions = conversionArgs(mergerPath, leaderMergeConfig(repoRoot, leaderBranch, mergerPath));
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
        execFileSync('git', [...conversions, 'checkout', '--force', '--detach', '--no-recurse-submodules'], {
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
  createMergerWorktree(repoRoot, mergerPath, leaderBranch, undefined, leaderContext);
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
  | { status: 'advanced'; rejectedHookTip?: string; checkoutRequired?: boolean }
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

function configParameterEnv(configArgs: string[]): string | undefined {
  const entries: string[] = [];
  for (let index = 0; index < configArgs.length; index += 1) {
    if (configArgs[index] !== '-c') continue;
    const setting = configArgs[index + 1];
    if (setting === undefined) continue;
    entries.push(gitConfigParameterWord(setting));
    index += 1;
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
function supportsGitHookCommand(cwd: string, configArgs: string[]): boolean {
  const probeEnv: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LC_MESSAGES: 'C' };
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
  settings: string[],
  options: { leaderCheckout?: string } = {},
): void {
  const configArgs = mergeConfigArgs(cwd, settings);
  let candidateHooks: string | undefined;
  if (options.leaderCheckout) {
    // Route through the same wrapper directory as the candidate merge so a
    // hook present only as an untracked or ignored file in the leader's hooks
    // folder still runs from its leader path.
    candidateHooks = createPostMergeSuppressedHookDir({ leaderCheckout: options.leaderCheckout });
    configArgs.push('-c', `core.hooksPath=${candidateHooks}`);
  }
  try {
    if (supportsGitHookCommand(cwd, configArgs)) {
      execFileSync('git', [...configArgs, 'hook', 'run', '--ignore-missing', hookName, '--', ...hookArgs], {
        cwd,
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true,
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
      hookPath = resolveGitReportedPath(cwd, gitOutput(cwd, ...configArgs, 'rev-parse', '--git-path', `hooks/${hookName}`));
      gitDir = gitOutput(cwd, ...configArgs, 'rev-parse', '--absolute-git-dir');
      execPath = gitOutput(cwd, ...configArgs, '--exec-path');
      prefix = gitOutput(cwd, ...configArgs, 'rev-parse', '--show-prefix');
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
    const forwarded = configParameterEnv(configArgs);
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
      execFileSync(shell, ['-c', '"$0" "$@"', hookPath, ...hookArgs], { cwd, stdio: 'pipe', windowsHide: true, env });
    } else {
      execFileSync(hookPath, hookArgs, { cwd, stdio: 'pipe', windowsHide: true, env });
    }
  } finally {
    if (candidateHooks) rmSync(candidateHooks, { recursive: true, force: true });
  }
}

function runPostMergeHook(cwd: string, settings: string[]): void {
  try {
    runHook(cwd, 'post-merge', ['0'], settings);
  } catch (err) {
    if (err instanceof MissingHookShellError) throw err;
    // A post-merge hook cannot change the result of the candidate merge.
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
  let mergeEnv: NodeJS.ProcessEnv | undefined;
  let before: string | undefined;
  try {
    const lock = resolveGitReportedPath(leaderWt, gitOutput(leaderWt, 'rev-parse', '--git-path', `refs/heads/${leaderBranch}.lock`));
    if (existsSync(lock)) return { status: 'blocked', worktreePath: leaderWt, detail: `Leader ref is locked: ${lock}` };
    const hookArgs: string[] = [];
    if (suppressHooks) {
      suppressedHooks = createPostMergeSuppressedHookDir();
      // Config-defined hooks (hook.<name>.event) ignore core.hooksPath.
      // Remove only their post-merge event so other events still run.
      const hookOverrides = postMergeHookConfigOverrides(leaderWt);
      hookArgs.push(...hookOverrides.args);
      if (Object.keys(hookOverrides.env).length > 0) {
        mergeEnv = { ...process.env, ...hookOverrides.env };
      }
      // Keep our own override last so the hook wrapper can drop only it.
      hookArgs.push('-c', `core.hooksPath=${suppressedHooks}`);
    }
    before = leaderCheckoutState(leaderWt);
    // `git status` can run filters and an fsmonitor hook, and the signature check runs a configured
    // program, so check the source after the first and the pinned leader after both.
    const refused = revalidateSource?.();
    if (refused) return refused;
    const rechecked = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha, { path: leaderWt });
    if (rechecked) return rechecked;
    if (mergeEnv) {
      gitOutputWithEnv(leaderWt, mergeEnv, ...hookArgs, 'merge', '--ff-only', '--no-verify-signatures', '--no-autostash', '--no-overwrite-ignore', mergeCommit);
    } else {
      gitOutput(leaderWt, ...hookArgs, 'merge', '--ff-only', '--no-verify-signatures', '--no-autostash', '--no-overwrite-ignore', mergeCommit);
    }
  } catch (err) {
    const mergeError = gitErrorText(err);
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
  hookConfig: string[] = [],
  publishedTree = repoRoot,
  workerSha?: string,
  verifyBeforePublish?: () => boolean,
  revalidateWorker?: () => LeaderAdvance | undefined,
): LeaderAdvance {
  let leaderWt: string | undefined;
  try {
    leaderWt = leaderWorktreePath(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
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
    return landed.status === 'advanced' ? { status: 'advanced', checkoutRequired: true } : landed;
  }

  // Without a leader checkout, run post-merge against the candidate tree and
  // publish its valid result in the same compare-and-swap. The hook sees the
  // old leader ref; a refused publication leaves the leader untouched for retry.
  if (verifyBeforePublish?.()) return { status: 'signature-rejected' };
  const beforeHook = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha, { path: leaderWt });
  if (beforeHook) return beforeHook;
  try {
    runPostMergeHook(publishedTree, hookConfig);
  } catch (err) {
    // The hook never ran, so publishing would skip it without telling anyone.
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
    ? { status: 'advanced', checkoutRequired: false }
    : { status: 'advanced', rejectedHookTip, checkoutRequired: false };
  if (leaderWtAfter) {
    const landed = fastForwardLeaderWorktree(
      repoRoot, leaderWtAfter, leaderBranch, finalTip, leaderSha, true, revalidateSource,
    );
    return landed.status === 'advanced' ? { ...advanced, checkoutRequired: true } : landed;
  }
  const workerBlocked = revalidateWorker?.();
  if (workerBlocked) return workerBlocked;
  try {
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
  ensureMergerWorktree(config.repoRoot, mergerPath, leaderBranchName);
  await ensureLeaderInbox(config.teamName, config.cwd);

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
        && withdrawn.instanceId === config.instanceId
        && withdrawn.workers
        && typeof withdrawn.workers === 'object'
        && !Array.isArray(withdrawn.workers)) {
        const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
        for (const [name, record] of Object.entries(withdrawn.workers)) {
          if (typeof record === 'string') {
            if (shaPattern.test(record)) withdrawnTips.set(name, { tip: record });
            continue;
          }
          if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
          if (!shaPattern.test(record.tip)) continue;
          withdrawnTips.set(name, {
            tip: record.tip,
            ...(typeof record.base === 'string' && shaPattern.test(record.base) ? { base: record.base } : {}),
          });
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
        input: batch.map((sha) => `${change} ${keptCommitRefs(config.teamName)}${sha}${change === 'update' ? ` ${sha}` : ''}\n`).join(''),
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
   * When Git can no longer tell, any commit the leader lacks may be one of them.
   */
  function holdsLostPart(part: string, workerSha: string, leaderSha: string): boolean {
    if (isLostEvidence(part)) return !isAncestor(workerSha, leaderSha);
    return sharedTips(part, workerSha).some((sha) => !isAncestor(sha, leaderSha));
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
      .some((part) => holdsLostPart(part, tips.workerSha, tips.leaderSha));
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
    try {
      // A worker holding the whole leader tip needs no recorded base, so a later leader rewind can recover.
      if (commonBase !== tips.leaderSha
        && (!withdrawn.base || !isAncestor(withdrawn.base, commonBase))) return 'blocked';
    } catch {
      return 'unreadable';
    }
    let withdrawnGone = true;
    try {
      const shared = gitOutput(config.repoRoot, 'merge-base', '--all', '--', withdrawn.tip, tips.workerSha);
      for (const base of shared ? shared.split('\n').filter(Boolean) : []) {
        try {
          if (!isAncestor(base, tips.leaderSha)) {
            withdrawnGone = false;
            break;
          }
        } catch {
          return 'unreadable';
        }
      }
    } catch (err) {
      if ((err as { status?: number }).status !== 1 && !isMissingObject(withdrawn.tip)) return 'unreadable';
      // The leader has the whole worker branch, or the worker may still hold first commits of the withdrawn tip.
      if (isLostEvidence(withdrawn.tip)) withdrawnGone = commonBase === tips.workerSha;
    }
    if (!withdrawnGone) return 'blocked';
    withdrawnTips.delete(entry.workerName);
    persistState();
    return { recovered: commonBase };
  }

  // A publication the leader lost invalidates every saved base for this worker so an older pending
  // fan-out or a later registration cannot make the withdrawn commits eligible again.
  function withdrawPublication(entry: WorkerEntry, workerSha: string, published: string): void {
    const pending = pendingFanOut.get(entry.workerName);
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
    const withdrawn = withdrawnTips.get(entry.workerName);
    // A repeated check of the receivers keeps the fence it started with.
    const repeated = pending?.workerSha === workerSha && withdrawn?.tip === workerSha;
    if (!repeated && (!withdrawn || withdrawn.tip !== workerSha || withdrawn.base !== published)) {
      withdrawnTips.set(entry.workerName, { tip: workerSha, base: published });
      changed = true;
    }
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

  function workerStatus(
    entry: WorkerEntry,
    tips: WorkerTips,
    freshWorktreeBaseSha?: string,
  ): 'integrated' | 'inherited' | 'eligible' | 'unknown' | 'unreadable' {
    const pending = pendingPublicationStatus(entry);
    // A withdrawal made just now goes on to withdrawalDisposition(): the worker may already have replaced that work.
    if (pending === 'unreadable') return 'unreadable';
    const deliveries = settleLostDeliveries(entry);
    if (deliveries === 'unreadable') return 'unreadable';
    const { workerSha, leaderSha } = tips;
    if (isAncestor(workerSha, leaderSha)) {
      const hadWithdrawn = withdrawnTips.delete(entry.workerName);
      if (lostDeliveries.delete(entry.workerName) || hadWithdrawn) persistState();
      setWorkerBase(entry, workerSha);
      entry.consecutiveFailures = 0;
      entry.publicationBlocker = undefined;
      return 'integrated';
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
    if (withdrawal !== 'none' && 'recovered' in withdrawal) {
      setWorkerBase(entry, withdrawal.recovered);
      return 'eligible';
    }
    if (isInheritedTip(entry, workerSha)) return 'inherited';
    if (withdrawal !== 'none' && 'accepted' in withdrawal && isAncestor(withdrawal.accepted, workerSha)) {
      // Anchor on the accepted tip, not the leader tip: a later leader reset removing it must not
      // make the worker eligible to republish the removed history.
      setWorkerBase(entry, withdrawal.accepted);
      return 'eligible';
    }
    const baseSha = deliveries === 'adopted' ? entry.baseSha : freshWorktreeBaseSha ?? entry.baseSha;
    if (baseSha && isAncestor(baseSha, workerSha) && isAncestor(baseSha, leaderSha)) {
      setWorkerBase(entry, baseSha);
      return 'eligible';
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
  ): Promise<void> {
    const message = formatMergeConflictForLeader({
      workerName: entry.workerName,
      workerBranch: entry.workerBranch,
      leaderBranch: config.leaderBranch,
      conflictingFiles,
      mergeBaseSha,
      observedAt: Date.now(),
    });
    await appendToLeaderInbox(config.teamName, message, config.cwd).catch(() => undefined);
    if (!ownsService()) return;
    await logEvent({
      type: 'merge_conflict',
      worker: entry.workerName,
      data: { conflictingFiles, mergeBaseSha },
    });
  }

  async function reportMergeConflict(
    entry: WorkerEntry,
    conflictingFiles: string[],
    mergeBaseSha: string,
  ): Promise<void> {
    entry.consecutiveFailures += 1;
    await notifyMergeConflict(entry, conflictingFiles, mergeBaseSha);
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
  ): Promise<PendingReason | undefined> {
    // A hook may amend the merge, replacing its SHA while retaining both histories.
    const published = gitRevParseHead(config.repoRoot, leaderBranchName);
    const integrated = (published === candidate && !pendingFanOut.has(entry.workerName))
      || (isAncestor(tips.leaderSha, published) && isAncestor(tips.workerSha, published));
    if (!integrated) {
      withdrawPublication(entry, tips.workerSha, published);
      return 'worker-base-unknown';
    }
    const pending = pendingFanOut.get(entry.workerName);
    const retrying = tips === pending;
    if (!retrying) {
      setWorkerBase(entry, tips.workerSha);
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
        if (idle && workerSha === entry.baseSha) return;
        const tips = { workerSha, leaderSha: gitRevParseHead(config.repoRoot, leaderBranchName) };
        if (idle && tips.leaderSha === entry.lastCheckedLeaderSha) return;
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
        if (status === 'unreadable' && !draining) return 'worker-base-unknown';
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
        let leaderWtBefore: string | undefined;
        try {
          leaderWtBefore = leaderWorktreePath(config.repoRoot, leaderBranchName);
        } catch {
          // A leader worktree that cannot take the update is reported when publication runs.
        }
        if (status === 'eligible') {
          // Detach even a legacy merger that still shares the leader branch.
          gitOutput(mergerPath, ...conversions, 'checkout', '--detach', '--force', '--no-recurse-submodules', tips.leaderSha);
        } else {
          // Refresh the scratch index and files without writing the shared leader ref.
          gitOutput(mergerPath, ...conversions, 'read-tree', '--reset', '-u', '--no-recurse-submodules', tips.leaderSha);
        }

        // Checkout can run a hook that changes repository config.
        let configContext = leaderConfigContext(config.repoRoot, leaderBranchName, mergerPath);
        let mergeConfig = readMergeConfig(configContext, mergerPath, workerSha);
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
        if (status === 'unknown' || status === 'unreadable') return 'worker-base-unknown';

        fetchLeaderOnce(mergerPath, cycle, true);
        if (rebaseStateDir(wtPath)) return 'rebase-in-progress';
        if (isHookPaused(wtPath) || !tipsMatch(entry, tips)) return 'worker-base-unknown';
        if (!canProcess(entry, deadline)) return 'drain-timeout';

        // The conflict preview and fetch can run hooks that change repository config.
        configContext = leaderConfigContext(config.repoRoot, leaderBranchName, mergerPath);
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
          leaderCheckout: leaderWtBefore,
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

        // Candidate merge hooks can change repository config before post-merge runs.
        const publicationContext = leaderConfigContext(config.repoRoot, leaderBranchName, mergerPath);
        const hookConfig = readMergeConfig(publicationContext, mergerPath, tips.workerSha);
        const verifyBeforePublish = () => publicationSignatureRejected(
          config.repoRoot, leaderBranchName, mergerPath, tips.workerSha,
        );
        const landed = advanceLeader(
          config.repoRoot, leaderBranchName, tips.leaderSha, candidate, hookConfig, mergerPath, tips.workerSha,
          verifyBeforePublish, () => workerPublicationBlocker(entry, tips),
        );
        if (landed.status === 'moved') {
          await logEvent({ type: 'publication_blocked', worker: entry.workerName, reason: 'Leader or worker tip changed.' });
          return 'worker-base-unknown';
        }
        if (landed.status === 'rebase-in-progress') return 'rebase-in-progress';
        if (landed.status === 'signature-rejected') {
          return rejectSignature();
        }
        if (landed.status === 'blocked') {
          return reportLeaderBlocked(entry, tips.leaderSha, workerSha, landed.detail, landed.worktreePath);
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
        return await finishPublication(entry, tips, candidate, deadline, cycle);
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
          setWorkerBase(entry, rebase.onto);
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
          const status = workerStatus(
            entry,
            { workerSha: entry.lastObservedSha, leaderSha },
            startupBase,
          );
          // Leave eligible or unreadable work for the first poll so transient Git failures are retried.
          if (status !== 'eligible' && status !== 'unreadable') entry.lastCheckedLeaderSha = leaderSha;
          // Registration passes its base only once, so the retry needs it. A withdrawn worker recovers from its own record.
          if (status === 'unreadable' && !withdrawnTips.has(workerName)) entry.baseSha ??= freshWorktreeBaseSha;
        }
      } catch {
        // A live tip can be reconciled on a later poll or drain when Git is readable, which verifies this base first.
        if (!withdrawnTips.has(workerName)) entry.baseSha ??= freshWorktreeBaseSha;
      }
      workers.set(workerName, entry);
      persistState();
    },

    async unregisterWorker(workerName: string): Promise<void> {
      if (!ownsService()) return;
      // Receivers may already hold this publication, and nothing else records it. It blocks them only while the leader
      // lacks a part of it that they have, so it is remembered without asking Git, also for a reset that comes later.
      const pendingPublication = pendingFanOut.get(workerName);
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
      if (workers.delete(workerName) || hadBase || hadWithdrawn || hadLost) persistState();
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
