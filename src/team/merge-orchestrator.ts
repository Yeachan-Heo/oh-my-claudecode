// src/team/merge-orchestrator.ts
//
// Auto-merge / auto-rebase orchestrator for v2 team runtime.
//
// Responsibilities:
//   - Watch each registered worker branch HEAD (commit watcher).
//   - On observed SHA change: drive auto-merge from a dedicated "merger" worktree
//     into the leader branch (mutex-serialised, with pre-flight reset).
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
// Only drain runs Git asynchronously, under one deadline shared by all workers.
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
//   2. The leader inbox is written on conflict (merge or rebase) and on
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
import { canonicalTeamCwd } from './state-paths.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { isRuntimeV2Enabled } from './runtime-flags.js';
import { sanitizeName } from './tmux-session.js';
import { listTeamWorktrees, getWorktreePath, getBranchName } from './git-worktree.js';
import { createDrainGit, DrainTimeout, recoverDrainReservation } from './drain-git.js';
import {
  checkMergeConflicts, configureHarnessMergeAttributes, previewDrainMerge,
  mergeWorkerBranch, mergeWorkerBranchDuringDrain, validateBranchName,
} from './merge-coordinator.js';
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
  drainAndStop(): Promise<{ unmerged: Array<{ workerName: string; reason: string }> }>;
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
  consecutiveFailures: number;
}

interface WorkerTips {
  workerSha: string;
  leaderSha: string;
}

type PendingReason = 'worker-base-unknown' | 'rebase-in-progress' | 'merge-conflict' | 'git-error' | 'drain-timeout';
type Drain = ReturnType<typeof createDrainGit>;

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_DRAIN_TIMEOUT_MS = 10000;

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function mergerWorktreePathFor(repoRoot: string, teamName: string): string {
  return join(getOmcRoot(repoRoot), 'team', sanitizeName(teamName), 'merger');
}

function persistedStatePath(repoRoot: string, teamName: string): string {
  return join(
    getOmcRoot(repoRoot),
    'state',
    'team',
    sanitizeName(teamName),
    'auto-merge-state.json',
  );
}

function teardownAuditPath(repoRoot: string, teamName: string): string {
  return join(
    getOmcRoot(repoRoot),
    'state',
    'team',
    sanitizeName(teamName),
    'teardown-audit.jsonl',
  );
}

function orchestratorEventLogPath(repoRoot: string, teamName: string): string {
  return join(
    getOmcRoot(repoRoot),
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
  | 'git_error'
  | 'merge_conflict'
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
// Git helpers
// ---------------------------------------------------------------------------

function gitOutput(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  }).trim();
}

function rebaseStateDir(worktreePath: string): string | undefined {
  return rebaseStateIn(gitOutput(worktreePath, 'rev-parse', '--absolute-git-dir'));
}

function rebaseStateIn(gitDir: string): string | undefined {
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
    // Git can list a long Windows path when the team started under an 8.3 alias.
    const target = canonicalTeamCwd(wtPath);
    return out.split('\n').some(line => line.startsWith('worktree ')
      && canonicalTeamCwd(line.slice('worktree '.length).trim()) === target);
  } catch {
    return false;
  }
}

