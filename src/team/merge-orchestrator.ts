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
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { atomicWriteJson, ensureDirWithMode, validateResolvedPath } from './fs-utils.js';
import { safeRealpath } from '../lib/safe-realpath.js';
import { isRuntimeV2Enabled } from './runtime-flags.js';
import { sanitizeName } from './tmux-session.js';
import { teamOmcRoot } from './state-paths.js';
import { untrustedWorktreeGit, listTeamWorktrees, getWorktreePath, getBranchName } from './git-worktree.js';
import { checkMergeConflicts, createPostMergeSuppressedHookDir, mergeWorkerBranch, validateBranchName, configureHarnessMergeAttributes, removeHarnessMergeAttributes } from './merge-coordinator.js';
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

interface WorkerTips {
  workerSha: string;
  leaderSha: string;
}

type PendingReason = 'publication-blocked' | 'worker-base-unknown' | 'rebase-in-progress' | 'merge-conflict' | 'leader-blocked' | 'drain-timeout';

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_DRAIN_TIMEOUT_MS = 10000;
const GIT_SNAPSHOT_MAX_BUFFER = 256 * 1024 * 1024;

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

function gitOutput(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
    maxBuffer: GIT_SNAPSHOT_MAX_BUFFER,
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
  | { status: 'advanced'; rejectedHookTip?: string; checkoutRequired?: boolean }
  | { status: 'moved' }
  | { status: 'blocked'; worktreePath?: string; detail: string };

function gitErrorText(err: unknown): string {
  const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
  return stderr || (err instanceof Error ? err.message : String(err));
}

/**
 * Git gained `git hook` in 2.36. Probe the command itself so a hook that
 * fails with its own "is not a git command" diagnostic is not mistaken for
 * an unsupported Git and executed a second time.
 */
function supportsGitHookCommand(cwd: string, configArgs: string[]): boolean {
  try {
    execFileSync('git', [...configArgs, 'hook', '-h'], {
      cwd,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    return true;
  } catch (err) {
    const diagnostic = `${String((err as { stdout?: unknown }).stdout ?? '')}\n${String((err as { stderr?: unknown }).stderr ?? '')}`;
    return !/git: 'hook' is not a git command/i.test(diagnostic);
  }
}

function hookConfigOverrides(cwd: string, settings: string[]): string[] {
  if (settings.length === 0) return [];
  const effective = new Map<string, string[]>();
  try {
    for (const entry of gitOutput(cwd, 'config', '--null', '--list').split('\0').filter(Boolean)) {
      const newline = entry.indexOf('\n');
      const key = (newline < 0 ? entry : entry.slice(0, newline)).toLowerCase();
      const value = newline < 0 ? '' : entry.slice(newline + 1);
      const values = effective.get(key) ?? [];
      values.push(value);
      effective.set(key, values);
    }
  } catch {
    return settings;
  }
  const grouped = new Map<string, { settings: string[]; values: string[] }>();
  for (const setting of settings) {
    const separator = setting.indexOf('=');
    const key = (separator < 0 ? setting : setting.slice(0, separator)).toLowerCase();
    const value = separator < 0 ? '' : setting.slice(separator + 1);
    const group = grouped.get(key) ?? { settings: [], values: [] };
    group.settings.push(setting);
    group.values.push(value);
    grouped.set(key, group);
  }
  const overrides: string[] = [];
  for (const [key, group] of grouped) {
    const current = effective.get(key) ?? [];
    if (current.length === group.values.length && current.every((value, index) => value === group.values[index])) continue;
    overrides.push(...group.settings);
  }
  return overrides;
}

/**
 * Run the leader's post-merge hook once. Git's `hook run` supplies the hook
 * environment and configuration; older Git falls back to executing the
 * resolved hook directly. Settings the published tree already has are not
 * replayed, so a hook can change repository config before its child Git commands.
 */
function runPostMergeHook(cwd: string, settings: string[]): void {
  const configArgs = hookConfigOverrides(cwd, settings).flatMap(setting => ['-c', setting]);
  if (supportsGitHookCommand(cwd, configArgs)) {
    try {
      execFileSync('git', [...configArgs, 'hook', 'run', 'post-merge', '--', '0'], {
        cwd,
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true,
      });
    } catch {
      // A post-merge hook cannot change the result of the candidate merge.
    }
    return;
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
    // A post-merge hook cannot change the result of the merge.
  }
}

interface IndexEntryState {
  mode: string;
  sha: string;
  stage: number;
}

interface WorktreeFileState {
  exists: boolean;
  kind?: 'file' | 'symlink' | 'other';
  directory?: boolean;
  mode?: string;
  blob?: string;
  raw?: string;
}

interface LeaderPathState {
  preIndex: IndexEntryState[];
  preWorktree: WorktreeFileState;
  candidateIndex: IndexEntryState[];
  candidateWorktree: WorktreeFileState;
  matchedCandidate: boolean;
}

interface DirIdentity {
  kind: 'dir' | 'missing' | 'other';
  dev?: bigint;
  ino?: bigint;
}

interface FullIndexEntryState {
  entries: IndexEntryState[];
  tag?: string;
}

interface LeaderCheckoutState {
  fileMode: boolean;
  objectIdLength: number;
  parents: Map<string, DirIdentity>;
  paths: Map<string, LeaderPathState>;
  indexPath: string;
  indexBytes: Buffer;
  sharedIndexFiles: Map<string, Buffer>;
  preIndexState: Map<string, FullIndexEntryState>;
  backups: Map<string, string>;
  backupRoot?: string;
}

function sortIndexEntries(entries: IndexEntryState[]): IndexEntryState[] {
  return [...entries].sort((a, b) => a.stage - b.stage || a.mode.localeCompare(b.mode) || a.sha.localeCompare(b.sha));
}

function sameIndexEntries(a: IndexEntryState[], b: IndexEntryState[]): boolean {
  return a.length === b.length && a.every((entry, index) =>
    entry.mode === b[index].mode && entry.sha === b[index].sha && entry.stage === b[index].stage);
}

function sameWorktreeFileState(a: WorktreeFileState, b: WorktreeFileState, fileMode: boolean): boolean {
  if (!a.exists && !b.exists) return true;
  if (!a.exists || !b.exists || a.kind !== b.kind) return false;
  if (a.kind === 'other') return Boolean(a.directory) === Boolean(b.directory);
  if (a.blob !== b.blob) return false;
  if (a.kind === 'file' && fileMode && a.mode !== b.mode) return false;
  if (a.raw !== undefined && b.raw !== undefined && a.raw !== b.raw) return false;
  return true;
}

function candidateWorktreeFileState(mode: string, sha: string): WorktreeFileState {
  if (mode === '000000' || /^0+$/.test(sha)) return { exists: false };
  if (mode === '100644' || mode === '100755') return { exists: true, kind: 'file', mode, blob: sha };
  if (mode === '120000') return { exists: true, kind: 'symlink', mode: '120000', blob: sha };
  if (mode === '160000') return { exists: true, kind: 'other', directory: true };
  return { exists: true, kind: 'other', directory: false };
}

function hashWorktreeFiles(cwd: string, paths: string[], raw: boolean): Map<string, string> {
  const hashes = new Map<string, string>();
  const unsafeForStdin = (path: string) => path.includes('\n') || path.includes('\r');
  const batchable = paths.filter(path => !unsafeForStdin(path));
  const fallback = paths.filter(unsafeForStdin);
  if (batchable.length > 0) {
    try {
      const args = raw ? ['hash-object', '--no-filters', '--stdin-paths'] : ['hash-object', '--stdin-paths'];
      const output = execFileSync('git', args, {
        cwd,
        input: batchable.map(path => `${path}\n`).join(''),
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        maxBuffer: GIT_SNAPSHOT_MAX_BUFFER,
      });
      const lines = output.split('\n').map(line => line.trim()).filter(Boolean);
      if (lines.length === batchable.length) {
        batchable.forEach((path, index) => hashes.set(path, lines[index]));
      } else {
        fallback.push(...batchable);
      }
    } catch {
      fallback.push(...batchable);
    }
  }
  for (const path of fallback) {
    try {
      const args = raw
        ? ['hash-object', '--no-filters', '--', path]
        : ['hash-object', `--path=${path}`, '--', path];
      hashes.set(path, gitOutput(cwd, ...args));
    } catch {
      // Leave the hash missing; callers report unreadable paths.
    }
  }
  return hashes;
}

function readSafeWorktreeStates(rootReal: string, paths: string[]): {
  states: Map<string, WorktreeFileState>;
  blocked: Set<string>;
} {
  const states = new Map<string, WorktreeFileState>();
  const blocked = new Set<string>();
  const prefixKinds = new Map<string, 'dir' | 'symlink' | 'missing' | 'nondir'>();
  const files: string[] = [];
  const symlinks: Array<{ path: string; absolute: string }> = [];
  for (const path of new Set(paths)) {
    let traversable = true;
    let prefix = '';
    let prefixPath = '';
    for (const part of parentPathParts(path)) {
      prefix = prefix ? `${prefix}/${part}` : part;
      prefixPath = prefixPath ? `${prefixPath}/${part}` : part;
      let kind = prefixKinds.get(prefix);
      if (!kind) {
        try {
          const stats = lstatSync(join(rootReal, ...prefix.split('/')));
          if (stats.isSymbolicLink()) kind = 'symlink';
          else if (stats.isDirectory()) kind = 'dir';
          else kind = 'nondir';
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') kind = 'missing';
          else if (code === 'ENOTDIR') kind = 'nondir';
          else {
            blocked.add(path);
            traversable = false;
            break;
          }
        }
        prefixKinds.set(prefix, kind);
      }
      if (kind === 'symlink') {
        blocked.add(path);
        traversable = false;
        break;
      }
      if (kind !== 'dir') {
        traversable = false;
        states.set(path, { exists: false });
        break;
      }
    }
    if (!traversable) {
      if (!states.has(path) && !blocked.has(path)) states.set(path, { exists: false });
      continue;
    }
    const absolute = join(rootReal, ...path.split('/'));
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(absolute);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        states.set(path, { exists: false });
      } else {
        blocked.add(path);
      }
      continue;
    }
    if (stats.isSymbolicLink()) {
      states.set(path, { exists: true, kind: 'symlink', mode: '120000' });
      symlinks.push({ path, absolute });
    } else if (stats.isFile()) {
      states.set(path, { exists: true, kind: 'file', mode: (stats.mode & 0o100) ? '100755' : '100644' });
      files.push(path);
    } else if (stats.isDirectory()) {
      states.set(path, { exists: true, kind: 'other', directory: true });
    } else {
      states.set(path, { exists: true, kind: 'other', directory: false });
    }
  }
  if (files.length > 0) {
    const blobs = hashWorktreeFiles(rootReal, files, false);
    const rawHashes = hashWorktreeFiles(rootReal, files, true);
    for (const path of files) {
      const state = states.get(path);
      const blob = blobs.get(path);
      const raw = rawHashes.get(path);
      if (!state || !blob || !raw) {
        blocked.add(path);
        states.delete(path);
        continue;
      }
      state.blob = blob;
      state.raw = raw;
    }
  }
  for (const { path, absolute } of symlinks) {
    try {
      const target = readlinkSync(absolute);
      const blob = execFileSync('git', ['hash-object', '--no-filters', '--stdin'], {
        cwd: rootReal,
        input: target,
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true,
        maxBuffer: GIT_SNAPSHOT_MAX_BUFFER,
      }).trim();
      const state = states.get(path);
      if (!state) {
        blocked.add(path);
        continue;
      }
      state.blob = blob;
      state.raw = blob;
    } catch {
      blocked.add(path);
      states.delete(path);
    }
  }
  return { states, blocked };
}

function parentPathParts(path: string): string[] {
  const parts = path.split('/');
  parts.pop();
  return parts;
}

function pathDepth(path: string): number {
  return path.split('/').length;
}

function pathParentsAreDirectories(path: string, parents: Map<string, DirIdentity>): boolean {
  let prefix = '';
  for (const part of parentPathParts(path)) {
    prefix = prefix ? `${prefix}/${part}` : part;
    if (parents.get(prefix)?.kind !== 'dir') return false;
  }
  return true;
}

function currentParentsAreDirectories(rootReal: string, path: string): boolean {
  let current = rootReal;
  for (const part of parentPathParts(path)) {
    current = join(current, part);
    try {
      if (!lstatSync(current).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function checkoutParentsAreRestorable(
  rootReal: string,
  path: string,
  parents: Map<string, DirIdentity>,
): boolean {
  let current = rootReal;
  let prefix = '';
  for (const part of parentPathParts(path)) {
    prefix = prefix ? `${prefix}/${part}` : part;
    current = join(current, part);
    try {
      if (!lstatSync(current).isDirectory()) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      if (parents.get(prefix)?.kind !== 'dir') return false;
    }
  }
  return true;
}

function snapshotParentDirs(rootReal: string, paths: Iterable<string>): Map<string, DirIdentity> {
  const parents = new Map<string, DirIdentity>();
  for (const path of paths) {
    let prefix = '';
    let state: 'walk' | 'missing' | 'other' = 'walk';
    for (const part of parentPathParts(path)) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const known = parents.get(prefix);
      if (known) {
        if (known.kind !== 'dir') state = known.kind === 'missing' ? 'missing' : 'other';
        continue;
      }
      if (state === 'missing') {
        parents.set(prefix, { kind: 'missing' });
        continue;
      }
      if (state === 'other') {
        parents.set(prefix, { kind: 'other' });
        continue;
      }
      try {
        const stats = lstatSync(join(rootReal, ...prefix.split('/')), { bigint: true });
        if (stats.isDirectory()) {
          parents.set(prefix, { kind: 'dir', dev: stats.dev, ino: stats.ino });
        } else {
          parents.set(prefix, { kind: 'other' });
          state = 'other';
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          parents.set(prefix, { kind: 'missing' });
          state = 'missing';
        } else {
          parents.set(prefix, { kind: 'other' });
          state = 'other';
        }
      }
    }
  }
  return parents;
}

function parseStageEntries(output: string): Map<string, IndexEntryState[]> {
  const entries = new Map<string, IndexEntryState[]>();
  for (const record of output.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const path = tab < 0 ? '' : record.slice(tab + 1);
    const fields = tab < 0 ? [] : record.slice(0, tab).split(' ');
    const stage = fields.length === 3 ? Number(fields[2]) : NaN;
    if (!path || fields.length !== 3 || !fields[0] || !fields[1] || !Number.isInteger(stage)) {
      throw new Error(`Unexpected git ls-files entry: ${record}`);
    }
    const list = entries.get(path) ?? [];
    list.push({ mode: fields[0], sha: fields[1], stage });
    entries.set(path, list);
  }
  for (const [path, list] of entries) entries.set(path, sortIndexEntries(list));
  return entries;
}

function readFullIndexState(cwd: string): Map<string, FullIndexEntryState> {
  const stageOutput = execFileSync('git', ['ls-files', '--stage', '-z'], {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
    maxBuffer: GIT_SNAPSHOT_MAX_BUFFER,
  });
  const tagOutput = execFileSync('git', ['ls-files', '-v', '-z'], {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
    maxBuffer: GIT_SNAPSHOT_MAX_BUFFER,
  });
  const entries = parseStageEntries(stageOutput);
  const tags = new Map<string, string>();
  for (const record of tagOutput.split('\0')) {
    if (!record) continue;
    if (record.length < 3 || record[1] !== ' ') {
      throw new Error(`Unexpected git ls-files -v entry: ${record}`);
    }
    tags.set(record.slice(2), record[0]);
  }
  const result = new Map<string, FullIndexEntryState>();
  for (const [path, list] of entries) result.set(path, { entries: list, tag: tags.get(path) });
  for (const [path, tag] of tags) if (!result.has(path)) result.set(path, { entries: [], tag });
  return result;
}

function snapshotSharedIndexFiles(gitDir: string, commonDir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const dir of new Set([gitDir, commonDir])) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith('sharedindex.')) continue;
      const absolute = join(dir, name);
      try {
        if (!lstatSync(absolute).isFile()) continue;
        files.set(absolute, readFileSync(absolute));
      } catch {
        // A shared index that cannot be read is reported by the snapshot read if needed.
      }
    }
  }
  return files;
}