function ensureMergerWorktree(repoRoot: string, mergerPath: string, leaderBranch: string): void {
  ensureDirWithMode(dirname(mergerPath));
  if (existsSync(mergerPath) && isWorktreeRegistered(repoRoot, mergerPath)) {
    const dir = gitOutput(mergerPath, 'rev-parse', '--absolute-git-dir');
    recoverDrainReservation(dir, `refs/heads/${leaderBranch}`);
    // Reuse only a merger attached to the leader branch. A detached or stale
    // merger fails the symbolic-ref check before every merge.
    let head: string | undefined;
    try {
      head = gitOutput(mergerPath, 'symbolic-ref', '--quiet', 'HEAD');
    } catch {
      head = undefined; // detached HEAD: symbolic-ref --quiet exits 1
    }
    if (head !== `refs/heads/${leaderBranch}`) {
      try {
        execFileSync('git', ['checkout', '--force', '--ignore-other-worktrees', leaderBranch], {
          cwd: mergerPath,
          stdio: 'pipe',
          windowsHide: true,
        });
      } catch (err) {
        const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
        throw new Error(`Could not switch merger worktree ${mergerPath} to ${leaderBranch}: ${stderr || String(err)}`);
      }
    }
    return; // reuse
  }
  // First-time create — allow the hidden merger worktree to check out the
  // leader branch even when the normal leader repo already has it checked out.
  execFileSync('git', ['worktree', 'add', '--force', mergerPath, leaderBranch], {
    cwd: repoRoot,
    stdio: 'pipe',
    windowsHide: true,
  });
}

async function fetchLeaderBranch(worktreePath: string, leaderBranch: string, drain?: Drain): Promise<void> {
  // A local-only team can merge without origin. A configured remote failing during drain is actionable.
  if (drain) {
    const remotes = await drain.git(worktreePath, 'remote');
    if (!remotes.split('\n').includes('origin')) return;
    // Drain merges pinned local commits. Ignore fetch mappings so cancellation
    // cannot strand locks on shared remote-tracking refs.
    await drain.git(worktreePath, 'fetch', '--no-tags', '--refmap=', '--no-recurse-submodules', 'origin', leaderBranch);
    return;
  }
  try {
    gitOutput(worktreePath, 'fetch', '--no-tags', 'origin', leaderBranch);
  } catch {
    // Polling can still merge and rebase offline against local refs.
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
  const leaderRef = `refs/heads/${leaderBranchName}`;

  // Validate paths stay under the shared OMC team root (defence-in-depth).
  // mergerPath lives under getOmcRoot(...)/team, which in a .omc-workspace
  // layout is ABOVE repoRoot — validating against repoRoot would false-positive.
  validateResolvedPath(mergerPath, join(getOmcRoot(config.repoRoot), 'team'));

  // Bootstrap merger worktree + leader inbox.
  ensureMergerWorktree(config.repoRoot, mergerPath, leaderBranchName);
  await ensureLeaderInbox(config.teamName, config.cwd);

  // Stop harness overlay files (AGENTS.md, .claude/**) from blocking the
  // auto-merge/auto-rebase fan-out on infrastructure unrelated to the task.
  // Applies across the merger worktree and every worker worktree because they
  // share the common git dir (#3224).
  configureHarnessMergeAttributes(config.repoRoot);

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

  function persistState(): void {
    const payload: PersistedState = {
      lastShas: Object.fromEntries(
        Array.from(workers.values()).map((w) => [w.workerName, w.lastObservedSha]),
      ),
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

  function isCurrentWorker(entry: WorkerEntry): boolean {
    return ownsService() && workers.get(entry.workerName) === entry;
  }

  function canProcess(entry: WorkerEntry, deadline?: number): boolean {
    return isCurrentWorker(entry) && (deadline === undefined ? !stopped : Date.now() < deadline);
  }

  // A poll may resume after shutdown at any await. Once stopped, only the
  // deadline-bound drain is allowed to start more Git commands.
  function pollGit(cwd: string, ...args: string[]): string {
    if (stopped || !ownsService()) throw new DrainTimeout();
    return gitOutput(cwd, ...args);
  }

  async function readHead(branch: string, drain?: Drain): Promise<string> {
    const sha = await (drain?.git ?? pollGit)(config.repoRoot, 'rev-parse', `refs/heads/${branch}`);
    if (!sha) throw new Error(`Could not resolve branch ${branch}`);
    return sha;
  }

  async function isAncestor(ancestor: string, descendant: string, drain?: Drain): Promise<boolean> {
    try {
      await (drain?.git ?? pollGit)(config.repoRoot, 'merge-base', '--is-ancestor', '--', ancestor, descendant);
      return true;
    } catch (err) {
      if ((err as { status?: number }).status === 1) return false;
      throw err;
    }
  }

  async function readTips(entry: WorkerEntry, drain?: Drain): Promise<WorkerTips> {
    return {
      workerSha: await readHead(entry.workerBranch, drain),
      leaderSha: await readHead(leaderBranchName, drain),
    };
  }

  async function tipsMatch(entry: WorkerEntry, tips: WorkerTips, drain?: Drain): Promise<boolean> {
    const current = await readTips(entry, drain);
    return current.workerSha === tips.workerSha && current.leaderSha === tips.leaderSha;
  }

  function observeTip(entry: WorkerEntry, workerSha: string): boolean {
    if (entry.lastObservedSha === workerSha) return false;
    entry.lastObservedSha = workerSha;
    entry.lastCheckedLeaderSha = undefined;
    persistState();
    return true;
  }

  async function isInheritedTip(entry: WorkerEntry, workerSha: string, drain?: Drain): Promise<boolean> {
    const inheritedSha = entry.rebaseBaseSha;
    if (!inheritedSha) return false;
    try {
      return await isAncestor(workerSha, inheritedSha, drain);
    } catch (err) {
      if (err instanceof DrainTimeout) throw err;
      if (!canProcess(entry, drain?.deadline)) throw new DrainTimeout();
      // A reset to a newly verified base can leave the previous rebase target unreachable.
      const args = ['cat-file', '--batch-check'];
      const input = inheritedSha + '\n';
      const object = drain
        ? await drain.run(config.repoRoot, args, input)
        : execFileSync('git', args, {
          cwd: config.repoRoot, input, encoding: 'utf-8', stdio: 'pipe', windowsHide: true,
        }).trim();
      if (object !== inheritedSha + ' missing') throw err;
      entry.rebaseBaseSha = undefined;
      if (entry.baseSha === inheritedSha) entry.baseSha = undefined;
      return false;
    }
  }

  async function workerStatus(
    entry: WorkerEntry,
    tips: WorkerTips,
    freshWorktreeBaseSha?: string,
    drain?: Drain,
  ): Promise<'integrated' | 'inherited' | 'eligible' | 'unknown'> {
    const { workerSha, leaderSha } = tips;
    if (await isAncestor(workerSha, leaderSha, drain)) {
      entry.baseSha = workerSha;
      entry.consecutiveFailures = 0;
      return 'integrated';
    }
    if (await isInheritedTip(entry, workerSha, drain)) return 'inherited';
    const baseSha = freshWorktreeBaseSha ?? entry.baseSha;
    if (baseSha && await isAncestor(baseSha, workerSha, drain) && await isAncestor(baseSha, leaderSha, drain)) {
      entry.baseSha = baseSha;
      return 'eligible';
    }
    return 'unknown';
  }

  async function fanOutRebase(triggeringWorker: string): Promise<void> {
    for (const other of workers.values()) {
      if (stopped || !ownsService()) return;
      if (other.workerName === triggeringWorker) continue;
      const wtPath = other.workerWorktreePath;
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

        const tips = await readTips(other);
        const status = await workerStatus(other, tips);
        if (status !== 'integrated' && status !== 'eligible') continue;
        await logEvent({ type: 'rebase_triggered', worker: other.workerName });

        if (!canProcess(other) || isHookPaused(wtPath) || rebaseStateDir(wtPath)) continue;
        await pauseHookViaSentinel(wtPath);
        pausedHere = true;
        if (!canProcess(other)) continue;
        await fetchLeaderBranch(wtPath, leaderBranchName);
        if (!await tipsMatch(other, tips) || !canProcess(other) || !isHookPaused(wtPath) || rebaseStateDir(wtPath)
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

        // Replace the pre-rebase base before yielding: shutdown may interrupt
        // verification after Git has already rewritten the worker. Drain must
        // revalidate this tentative target against both live tips, not approve
        // discarded leader commits through the older common ancestor.
        other.baseSha = tips.leaderSha;
        const rebased = await readTips(other);
        if (rebased.leaderSha === tips.leaderSha && await isAncestor(tips.leaderSha, rebased.workerSha)) {
          other.baseSha = tips.leaderSha;
          other.rebaseBaseSha = tips.leaderSha;
        } else {
          other.baseSha = undefined;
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

  async function processWorker(entry: WorkerEntry, drain?: Drain): Promise<PendingReason | undefined> {
    return mutex(async () => {
      const deadline = drain?.deadline;
      if (!canProcess(entry, deadline)) return 'drain-timeout';
      const git = drain?.git ?? pollGit;
      const wtPath = entry.workerWorktreePath;
      const rebaseDir = async () => rebaseStateIn(await git(wtPath, 'rev-parse', '--absolute-git-dir'));
      const onLeader = async () => await git(mergerPath, 'symbolic-ref', '--quiet', 'HEAD') === leaderRef;
      let workerSha: string;
      try {
        workerSha = await readHead(entry.workerBranch, drain);
      } catch (err) {
        if (err instanceof DrainTimeout) return 'drain-timeout';
        entry.consecutiveFailures += 1;
        await logEvent({
          type: 'commit_observed',
          worker: entry.workerName,
          reason: `rev_parse_failed:${err instanceof Error ? err.message : String(err)}`,
        });
        return 'worker-base-unknown';
      }

      const wasPaused = entry.rebase !== undefined || isHookPaused(wtPath);
      const idle = !drain && workerSha === entry.lastObservedSha && !wasPaused;
      if (idle && workerSha === entry.baseSha) return;
      try {
        const tips = { workerSha, leaderSha: await readHead(leaderBranchName, drain) };
        if (idle && tips.leaderSha === entry.lastCheckedLeaderSha) return;

        if (observeTip(entry, workerSha)) {
          await logEvent({ type: 'commit_observed', worker: entry.workerName, data: { sha: workerSha } });
          if (!canProcess(entry, deadline)) return 'drain-timeout';
          if (!await tipsMatch(entry, tips, drain)) return 'worker-base-unknown';
        }

        if (await rebaseDir()) {
          if (!entry.rebase) entry.baseSha = undefined;
          if (await isAncestor(workerSha, tips.leaderSha, drain) || await isInheritedTip(entry, workerSha, drain)) return;
          return 'rebase-in-progress';
        }
        if (wasPaused) {
          await handleRebaseResolution(entry, workerSha, drain);
          if (!canProcess(entry, deadline)) return 'drain-timeout';
          if (!await tipsMatch(entry, tips, drain)) return 'worker-base-unknown';
          if (isHookPaused(wtPath) || await rebaseDir()) return 'rebase-in-progress';
        }

        const status = await workerStatus(entry, tips, undefined, drain);
        if (status === 'integrated' || status === 'inherited' || (status === 'unknown' && !drain)) {
          entry.lastCheckedLeaderSha = tips.leaderSha;
          return status === 'unknown' ? 'worker-base-unknown' : undefined;
        }

        if (status === 'eligible') {
          await logEvent({ type: 'merge_attempted', worker: entry.workerName, data: { targetSha: workerSha } });
          if (!await tipsMatch(entry, tips, drain) || !await onLeader()) {
            return 'worker-base-unknown';
          }
        }
        if (!canProcess(entry, deadline)) return 'drain-timeout';

        // The conflict preview reads attributes from the merger worktree.
        if (status === 'eligible') {
          await git(mergerPath, 'reset', '--hard', leaderRef);
        } else {
          // Refresh the scratch index and files without writing the shared leader ref.
          await git(mergerPath, 'read-tree', '--reset', '-u', tips.leaderSha);
        }

        // Yield the mutex before the synchronous poll preview and fetch.
        if (!canProcess(entry, deadline)) return 'drain-timeout';

        // Check the same commits even for unknown work, so drain can hand off actual conflicts.
        const { conflicts, tree } = drain
          ? await previewDrainMerge(workerSha, tips.leaderSha, mergerPath, drain.git)
          : { conflicts: checkMergeConflicts(workerSha, tips.leaderSha, mergerPath), tree: undefined };
        if (conflicts.length > 0) {
          if (!await tipsMatch(entry, tips, drain)) return 'worker-base-unknown';
          if (status === 'eligible' && await rebaseDir()) return 'rebase-in-progress';
          const mergeBaseSha = await git(config.repoRoot, 'merge-base', '--', tips.leaderSha, workerSha);
          entry.lastCheckedLeaderSha = tips.leaderSha;
          await reportMergeConflict(entry, conflicts, mergeBaseSha || 'unknown');
          return drain && !await tipsMatch(entry, tips, drain) ? 'worker-base-unknown' : 'merge-conflict';
        }
        if (status === 'unknown') return 'worker-base-unknown';

        await fetchLeaderBranch(mergerPath, leaderBranchName, drain);
        if (drain) await drain.prepareCheckout(tips.leaderSha, tree, workerSha);
        if (await rebaseDir()) return 'rebase-in-progress';
        if (isHookPaused(wtPath) || !await tipsMatch(entry, tips, drain) || !await onLeader()) {
          return 'worker-base-unknown';
        }
        if (!canProcess(entry, deadline)) return 'drain-timeout';

        // Checkout can run a hook. Check the worker phase again at the actual merge.
        const result = drain
          ? await mergeWorkerBranchDuringDrain(entry.workerBranch, leaderBranchName, mergerPath, {
            ...tips,
            canMerge: async () => !await rebaseDir() && await onLeader()
              && !isHookPaused(wtPath) && canProcess(entry, deadline),
          }, drain.git)
          : mergeWorkerBranch(entry.workerBranch, leaderBranchName, mergerPath, {
            ...tips,
            canMerge: () => !isHookPaused(wtPath) && !rebaseStateDir(wtPath)
              && gitOutput(mergerPath, 'symbolic-ref', '--quiet', 'HEAD') === leaderRef
              && canProcess(entry),
          });
        if (!result) {
          if (!canProcess(entry, deadline)) return 'drain-timeout';
          return await rebaseDir() ? 'rebase-in-progress' : 'worker-base-unknown';
        }
        if (!result.success) {
          entry.lastCheckedLeaderSha = tips.leaderSha;
          const files = result.conflicts.length ? result.conflicts : ['(merge failed after clean check)'];
          await reportMergeConflict(entry, files, 'unknown');
          return drain && !await tipsMatch(entry, tips, drain) ? 'worker-base-unknown' : 'merge-conflict';
        }

        // A post-merge hook can undo the merge before Git returns.
        entry.baseSha = undefined;
        const mergedLeaderSha = await readHead(leaderBranchName, drain);
        if (!await isAncestor(workerSha, mergedLeaderSha, drain)) return 'worker-base-unknown';
        entry.baseSha = workerSha;
        entry.consecutiveFailures = 0;
        await logEvent({
          type: 'merge_succeeded',
          worker: entry.workerName,
          data: { mergeCommit: result.mergeCommit, targetSha: workerSha },
        });

        if (!canProcess(entry, deadline)) return 'drain-timeout';
        if (drain) {
          const current = await readTips(entry, drain);
          observeTip(entry, current.workerSha);
          if (!await isAncestor(current.workerSha, current.leaderSha, drain)) return 'worker-base-unknown';
          entry.baseSha = current.workerSha;
        } else {
          await fanOutRebase(entry.workerName);
        }
        return undefined;
      } catch (err) {
        if (err instanceof DrainTimeout) return 'drain-timeout';
        entry.consecutiveFailures += 1;
        await logEvent({
          type: drain ? 'git_error' : 'merge_conflict',
          worker: entry.workerName,
          reason: `git_check_failed:${err instanceof Error ? err.message : String(err)}`,
        });
        return drain ? 'git-error' : 'worker-base-unknown';
      }
    });
  }

  async function handleRebaseResolution(entry: WorkerEntry, workerSha: string, drain?: Drain): Promise<void> {
    const git = drain?.git ?? pollGit;
    const rebase = entry.rebase;
    if (rebase && workerSha !== rebase.originalSha) {
      entry.baseSha = undefined;
      try {
        if (rebase.onto && await isAncestor(rebase.onto, workerSha, drain)) {
          entry.baseSha = rebase.onto;
          entry.rebaseBaseSha = rebase.onto;
        }
      } catch (err) {
        if (err instanceof DrainTimeout) throw err;
        // An unverified tip can still resume cadence once Git leaves the rebase.
      }
    }
    entry.rebase = undefined;
    // Audit dirty files before cadence can include them in an auto-commit.
    try {
      const status = await git(entry.workerWorktreePath, 'status', '--porcelain');
      const dirtyFiles = status.split('\n').map((line) => line.trim().replace(/^\S+\s+/, '')).filter(Boolean);
      if (dirtyFiles.length > 0) {
        const audit = `## Auto-commit audit: the following files were modified during rebase pause and will be folded into the next auto-commit:\n${dirtyFiles.map((f) => `- \`${f}\``).join('\n')}`;
        await appendToInbox(config.teamName, entry.workerName, audit, config.cwd).catch(() => undefined);
      }
    } catch (err) {
      if (err instanceof DrainTimeout) throw err;
      // Status failed. Resume cadence if Git confirms there is no active rebase.
    }
    if (!canProcess(entry, drain?.deadline)) return;
    const gitDir = await git(entry.workerWorktreePath, 'rev-parse', '--absolute-git-dir');
    if (rebaseStateIn(gitDir) || !canProcess(entry, drain?.deadline)) return;
    await resumeHookViaSentinel(entry.workerWorktreePath);
    await logEvent({ type: 'rebase_resolved', worker: entry.workerName });
  }

  async function runPollOnce(): Promise<void> {
    if (stopped || polling || !ownsService()) return;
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
  let pollTickCount = 0;
  const interval = setInterval(() => {
    pollTickCount += 1;
    void runPollOnce().catch(() => {
      // Errors bubble up here as a defence; per-worker failures already
      // emit events and bump consecutiveFailures inside pollOnce().
    });
  }, pollIntervalMs);
  // Don't keep the event loop alive on its own.
  if (typeof interval.unref === 'function') interval.unref();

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
        entry.lastObservedSha = await readHead(workerBranch);
        if (!stopped && ownsService() && !rebaseStateDir(workerWorktreePath)) {
          const leaderSha = await readHead(leaderBranchName);
          const status = await workerStatus(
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
      if (stopped || !ownsService() || workers.has(workerName)) return;
      workers.set(workerName, entry);
      persistState();
    },

    async unregisterWorker(workerName: string): Promise<void> {
      if (!ownsService()) return;
      if (workers.delete(workerName)) persistState();
    },

    async pollOnce(): Promise<void> {
      await runPollOnce();
    },

    async drainAndStop(): Promise<{ unmerged: Array<{ workerName: string; reason: string }> }> {
      if (!ownsService()) return { unmerged: [] };
      stopped = true;
      clearInterval(interval);

      const deadline = Date.now() + drainTimeoutMs;
      const unmerged: Array<{ workerName: string; reason: string }> = [];
      const drain = createDrainGit(deadline, mergerPath, leaderRef);
      try {
        for (const entry of workers.values()) {
          if (!isCurrentWorker(entry)) continue;
          const reason = Date.now() >= deadline ? 'drain-timeout'
            : await Promise.race([processWorker(entry, drain), drain.timeout]);
          if (reason && isCurrentWorker(entry)) unmerged.push({ workerName: entry.workerName, reason });
        }
      } finally {
        await drain.dispose();
      }

      // Audit any unmerged drain residue.
      if (unmerged.length > 0 && ownsService()) {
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