function materializeRawHashes(
  cwd: string,
  entries: Array<{ path: string; entry: IndexEntryState }>,
): Map<string, string> {
  const hashes = new Map<string, string>();
  if (entries.length === 0) return hashes;
  const baseDir = mkdtempSync(join(tmpdir(), 'omc-rollback-'));
  try {
    const indexPath = join(baseDir, 'index');
    const outDir = join(baseDir, 'out');
    mkdirSync(outDir);
    const env = { ...process.env, GIT_INDEX_FILE: indexPath };
    const indexInfo = entries
      .map(({ path, entry }) => `${entry.mode} ${entry.sha} ${entry.stage}\t${path}\0`).join('');
    execFileSync('git', ['update-index', '-z', '--index-info'], {
      cwd,
      input: indexInfo,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    });
    for (const { path } of entries) mkdirSync(dirname(join(outDir, path)), { recursive: true });
    const paths = entries.map(({ path }) => path);
    execFileSync('git', ['checkout-index', '--force', `--prefix=${outDir}${sep}`, '--stdin', '-z'], {
      cwd,
      input: paths.map(path => `${path}\0`).join(''),
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env,
      maxBuffer: GIT_SNAPSHOT_MAX_BUFFER,
    });
    const absolutePaths = paths.map(path => join(outDir, path));
    const rawHashes = hashWorktreeFiles(cwd, absolutePaths, true);
    for (let index = 0; index < paths.length; index++) {
      const hash = rawHashes.get(absolutePaths[index]);
      if (hash) hashes.set(paths[index], hash);
    }
  } catch {
    // Unverifiable bytes stay blocked in the caller.
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
  return hashes;
}

function collectCandidateDirPrefixes(paths: Map<string, LeaderPathState>): Set<string> {
  const dirs = new Set<string>();
  for (const [path, state] of paths) {
    if (!state.candidateWorktree.exists) continue;
    let prefix = '';
    for (const part of parentPathParts(path)) {
      prefix = prefix ? `${prefix}/${part}` : part;
      dirs.add(prefix);
    }
  }
  return dirs;
}

function captureLeaderCheckout(leaderWt: string, leaderSha: string, mergeCommit: string): LeaderCheckoutState {
  const output = execFileSync('git', [
    'diff-tree', '-r', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-commit-id', leaderSha, mergeCommit,
  ], {
    cwd: leaderWt,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
    maxBuffer: GIT_SNAPSHOT_MAX_BUFFER,
  });
  const parts = output.split('\0');
  const changes = new Map<string, { mode: string; sha: string }>();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = parts[i];
    const path = parts[i + 1];
    if (!header.startsWith(':')) throw new Error(`Unexpected git diff-tree entry: ${header}`);
    const fields = header.slice(1).split(' ');
    if (fields.length < 5 || !fields[1] || !fields[3]) throw new Error(`Unexpected git diff-tree header: ${header}`);
    changes.set(path, { mode: fields[1], sha: fields[3] });
  }
  let fileMode = true;
  try {
    fileMode = gitOutput(leaderWt, 'config', '--bool', '--get', 'core.filemode') !== 'false';
  } catch (err) {
    if ((err as { status?: number }).status !== 1) throw err;
  }
  const paths = [...changes.keys()];
  const rootReal = realpathSync(leaderWt);
  const parents = snapshotParentDirs(rootReal, paths);
  const preIndexState = paths.length > 0 ? readFullIndexState(leaderWt) : new Map<string, FullIndexEntryState>();
  const traversablePaths = paths.filter(path => pathParentsAreDirectories(path, parents));
  const read = readSafeWorktreeStates(rootReal, traversablePaths);
  if (read.blocked.size > 0) {
    throw new Error(`Could not read worktree state for ${[...read.blocked][0]}`);
  }
  const worktreeStates = new Map<string, WorktreeFileState>();
  for (const path of paths) {
    if (!pathParentsAreDirectories(path, parents)) {
      worktreeStates.set(path, { exists: false });
      continue;
    }
    const state = read.states.get(path);
    if (!state) throw new Error(`Could not read worktree state for ${path}`);
    worktreeStates.set(path, state);
  }
  const pathStates = new Map<string, LeaderPathState>();
  for (const [path, change] of changes) {
    const deleted = change.mode === '000000' || /^0+$/.test(change.sha);
    const candidateIndex = deleted ? [] : [{ mode: change.mode, sha: change.sha, stage: 0 }];
    const candidateWorktree = candidateWorktreeFileState(change.mode, change.sha);
    const preWorktree = worktreeStates.get(path);
    if (!preWorktree) throw new Error(`Could not read worktree state for ${path}`);
    pathStates.set(path, {
      preIndex: preIndexState.get(path)?.entries ?? [],
      preWorktree,
      candidateIndex,
      candidateWorktree,
      matchedCandidate: sameWorktreeFileState(preWorktree, candidateWorktree, fileMode),
    });
  }

  let indexPath = '';
  let indexBytes = Buffer.alloc(0);
  let sharedIndexFiles = new Map<string, Buffer>();
  if (paths.length > 0) {
    indexPath = gitOutput(leaderWt, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
    try {
      indexBytes = readFileSync(indexPath);
    } catch (err) {
      throw new Error(`Could not read leader index at ${indexPath}: ${gitErrorText(err)}`);
    }
    const commonDir = gitOutput(leaderWt, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    sharedIndexFiles = snapshotSharedIndexFiles(dirname(indexPath), commonDir);
  }

  const candidateDirs = collectCandidateDirPrefixes(pathStates);
  const backupCandidates = paths
    .filter(path => {
      const state = pathStates.get(path)!;
      if (state.preWorktree.kind !== 'other' || !state.preWorktree.directory) return false;
      const candidateDir = candidateDirs.has(path);
      return candidateDir || !state.candidateWorktree.exists || state.candidateWorktree.kind !== 'other';
    })
    .sort((a, b) => pathDepth(a) - pathDepth(b) || a.localeCompare(b));
  const selectedBackups: string[] = [];
  for (const path of backupCandidates) {
    if (selectedBackups.some(parent => path === parent || path.startsWith(`${parent}/`))) continue;
    selectedBackups.push(path);
  }
  const backups = new Map<string, string>();
  let backupRoot: string | undefined;
  if (selectedBackups.length > 0) {
    backupRoot = mkdtempSync(join(tmpdir(), 'omc-leader-backup-'));
    try {
      for (const path of selectedBackups) {
        const dest = join(backupRoot, String(backups.size));
        cpSync(join(rootReal, ...path.split('/')), dest, {
          recursive: true,
          dereference: false,
          preserveTimestamps: true,
          verbatimSymlinks: true,
        });
        backups.set(path, dest);
      }
    } catch (err) {
      rmSync(backupRoot, { recursive: true, force: true });
      throw err;
    }
  }
  return {
    fileMode,
    objectIdLength: leaderSha.length,
    parents,
    paths: pathStates,
    indexPath,
    indexBytes,
    sharedIndexFiles,
    preIndexState,
    backups,
    ...(backupRoot ? { backupRoot } : {}),
  };
}

function canRestorePreWorktreeFromIndex(before: LeaderPathState): boolean {
  if (before.preIndex.length !== 1 || before.preIndex[0].stage !== 0) return false;
  const entry = before.preIndex[0];
  if (!before.preWorktree.blob || entry.sha !== before.preWorktree.blob) return false;
  if (before.preWorktree.kind === 'file') return entry.mode === '100644' || entry.mode === '100755';
  if (before.preWorktree.kind === 'symlink') return entry.mode === '120000';
  return false;
}

function indexMatchesPublishedState(
  snapshot: LeaderCheckoutState,
  current: Map<string, FullIndexEntryState>,
): boolean {
  const allPaths = new Set<string>([...snapshot.preIndexState.keys(), ...current.keys(), ...snapshot.paths.keys()]);
  for (const path of allPaths) {
    const pre = snapshot.preIndexState.get(path);
    const cur = current.get(path);
    const preEntries = pre?.entries ?? [];
    const curEntries = cur?.entries ?? [];
    const preTag = pre?.tag;
    const curTag = cur?.tag;
    const change = snapshot.paths.get(path);
    if (!change) {
      if (!sameIndexEntries(curEntries, preEntries) || curTag !== preTag) return false;
      continue;
    }
    const candEntries = change.candidateIndex;
    if (sameIndexEntries(curEntries, preEntries)) {
      if (curTag !== preTag) return false;
      continue;
    }
    if (!sameIndexEntries(curEntries, candEntries)) return false;
    if (curEntries.length === 0) {
      if (curTag !== undefined) return false;
      continue;
    }
    const allowed = new Set<string>(['H', 'S']);
    if (preTag) allowed.add(preTag);
    if (curTag === undefined || !allowed.has(curTag)) return false;
  }
  return true;
}

function restoreSavedIndex(snapshot: LeaderCheckoutState): boolean {
  if (!snapshot.indexPath) return true;
  try {
    if (existsSync(snapshot.indexPath)) {
      const current = readFileSync(snapshot.indexPath);
      if (Buffer.compare(current, snapshot.indexBytes) === 0) return true;
    }
    for (const [file, bytes] of snapshot.sharedIndexFiles) {
      if (existsSync(file)) continue;
      try {
        writeFileSync(file, bytes, { flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      }
    }
    const lockPath = `${snapshot.indexPath}.lock`;
    try {
      writeFileSync(lockPath, snapshot.indexBytes, { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
    try {
      renameSync(lockPath, snapshot.indexPath);
    } catch {
      try {
        rmSync(lockPath, { force: true });
      } catch {
        // Leave the temporary lock for Git to report.
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function snapshotTreeEntries(rootAbs: string): Map<string, 'dir' | 'leaf'> {
  const entries = new Map<string, 'dir' | 'leaf'>();
  const visit = (absoluteDir: string, relDir: string): void => {
    let names: string[];
    try {
      names = readdirSync(absoluteDir);
    } catch {
      return;
    }
    for (const name of names) {
      const rel = relDir ? `${relDir}/${name}` : name;
      const absolute = join(absoluteDir, name);
      let stats: ReturnType<typeof lstatSync>;
      try {
        stats = lstatSync(absolute);
      } catch {
        continue;
      }
      if (stats.isDirectory()) {
        entries.set(rel, 'dir');
        visit(absolute, rel);
      } else {
        entries.set(rel, 'leaf');
      }
    }
  };
  visit(rootAbs, '');
  return entries;
}

function treeMatchesBackup(currentAbs: string, backupAbs: string): boolean {
  let names: string[];
  let backupNames: string[];
  try {
    names = readdirSync(currentAbs).sort();
    backupNames = readdirSync(backupAbs).sort();
  } catch {
    return false;
  }
  if (names.length !== backupNames.length || names.some((name, index) => name !== backupNames[index])) {
    return false;
  }
  for (const name of names) {
    const current = join(currentAbs, name);
    const backup = join(backupAbs, name);
    let currentStats: ReturnType<typeof lstatSync>;
    let backupStats: ReturnType<typeof lstatSync>;
    try {
      currentStats = lstatSync(current);
      backupStats = lstatSync(backup);
    } catch {
      return false;
    }
    if (currentStats.isSymbolicLink() || backupStats.isSymbolicLink()) {
      if (!currentStats.isSymbolicLink() || !backupStats.isSymbolicLink()) return false;
      try {
        if (readlinkSync(current) !== readlinkSync(backup)) return false;
      } catch {
        return false;
      }
      continue;
    }
    if (currentStats.isDirectory() || backupStats.isDirectory()) {
      if (!currentStats.isDirectory() || !backupStats.isDirectory()) return false;
      if (!treeMatchesBackup(current, backup)) return false;
      continue;
    }
    if (currentStats.isFile() || backupStats.isFile()) {
      if (!currentStats.isFile() || !backupStats.isFile()) return false;
      if ((currentStats.mode & 0o111) !== (backupStats.mode & 0o111)) return false;
      if (currentStats.size !== backupStats.size) return false;
      try {
        if (!readFileSync(current).equals(readFileSync(backup))) return false;
      } catch {
        return false;
      }
      continue;
    }
    if (currentStats.mode !== backupStats.mode) return false;
  }
  return true;
}

function candidateDirectoryMatches(
  rootReal: string,
  directory: string,
  snapshot: LeaderCheckoutState,
): boolean {
  const expected = new Set<string>();
  const prefixes = new Set<string>();
  for (const [other, state] of snapshot.paths) {
    if (other === directory || !other.startsWith(`${directory}/`) || !state.candidateWorktree.exists) continue;
    expected.add(other);
    const parts = other.slice(directory.length + 1).split('/');
    let rel = directory;
    for (let index = 0; index < parts.length - 1; index++) {
      rel = `${rel}/${parts[index]}`;
      prefixes.add(rel);
    }
  }
  const backupDir = snapshot.backups.get(directory);
  const backupEntries = backupDir ? snapshotTreeEntries(backupDir) : undefined;
  let expectedTree = true;
  const visit = (absoluteDir: string, relPath: string): void => {
    let names: string[];
    try {
      names = readdirSync(absoluteDir);
    } catch {
      expectedTree = false;
      return;
    }
    for (const name of names) {
      const childRel = `${relPath}/${name}`;
      const backupRel = childRel.slice(directory.length + 1);
      const childAbs = join(absoluteDir, name);
      if (backupEntries?.has(backupRel)) {
        let stats: ReturnType<typeof lstatSync>;
        try {
          stats = lstatSync(childAbs);
        } catch {
          expectedTree = false;
          return;
        }
        if (backupEntries.get(backupRel) === 'dir') {
          if (!stats.isDirectory()) {
            expectedTree = false;
            return;
          }
          visit(childAbs, childRel);
          if (!expectedTree) return;
        }
        continue;
      }
      if (expected.has(childRel)) continue;
      if (!prefixes.has(childRel)) {
        expectedTree = false;
        return;
      }
      let stats: ReturnType<typeof lstatSync>;
      try {
        stats = lstatSync(childAbs);
      } catch {
        expectedTree = false;
        return;
      }
      if (!stats.isDirectory()) {
        expectedTree = false;
        return;
      }
      visit(childAbs, childRel);
      if (!expectedTree) return;
    }
  };
  visit(join(rootReal, ...directory.split('/')), directory);
  return expectedTree;
}

interface RollbackAction {
  removeLeaf: boolean;
  removeDir: boolean;
  restoreBackup: boolean;
  checkout: boolean;
  blocked: boolean;
}

function rollbackLeaderCheckout(leaderWt: string, snapshot: LeaderCheckoutState): string[] {
  const rootReal = realpathSync(leaderWt);
  const paths = [...snapshot.paths.keys()];
  const blocked = new Set<string>();
  const candidateDirs = collectCandidateDirPrefixes(snapshot.paths);
  const read = readSafeWorktreeStates(rootReal, paths);
  for (const path of read.blocked) blocked.add(path);
  const afterStates = read.states;

  for (const path of paths) {
    if (!candidateDirs.has(path) || blocked.has(path)) continue;
    const after = afterStates.get(path);
    if (!after?.exists || after.kind !== 'other' || !after.directory) continue;
    if (!candidateDirectoryMatches(rootReal, path, snapshot)) {
      blocked.add(path);
      for (const other of paths) {
        if (other === path || other.startsWith(`${path}/`)) blocked.add(other);
      }
    }
  }

  const candidateRawEntries: Array<{ path: string; entry: IndexEntryState }> = [];
  for (const [path, before] of snapshot.paths) {
    if (blocked.has(path) || before.matchedCandidate) continue;
    const after = afterStates.get(path);
    const candidate = before.candidateWorktree;
    if (!after || !candidate.exists || candidate.kind !== 'file') continue;
    if (!sameWorktreeFileState(after, candidate, snapshot.fileMode)) continue;
    if (before.candidateIndex.length !== 1 || before.candidateIndex[0].stage !== 0) continue;
    candidateRawEntries.push({ path, entry: before.candidateIndex[0] });
  }
  const candidateRaw = materializeRawHashes(leaderWt, candidateRawEntries);

  const actions = new Map<string, RollbackAction>();
  for (const [path, before] of snapshot.paths) {
    const action: RollbackAction = {
      removeLeaf: false,
      removeDir: false,
      restoreBackup: false,
      checkout: false,
      blocked: blocked.has(path),
    };
    actions.set(path, action);
    if (action.blocked) continue;
    const after = afterStates.get(path);
    if (!after) {
      action.blocked = true;
      continue;
    }
    const candidateDirState = !before.candidateWorktree.exists
      && candidateDirs.has(path)
      && after.exists
      && after.kind === 'other'
      && after.directory === true;
    if (!candidateDirState && sameWorktreeFileState(after, before.preWorktree, snapshot.fileMode)) continue;
    if (before.matchedCandidate) {
      action.blocked = true;
      continue;
    }
    let afterMatchesCandidate = false;
    if (candidateDirState) {
      afterMatchesCandidate = true;
      const keepsPreDirectory = before.preWorktree.kind === 'other'
        && before.preWorktree.directory === true
        && snapshot.backups.has(path);
      if (!keepsPreDirectory) action.removeDir = true;
    } else if (before.candidateWorktree.exists) {
      const candidate = before.candidateWorktree;
      if (sameWorktreeFileState(after, candidate, snapshot.fileMode)) {
        if (candidate.kind === 'file') {
          const expected = candidateRaw.get(path);
          afterMatchesCandidate = expected !== undefined && after.raw === expected;
        } else if (candidate.kind === 'symlink') {
          afterMatchesCandidate = after.raw !== undefined && after.raw === candidate.blob;
        } else if (candidate.kind === 'other') {
          if (candidate.directory) {
            afterMatchesCandidate = after.directory === true;
          } else {
            afterMatchesCandidate = after.directory === false;
          }
        }
      }
      if (afterMatchesCandidate) {
        if (candidate.kind === 'file' || candidate.kind === 'symlink') action.removeLeaf = true;
        else if (candidate.kind === 'other' && candidate.directory) action.removeDir = true;
        else action.blocked = true;
      }
    } else if (!after.exists) {
      afterMatchesCandidate = true;
    }
    if (!afterMatchesCandidate) {
      action.blocked = true;
      continue;
    }
    if (!before.preWorktree.exists) continue;
    if (before.preWorktree.kind === 'file' || before.preWorktree.kind === 'symlink') {
      action.checkout = true;
    } else if (before.preWorktree.kind === 'other' && before.preWorktree.directory && snapshot.backups.has(path)) {
      action.restoreBackup = true;
    } else {
      action.blocked = true;
    }
  }
  for (const [path, action] of actions) if (action.blocked) blocked.add(path);

  const preRawEntries: Array<{ path: string; entry: IndexEntryState }> = [];
  const checkoutPaths: string[] = [];
  for (const [path, action] of actions) {
    if (action.blocked || !action.checkout) continue;
    const before = snapshot.paths.get(path)!;
    if (!canRestorePreWorktreeFromIndex(before)) {
      action.blocked = true;
      action.checkout = false;
    } else if (before.preWorktree.kind === 'file') {
      preRawEntries.push({ path, entry: before.preIndex[0] });
      checkoutPaths.push(path);
    } else {
      checkoutPaths.push(path);
    }
  }
  const preRaw = materializeRawHashes(leaderWt, preRawEntries);
  for (const path of checkoutPaths) {
    const action = actions.get(path)!;
    const before = snapshot.paths.get(path)!;
    const expected = before.preWorktree.kind === 'symlink'
      ? before.preIndex[0]?.sha
      : preRaw.get(path);
    if (expected === undefined || before.preWorktree.raw !== expected) {
      action.blocked = true;
      action.checkout = false;
      blocked.add(path);
    }
  }

  let indexRestored = false;
  try {
    const currentIndex = readFullIndexState(leaderWt);
    indexRestored = indexMatchesPublishedState(snapshot, currentIndex) && restoreSavedIndex(snapshot);
  } catch {
    indexRestored = false;
  }
  if (!indexRestored) {
    blocked.add('index');
    for (const action of actions.values()) {
      action.removeLeaf = false;
      action.removeDir = false;
      action.restoreBackup = false;
      action.checkout = false;
    }
    return [...blocked];
  }

  const cancelRestore = (path: string, action: RollbackAction): void => {
    action.blocked = true;
    action.checkout = false;
    action.restoreBackup = false;
    blocked.add(path);
  };

  const ordered = [...paths].sort((a, b) => pathDepth(b) - pathDepth(a) || a.localeCompare(b));
  for (const path of ordered) {
    const action = actions.get(path);
    if (!action || !action.removeLeaf || action.blocked) continue;
    if (!currentParentsAreDirectories(rootReal, path)) {
      cancelRestore(path, action);
      action.removeLeaf = false;
      continue;
    }
    const absolute = join(rootReal, ...path.split('/'));
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(absolute);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        action.removeLeaf = false;
        continue;
      }
      cancelRestore(path, action);
      action.removeLeaf = false;
      continue;
    }
    if (stats.isDirectory()) {
      cancelRestore(path, action);
      action.removeLeaf = false;
      continue;
    }
    try {
      rmSync(absolute, { force: true });
    } catch {
      cancelRestore(path, action);
    }
    action.removeLeaf = false;
  }

  for (const path of ordered) {
    const action = actions.get(path);
    if (!action || !action.removeDir || action.blocked) continue;
    if (!currentParentsAreDirectories(rootReal, path)) {
      cancelRestore(path, action);
      action.removeDir = false;
      continue;
    }
    const absolute = join(rootReal, ...path.split('/'));
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(absolute);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        action.removeDir = false;
        continue;
      }
      cancelRestore(path, action);
      action.removeDir = false;
      continue;
    }
    if (!stats.isDirectory()) {
      cancelRestore(path, action);
      action.removeDir = false;
      continue;
    }
    try {
      if (readdirSync(absolute).length > 0) {
        cancelRestore(path, action);
      } else {
        rmdirSync(absolute);
      }
    } catch {
      cancelRestore(path, action);
    }
    action.removeDir = false;
  }

  const missingParents = [...snapshot.parents.entries()]
    .filter(([, identity]) => identity.kind === 'missing')
    .map(([path]) => path)
    .sort((a, b) => pathDepth(b) - pathDepth(a) || a.localeCompare(b));
  for (const path of missingParents) {
    if (blocked.has(path)) continue;
    if (!currentParentsAreDirectories(rootReal, path)) continue;
    const absolute = join(rootReal, ...path.split('/'));
    try {
      const stats = lstatSync(absolute);
      if (!stats.isDirectory()) continue;
      if (readdirSync(absolute).length === 0) rmdirSync(absolute);
    } catch {
      // Leave a non-empty or already removed directory alone.
    }
  }

  const backupPaths = [...snapshot.backups.keys()].sort((a, b) => pathDepth(a) - pathDepth(b) || a.localeCompare(b));
  const coveredByBackup = (path: string): boolean =>
    backupPaths.some(backup => path === backup || path.startsWith(`${backup}/`));
  for (const path of backupPaths) {
    const action = actions.get(path);
    if (!action || !action.restoreBackup || action.blocked) continue;
    if (!currentParentsAreDirectories(rootReal, path)) {
      cancelRestore(path, action);
      continue;
    }
    const absolute = join(rootReal, ...path.split('/'));
    const backupDir = snapshot.backups.get(path)!;
    let currentStats: ReturnType<typeof lstatSync> | undefined;
    try {
      currentStats = lstatSync(absolute);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        cancelRestore(path, action);
        continue;
      }
    }
    if (currentStats) {
      if (!currentStats.isDirectory() || !treeMatchesBackup(absolute, backupDir)) {
        cancelRestore(path, action);
        continue;
      }
      action.restoreBackup = false;
      continue;
    }
    try {
      cpSync(backupDir, absolute, {
        recursive: true,
        dereference: false,
        preserveTimestamps: true,
        verbatimSymlinks: true,
      });
    } catch {
      cancelRestore(path, action);
    }
    action.restoreBackup = false;
  }

  const safeCheckout: string[] = [];
  for (const path of checkoutPaths) {
    const action = actions.get(path);
    if (!action || action.blocked || !action.checkout) continue;
    if (coveredByBackup(path)) {
      action.checkout = false;
      continue;
    }
    if (!checkoutParentsAreRestorable(rootReal, path, snapshot.parents)) {
      cancelRestore(path, action);
      action.checkout = false;
      continue;
    }
    const absolute = join(rootReal, ...path.split('/'));
    try {
      lstatSync(absolute);
      cancelRestore(path, action);
      action.checkout = false;
      continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        cancelRestore(path, action);
        action.checkout = false;
        continue;
      }
    }
    safeCheckout.push(path);
  }
  if (safeCheckout.length > 0) {
    try {
      execFileSync('git', ['checkout-index', '--force', '--stdin', '-z'], {
        cwd: leaderWt,
        input: safeCheckout.map(path => `${path}\0`).join(''),
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        maxBuffer: GIT_SNAPSHOT_MAX_BUFFER,
      });
    } catch {
      for (const path of safeCheckout) {
        const action = actions.get(path);
        if (action) cancelRestore(path, action);
      }
    }
    for (const path of safeCheckout) {
      const action = actions.get(path);
      if (!action || action.blocked) continue;
      const before = snapshot.paths.get(path);
      if (!before || !snapshot.fileMode || before.preWorktree.kind !== 'file' || !before.preWorktree.mode) continue;
      const absolute = join(rootReal, ...path.split('/'));
      try {
        const current = (lstatSync(absolute).mode & 0o100) ? '100755' : '100644';
        if (current !== before.preWorktree.mode) {
          chmodSync(absolute, before.preWorktree.mode === '100755' ? 0o755 : 0o644);
        }
      } catch {
        cancelRestore(path, action);
      }
    }
  }
  return [...blocked];
}

/**
 * Fast-forward an existing leader checkout from `leaderSha` to `mergeCommit`.
 * `merge --ff-only` refuses when local changes overlap the merge or when HEAD is not an ancestor of
 * `mergeCommit`; the leader branch is also blocked while it is being rebased or several worktrees hold it.
 * On success it refreshes the checkout's files and index. With `suppressHooks`, only `post-merge` is
 * suppressed during the fast-forward (used when post-merge already ran against the candidate in the
 * scratch tree); every other configured hook still runs and can refuse the leader update.
 */
function fastForwardLeaderWorktree(
  leaderWt: string,
  leaderBranch: string,
  leaderSha: string,
  mergeCommit: string,
  suppressHooks = false,
): LeaderAdvance {
  let suppressedHooks: string | undefined;
  let snapshot: LeaderCheckoutState | undefined;
  try {
    const lock = gitOutput(leaderWt, 'rev-parse', '--path-format=absolute', '--git-path', `refs/heads/${leaderBranch}.lock`);
    if (existsSync(lock)) return { status: 'blocked', worktreePath: leaderWt, detail: `Leader ref is locked: ${lock}` };
    try {
      snapshot = captureLeaderCheckout(leaderWt, leaderSha, mergeCommit);
    } catch (err) {
      return {
        status: 'blocked',
        worktreePath: leaderWt,
        detail: `Could not record the leader checkout state before merging; nothing was changed.\n${gitErrorText(err)}`,
      };
    }
    const hookArgs: string[] = [];
    if (suppressHooks) {
      suppressedHooks = createPostMergeSuppressedHookDir();
      hookArgs.push('-c', `core.hooksPath=${suppressedHooks}`);
    }
    gitOutput(leaderWt, ...hookArgs, 'merge', '--ff-only', '--no-verify-signatures', '--no-autostash', '--no-overwrite-ignore', mergeCommit);
  } catch (err) {
    // Git can write the candidate before locking the ref. Undo only the paths and
    // index entries this attempt changed, leaving every earlier state as it was.
    let rollbackNote: string | undefined;
    if (snapshot) {
      try {
        if (gitOutput(leaderWt, 'branch', '--show-current') === leaderBranch && gitOutput(leaderWt, 'rev-parse', 'HEAD') === leaderSha) {
          const blocked = rollbackLeaderCheckout(leaderWt, snapshot);
          if (blocked.length > 0) {
            rollbackNote = `Could not restore ${blocked.join(', ')} in the leader checkout because it changed while the fast-forward ran; left it untouched. Inspect ${leaderWt} before retrying.`;
          }
        }
      } catch (rollbackErr) {
        rollbackNote = `Could not roll back the leader checkout at ${leaderWt}; inspect it before retrying: ${gitErrorText(rollbackErr)}`;
      }
    }
    const mergeError = gitErrorText(err);
    const detail = `${mergeError}${rollbackNote ? `\n${rollbackNote}` : ''}`;
    return {
      status: 'blocked',
      worktreePath: leaderWt,
      detail: /local changes|would be overwritten|untracked|commit your changes/i.test(mergeError)
        ? `Commit or set aside your tracked changes.\n${detail}`
        : detail,
    };
  } finally {
    if (suppressedHooks) rmSync(suppressedHooks, { recursive: true, force: true });
    if (snapshot?.backupRoot) rmSync(snapshot.backupRoot, { recursive: true, force: true });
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
  if (leaderWt) {
    const landed = fastForwardLeaderWorktree(leaderWt, leaderBranch, leaderSha, mergeCommit);
    return landed.status === 'advanced' ? { status: 'advanced', checkoutRequired: true } : landed;
  }

  // Without a leader checkout, run post-merge against the candidate tree and
  // publish its valid result in the same compare-and-swap. The hook sees the
  // old leader ref; a refused publication leaves the leader untouched for retry.
  runPostMergeHook(publishedTree, hookConfig);
  let hookTip: string | undefined;
  try {
    hookTip = gitOutput(publishedTree, 'rev-parse', '--verify', 'HEAD^{commit}');
  } catch {
    hookTip = undefined;
  }
  let finalTip = mergeCommit;
  let rejectedHookTip: string | undefined;
  if (hookTip !== undefined && hookTip !== mergeCommit) {
    if (keepsHistory(hookTip)) finalTip = hookTip;
    else rejectedHookTip = hookTip;
  }

  // The hook can create a worktree for the leader, so re-resolve the checkout
  // before publishing the final tip.
  let leaderWtAfter: string | undefined;
  try {
    leaderWtAfter = leaderWorktreePath(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  let currentTip: string;
  try {
    currentTip = gitRevParseHead(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  if (currentTip !== leaderSha) return { status: 'moved' };
  const advanced: LeaderAdvance = rejectedHookTip === undefined
    ? { status: 'advanced', checkoutRequired: false }
    : { status: 'advanced', rejectedHookTip, checkoutRequired: false };
  if (leaderWtAfter) {
    const landed = fastForwardLeaderWorktree(leaderWtAfter, leaderBranch, leaderSha, finalTip, true);
    return landed.status === 'advanced' ? { ...advanced, checkoutRequired: true } : landed;
  }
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

  // Only a completed Git answer can discard a saved receiver base. A failed read keeps it pending for a later check.
  function checkReceiverBase(base: string, receiverSha: string, targetSha: string): 'keep' | 'drop' | 'unknown' {
    try {
      if (!isAncestor(base, receiverSha) || !isAncestor(base, targetSha)) return 'drop';
      return 'keep';
    } catch {
      return 'unknown';
    }
  }

  function rememberPendingFanOut(workerName: string, tips: WorkerTips, candidate: string, checkoutRequired: boolean): void {
    const receiverBases = collectReceiverBases(workerName);
    const previous = pendingFanOut.get(workerName)?.receiverBases;
    if (previous) {
      for (const [receiverName, base] of Object.entries(previous)) {
        if (receiverName === workerName || receiverName in receiverBases) continue;
        const receiver = workers.get(receiverName);
        if (!receiver) {
          receiverBases[receiverName] = base;
          continue;
        }
        let receiverSha: string;
        try {
          receiverSha = gitRevParseHead(config.repoRoot, receiver.workerBranch);
        } catch {
          receiverBases[receiverName] = base;
          continue;
        }
        const disposition = checkReceiverBase(base, receiverSha, candidate);
        if (disposition === 'drop') continue;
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
        let disposition: 'keep' | 'drop' | 'unknown';
        try {
          const receiverSha = gitRevParseHead(config.repoRoot, other.workerBranch);
          const leaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
          disposition = checkReceiverBase(savedBase, receiverSha, leaderSha);
        } catch {
          disposition = 'unknown';
        }
        if (disposition === 'drop') {
          if (trackedBases) delete trackedBases[other.workerName];
          if (retireReceiver(other.workerName)) persistState();
          continue;
        }
        if (disposition === 'unknown') continue;
        if (!other.baseSha) other.baseSha = savedBase;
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
        let status = workerStatus(other, tips, other.baseSha ?? savedBase);
        if (status === 'unknown' && savedBase && other.baseSha !== savedBase) {
          status = workerStatus(other, tips, savedBase);
        }
        if (status === 'unknown' && savedBase) {
          if (trackedBases) delete trackedBases[other.workerName];
          if (retireReceiver(other.workerName)) persistState();
          continue;
        }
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

        const landed = advanceLeader(
          config.repoRoot, leaderBranchName, tips.leaderSha, candidate, mergeConfig, mergerPath, tips.workerSha,
        );
        if (landed.status === 'moved') {
          await logEvent({ type: 'publication_blocked', worker: entry.workerName, reason: 'Leader or worker tip changed.' });
          return 'worker-base-unknown';
        }
        if (landed.status === 'blocked') {
          return reportLeaderBlocked(entry, tips.leaderSha, workerSha, landed.detail, landed.worktreePath);
        }
        entry.leaderBlockedKey = undefined;
        entry.baseSha = undefined;
        rememberPendingFanOut(entry.workerName, tips, candidate, landed.checkoutRequired !== false);
        if (landed.rejectedHookTip) {
          const reason = `Post-merge hook produced ${landed.rejectedHookTip}, which does not retain leader ${tips.leaderSha} ` +
            `and worker ${tips.workerSha} history; published the plain merge ${candidate} instead.`;
          await logEvent({ type: 'hook_commit_rejected', worker: entry.workerName, reason });
          await appendToLeaderInbox(
            config.teamName,
            `## Auto-merge post-merge hook result was discarded\n\n${reason}`,
            config.cwd,
          ).catch(() => undefined);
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
