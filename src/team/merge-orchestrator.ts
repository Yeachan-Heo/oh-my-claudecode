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
//   - Persist last-observed SHAs atomically so we can resume across restarts.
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
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, appendFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { atomicWriteJson, ensureDirWithMode, validateResolvedPath } from './fs-utils.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { isRuntimeV2Enabled } from './runtime-flags.js';
import { sanitizeName } from './tmux-session.js';
import { listTeamWorktrees, getWorktreePath, getBranchName, getWorkerWorktreeBaseCommit, commitExists } from './git-worktree.js';
import { checkMergeConflicts, mergeWorkerBranch, validateBranchName, configureHarnessMergeAttributes } from './merge-coordinator.js';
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
  /** Seed the observed SHA and reconcile it with the leader branch. */
  registerWorker(workerName: string): Promise<void>;
  /** Stop tracking a worker. Idempotent. */
  unregisterWorker(workerName: string): Promise<void>;
  /**
   * Run a final merge sweep for every worker whose lastSha is newer than what
   * has been merged, then stop polling. Bounded by drainTimeoutMs.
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
  /** Known leader bases retained for each worker. */
  inheritedShas?: Record<string, string | string[]>;
  service?: { generation: number; attemptId: string };
}

const liveServiceOwners = new Map<string, { generation: number; attemptId: string }>();

interface WorkerEntry {
  workerName: string;
  workerBranch: string;
  workerWorktreePath: string;
  /** Starting commit recorded when the named worktree was created. */
  baseCommit?: string;
  /** Most-recent SHA we've observed at refs/heads/{branch}. */
  lastObservedSha: string;
  /** Worker SHA known to be in the leader branch (used by drain to find unmerged work). */
  lastMergedSha: string;
  /** Changed-tip polls still processing this worker. */
  observationsInFlight: number;
  /** Backoff multiplier used to slow polling for chronically-failing workers. */
  consecutiveFailures: number;
}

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
  | 'merge_conflict'
  | 'rebase_triggered'
  | 'rebase_skipped_in_progress'
  | 'rebase_succeeded'
  | 'rebase_conflict'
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

function gitRevParseHead(repoRoot: string, branch: string): string {
  return execFileSync('git', ['rev-parse', `refs/heads/${branch}`], {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  }).trim();
}

function gitPath(worktreePath: string, gitPathName: string): string {
  try {
    const resolved = execFileSync('git', ['rev-parse', '--git-path', gitPathName], {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    }).trim();
    if (resolved) return resolved;
  } catch {
    // Fall through to the legacy in-worktree .git directory path. This keeps
    // unit tests and non-git placeholder worktrees safe while real git
    // worktrees use Git's own gitdir-aware resolution above.
  }
  return join(worktreePath, '.git', gitPathName);
}

function rebaseStateDir(worktreePath: string): string | undefined {
  const mergeDir = resolve(worktreePath, gitPath(worktreePath, 'rebase-merge'));
  if (existsSync(mergeDir)) return mergeDir;
  const applyDir = resolve(worktreePath, gitPath(worktreePath, 'rebase-apply'));
  // git am also uses rebase-apply and only creates the applying marker.
  return existsSync(join(applyDir, 'rebasing')) ? applyDir : undefined;
}

function isRebaseInProgress(worktreePath: string): boolean {
  return rebaseStateDir(worktreePath) !== undefined;
}

function isWorktreeRegistered(repoRoot: string, wtPath: string): boolean {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) {
        if (line.slice('worktree '.length).trim() === wtPath) return true;
      }
    }
  } catch {
    // best-effort
  }
  return false;
}

function ensureMergerWorktree(repoRoot: string, mergerPath: string, leaderBranch: string): void {
  ensureDirWithMode(dirname(mergerPath));
  if (existsSync(mergerPath) && isWorktreeRegistered(repoRoot, mergerPath)) {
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

function preflightMergerWorktree(mergerPath: string, leaderBranch: string): void {
  // Best-effort fetch (ignore failures — offline OK).
  try {
    execFileSync('git', ['fetch', '--no-tags', 'origin', leaderBranch], {
      cwd: mergerPath,
      stdio: 'pipe',
      windowsHide: true,
    });
  } catch {
    // ignore
  }
  execFileSync('git', ['reset', '--hard', leaderBranch], {
    cwd: mergerPath,
    stdio: 'pipe',
    windowsHide: true,
  });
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
  ensureMergerWorktree(config.repoRoot, mergerPath, config.leaderBranch);
  await ensureLeaderInbox(config.teamName, config.cwd);

  // Stop harness overlay files (AGENTS.md, .claude/**) from blocking the
  // auto-merge/auto-rebase fan-out on infrastructure unrelated to the task.
  // Applies across the merger worktree and every worker worktree because they
  // share the common git dir (#3224).
  configureHarnessMergeAttributes(config.repoRoot);

  // Hydrate from persisted state if present (M6).
  const persistedPath = persistedStatePath(config.repoRoot, config.teamName);
  let persisted: PersistedState = { lastShas: {} };
  if (existsSync(persistedPath)) {
    try {
      persisted = JSON.parse(readFileSync(persistedPath, 'utf-8')) as PersistedState;
    } catch {
      persisted = { lastShas: {} };
    }
  }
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
  const inheritedShas = new Map(Object.entries(persisted.inheritedShas ?? {}));
  const pausedWorkers = new Set<string>(); // workers mid-rebase (cadence paused)
  const mutex = createMutex();
  let stopped = false;

  function persistState(): void {
    const payload: PersistedState = {
      lastShas: Object.fromEntries(
        Array.from(workers.values()).map((w) => [w.workerName, w.lastObservedSha]),
      ),
      ...(inheritedShas.size > 0 ? { inheritedShas: Object.fromEntries(inheritedShas) } : {}),
      ...(service ? { service } : {}),
    };
    atomicWriteJson(persistedPath, payload);
  }

  function isAncestor(ancestor: string, descendant: string): boolean {
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', '--', ancestor, descendant], {
        cwd: config.repoRoot,
        stdio: 'pipe',
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  }

  function inheritedBasesFor(workerName: string): readonly string[] {
    const saved = inheritedShas.get(workerName);
    return typeof saved === 'string' ? [saved] : saved ?? [];
  }

  function hasUsableWorkerBase(entry: WorkerEntry, tip = `refs/heads/${entry.workerBranch}`): boolean {
    const inheritedBases = inheritedBasesFor(entry.workerName);
    const bases = entry.baseCommit ? [entry.baseCommit, ...inheritedBases] : inheritedBases;
    if (bases.length === 0) return false;
    if (bases.every((base) => commitExists(config.repoRoot, base))) return true;
    // An older creation base does not prove provenance past a missing inherited base.
    return inheritedBases.some((base) => isAncestor(base, tip));
  }

  function isWorkerBaseline(sha: string, baseCommit: string | undefined, inheritedBases: readonly string[]): boolean {
    if (!sha) return false;
    return sha === baseCommit || inheritedBases.includes(sha)
      || inheritedBases.some((base) => isAncestor(sha, base))
      || (baseCommit !== undefined && isAncestor(sha, baseCommit));
  }

  function rememberInheritedBase(entry: WorkerEntry, sha: string, exactLiveTip = false): boolean {
    const inheritedBases = inheritedBasesFor(entry.workerName);
    // Exact leader reachability can replace proof lost to garbage collection.
    if (isWorkerBaseline(sha, entry.baseCommit, inheritedBases)
        && (!exactLiveTip || hasUsableWorkerBase(entry, sha))) return false;
    // Keep earlier evidence unless the new base already covers it.
    const retained = inheritedBases.filter((base) => !isAncestor(base, sha));
    inheritedShas.set(entry.workerName, retained.length > 0 ? [...retained, sha] : sha);
    return true;
  }

  function recordIntegratedWorkerBase(entry: WorkerEntry, liveSha: string): boolean {
    if (!liveSha || !ownsService() || workers.get(entry.workerName) !== entry) return false;
    if (!isAncestor(liveSha, leaderRef)) return false;
    entry.lastObservedSha = liveSha;
    entry.lastMergedSha = liveSha;
    entry.consecutiveFailures = 0;
    rememberInheritedBase(entry, liveSha, true);
    try {
      persistState();
    } catch {
      // Best-effort persistence.
    }
    return true;
  }

  function recordInheritedBase(entry: WorkerEntry, startedWithUsableBase = false): void {
    if (!ownsService() || workers.get(entry.workerName) !== entry) return;
    try {
      const workerSha = gitRevParseHead(config.repoRoot, entry.workerBranch);
      if (!workerSha) return;
      if (!startedWithUsableBase && !hasUsableWorkerBase(entry, workerSha)) {
        recordIntegratedWorkerBase(entry, workerSha);
        return;
      }
      const sharedSha = execFileSync('git', ['merge-base', '--', workerSha, leaderRef], {
        cwd: config.repoRoot,
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true,
      }).trim();
      const baseAdded = rememberInheritedBase(entry, sharedSha);

      if (workerSha === sharedSha) {
        entry.lastObservedSha = workerSha;
        entry.lastMergedSha = workerSha;
      } else if (!baseAdded) {
        return;
      }
      persistState();
    } catch {
      // A failed ref read or checkpoint write must not hold cadence paused.
    }
  }

  async function fanOutRebase(triggeringWorker: string): Promise<void> {
    for (const other of workers.values()) {
      if (other.workerName === triggeringWorker || !hasUsableWorkerBase(other)) continue;
      const wtPath = other.workerWorktreePath;

      // M1: existing rebase short-circuit.
      if (isRebaseInProgress(wtPath)) {
        await appendEvent(config.repoRoot, config.teamName, {
          type: 'rebase_skipped_in_progress',
          worker: other.workerName,
          reason: 'rebase-already-in-progress',
        });
        continue;
      }

      await appendEvent(config.repoRoot, config.teamName, {
        type: 'rebase_triggered',
        worker: other.workerName,
      });

      // Pause cadence before touching the worktree.
      await pauseHookViaSentinel(wtPath);
      pausedWorkers.add(other.workerName);

      // Best-effort fetch.
      try {
        execFileSync('git', ['fetch', '--no-tags', 'origin', config.leaderBranch], {
          cwd: wtPath,
          stdio: 'pipe',
          windowsHide: true,
        });
      } catch {
        // offline OK
      }

      let baseSha = 'unknown';
      try {
        baseSha = gitRevParseHead(config.repoRoot, leaderBranchName);
      } catch {
        // Git still validates the upstream when the rebase runs.
      }

      try {
        execFileSync('git', ['rebase', config.leaderBranch], {
          cwd: wtPath,
          stdio: 'pipe',
          windowsHide: true,
        });
        recordInheritedBase(other, true);
        await resumeHookViaSentinel(wtPath);
        pausedWorkers.delete(other.workerName);
        await appendEvent(config.repoRoot, config.teamName, {
          type: 'rebase_succeeded',
          worker: other.workerName,
        });
      } catch {
        // Conflict — leave worktree mid-rebase, parse UU files, deliver mailbox.
        try {
          const stateDir = rebaseStateDir(wtPath);
          const onto = stateDir && readFileSync(join(stateDir, 'onto'), 'utf-8').trim();
          // A different rebase may have started since the earlier worktree check.
          if (onto && (onto === baseSha || isAncestor(onto, leaderRef))) {
            baseSha = onto;
            if (ownsService() && workers.get(other.workerName) === other && rememberInheritedBase(other, onto)) {
              persistState();
            }
          }
        } catch {
          // A rebase can fail before writing its target. Checkpointing is best effort.
        }

        let conflictingFiles: string[] = [];
        try {
          const status = execFileSync('git', ['status', '--porcelain'], {
            cwd: wtPath,
            encoding: 'utf-8',
            stdio: 'pipe',
            windowsHide: true,
          });
          conflictingFiles = parseUUFiles(status);
        } catch {
          conflictingFiles = ['(rebase status unavailable)'];
        }

        const message = formatRebaseConflictForWorker({
          workerName: other.workerName,
          workerBranch: other.workerBranch,
          leaderBranch: config.leaderBranch,
          conflictingFiles,
          baseSha,
          worktreePath: wtPath,
          observedAt: Date.now(),
        });
        try {
          await appendToInbox(config.teamName, other.workerName, message, config.cwd);
        } catch {
          // best-effort — don't crash poller on inbox write failure
        }

        await appendEvent(config.repoRoot, config.teamName, {
          type: 'rebase_conflict',
          worker: other.workerName,
          data: { conflictingFiles },
        });
        // Cadence stays paused. The rebase resolution watcher resumes on
        // git rebase state removal (M4 audit, then resume).
      }
    }
  }

  async function attemptMergeForWorker(entry: WorkerEntry): Promise<'worker-base-unknown' | void> {
    return mutex(async () => {
      // Snapshot the SHA at the time the lock is taken — this is the merge target.
      const targetSha = entry.lastObservedSha;
      // A manually advanced worker can already be part of the leader's history.
      try {
        const liveSha = gitRevParseHead(config.repoRoot, entry.workerBranch);
        if (liveSha === targetSha && recordIntegratedWorkerBase(entry, liveSha)) return;
      } catch {
        // A missing worker ref cannot establish a baseline.
      }
      if (!hasUsableWorkerBase(entry)) return 'worker-base-unknown';

      await appendEvent(config.repoRoot, config.teamName, {
        type: 'merge_attempted',
        worker: entry.workerName,
        data: { targetSha },
      });

      try {
        preflightMergerWorktree(mergerPath, config.leaderBranch);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        entry.consecutiveFailures += 1;
        await appendEvent(config.repoRoot, config.teamName, {
          type: 'merge_conflict',
          worker: entry.workerName,
          reason: `preflight_failed:${reason}`,
        });
        return;
      }

      const conflicts = checkMergeConflicts(
        entry.workerBranch,
        config.leaderBranch,
        mergerPath,
      );

      if (conflicts.length > 0) {
        // Deliver merge-conflict mailbox to leader.
        let mergeBaseSha = 'unknown';
        try {
          mergeBaseSha = execFileSync(
            'git',
            ['merge-base', config.leaderBranch, entry.workerBranch],
            { cwd: mergerPath, encoding: 'utf-8', stdio: 'pipe', windowsHide: true },
          ).trim();
        } catch {
          // best-effort
        }

        const message = formatMergeConflictForLeader({
          workerName: entry.workerName,
          workerBranch: entry.workerBranch,
          leaderBranch: config.leaderBranch,
          conflictingFiles: conflicts,
          mergeBaseSha,
          observedAt: Date.now(),
        });
        try {
          await appendToLeaderInbox(config.teamName, message, config.cwd);
        } catch {
          // best-effort
        }
        await appendEvent(config.repoRoot, config.teamName, {
          type: 'merge_conflict',
          worker: entry.workerName,
          data: { conflictingFiles: conflicts, mergeBaseSha },
        });
        entry.consecutiveFailures += 1;
        return;
      }

      // Clean — execute the merge in the merger worktree.
      const result = mergeWorkerBranch(
        entry.workerBranch,
        config.leaderBranch,
        mergerPath,
      );

      if (!result.success) {
        // Race: conflict-detection passed but the actual merge failed (e.g. a new
        // commit landed). Fall back to the conflict-mailbox path.
        const message = formatMergeConflictForLeader({
          workerName: entry.workerName,
          workerBranch: entry.workerBranch,
          leaderBranch: config.leaderBranch,
          conflictingFiles: result.conflicts.length > 0 ? result.conflicts : ['(merge failed after clean check)'],
          mergeBaseSha: 'unknown',
          observedAt: Date.now(),
        });
        try {
          await appendToLeaderInbox(config.teamName, message, config.cwd);
        } catch {
          // best-effort
        }
        await appendEvent(config.repoRoot, config.teamName, {
          type: 'merge_conflict',
          worker: entry.workerName,
          data: { conflictingFiles: result.conflicts },
        });
        entry.consecutiveFailures += 1;
        return;
      }

      entry.lastMergedSha = targetSha;
      entry.consecutiveFailures = 0;
      await appendEvent(config.repoRoot, config.teamName, {
        type: 'merge_succeeded',
        worker: entry.workerName,
        data: { mergeCommit: result.mergeCommit, targetSha },
      });

      // Clean merge → fan out rebase to other workers.
      // Skip fan-out after `stopped` is set so a final drain merge cannot race
      // with `cleanupTeamWorktrees` reaching into other workers' worktrees.
      if (stopped) return;
      await fanOutRebase(entry.workerName);
    });
  }

  async function runPollOnce(): Promise<void> {
    if (stopped || !ownsService()) return;
    for (const entry of workers.values()) {
      // Apply per-worker exponential backoff: skip ticks based on consecutiveFailures.
      // Cap so we never fully starve a worker.
      const skipModulo = Math.min(30, Math.pow(2, entry.consecutiveFailures));
      if (skipModulo > 1 && pollTickCount % skipModulo !== 0) {
        continue;
      }

      // Rebase resolution check (M4): if the worker is paused and the
      // git rebase state has gone away, audit & resume.
      if (pausedWorkers.has(entry.workerName)) {
        if (!isRebaseInProgress(entry.workerWorktreePath)) {
          await handleRebaseResolution(entry);
          // Fall through — also check for new commits.
        } else {
          // Still mid-rebase; don't try to merge this worker's branch yet.
          continue;
        }
      }

      let currentSha: string;
      try {
        currentSha = gitRevParseHead(config.repoRoot, entry.workerBranch);
      } catch (err) {
        entry.consecutiveFailures += 1;
        const reason = err instanceof Error ? err.message : String(err);
        await appendEvent(config.repoRoot, config.teamName, {
          type: 'commit_observed',
          worker: entry.workerName,
          reason: `rev_parse_failed:${reason}`,
        });
        continue;
      }

      if (currentSha && currentSha !== entry.lastObservedSha) {
        // SHA advanced → record + persist + try to merge.
        entry.lastObservedSha = currentSha;
        entry.observationsInFlight += 1;
        try {
          try {
            persistState();
          } catch {
            // best-effort persistence
          }
          await appendEvent(config.repoRoot, config.teamName, {
            type: 'commit_observed',
            worker: entry.workerName,
            data: { sha: currentSha },
          });
          try {
            await attemptMergeForWorker(entry);
          } catch (err) {
            entry.consecutiveFailures += 1;
            const reason = err instanceof Error ? err.message : String(err);
            await appendEvent(config.repoRoot, config.teamName, {
              type: 'merge_conflict',
              worker: entry.workerName,
              reason: `merge_threw:${reason}`,
            });
          }
        } finally {
          entry.observationsInFlight -= 1;
        }
      } else if (currentSha && currentSha !== entry.lastMergedSha && entry.observationsInFlight === 0) {
        // A manual merge can establish a baseline for an unresolved worker tip.
        recordIntegratedWorkerBase(entry, currentSha);
      }
    }
  }

  async function handleRebaseResolution(entry: WorkerEntry): Promise<void> {
    recordInheritedBase(entry);
    pausedWorkers.delete(entry.workerName);
    // M4: dirty-tree audit before resuming cadence.
    try {
      const status = execFileSync('git', ['status', '--porcelain'], {
        cwd: entry.workerWorktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true,
      }).trim();
      if (status.length > 0) {
        const dirtyFiles = status
          .split('\n')
          .map((l) => l.trim().replace(/^\S+\s+/, ''))
          .filter((s) => s.length > 0);
        const audit = `## Auto-commit audit: the following files were modified during rebase pause and will be folded into the next auto-commit:\n${dirtyFiles.map((f) => `- \`${f}\``).join('\n')}`;
        try {
          await appendToInbox(config.teamName, entry.workerName, audit, config.cwd);
        } catch {
          // best-effort
        }
      }
    } catch {
      // status failed — proceed without audit
    }
    await resumeHookViaSentinel(entry.workerWorktreePath);
    await appendEvent(config.repoRoot, config.teamName, {
      type: 'rebase_resolved',
      worker: entry.workerName,
    });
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
    async registerWorker(workerName: string): Promise<void> {
      if (!ownsService()) return;
      if (workers.has(workerName)) return;
      const workerBranch = getBranchName(config.teamName, workerName);
      // Defence-in-depth: reject worker branch names that could be misread as
      // flags by git (e.g. `--upload-pack=foo`). `getBranchName` is supposed to
      // produce safe names, but we re-validate here so any future change to
      // the naming scheme can't accidentally bypass this guard.
      validateBranchName(workerBranch);
      const wtPath = getWorktreePath(config.repoRoot, config.teamName, workerName);
      const baseCommit = getWorkerWorktreeBaseCommit(config.teamName, config.repoRoot, workerName, workerBranch);
      const inheritedBases = inheritedBasesFor(workerName);
      const savedSha = persisted.lastShas[workerName] ?? '';
      let liveSha = '';
      try {
        liveSha = gitRevParseHead(config.repoRoot, workerBranch);
      } catch {
        // Fall back to the saved observation if the branch is unavailable.
      }
      const headSha = liveSha || savedSha;
      // The live tip can already be integrated when the state file is stale.
      const mergedSha = (liveSha || baseCommit || inheritedBases.length > 0) && headSha && isAncestor(headSha, leaderRef)
        ? headSha : '';
      const entry: WorkerEntry = {
        workerName,
        workerBranch,
        workerWorktreePath: wtPath,
        baseCommit,
        // Observe a rewind within known leader history directly.
        lastObservedSha: mergedSha || (isWorkerBaseline(headSha, baseCommit, inheritedBases)
          ? headSha : savedSha || headSha),
        lastMergedSha: mergedSha,
        observationsInFlight: 0,
        consecutiveFailures: 0,
      };
      workers.set(workerName, entry);
      if (isHookPaused(wtPath)) pausedWorkers.add(workerName);
      if (mergedSha && mergedSha === liveSha) rememberInheritedBase(entry, mergedSha, true);
      try {
        persistState();
      } catch {
        // best-effort
      }
    },

    async unregisterWorker(workerName: string): Promise<void> {
      if (!ownsService()) return;
      // Keep inherited bases for workers that may reuse their worktrees.
      workers.delete(workerName);
      pausedWorkers.delete(workerName);
      try {
        persistState();
      } catch {
        // best-effort
      }
    },

    async pollOnce(): Promise<void> {
      await runPollOnce();
    },

    async drainAndStop(): Promise<{ unmerged: Array<{ workerName: string; reason: string }> }> {
      if (!ownsService()) return { unmerged: [] };
      stopped = true;
      clearInterval(interval);

      const start = Date.now();
      const unmerged: Array<{ workerName: string; reason: string }> = [];
      const workersAtBase = new Set<WorkerEntry>();
      // The final worker commit can land between poll ticks. Refresh branch
      // heads before choosing drain candidates so shutdown does not silently
      // skip work that the periodic poller has not observed yet.
      for (const entry of workers.values()) {
        const wasPaused = pausedWorkers.has(entry.workerName);
        const paused = wasPaused && isRebaseInProgress(entry.workerWorktreePath);
        if (wasPaused && !paused) recordInheritedBase(entry);
        const inheritedBases = inheritedBasesFor(entry.workerName);
        const pending = entry.lastObservedSha && entry.lastObservedSha !== entry.lastMergedSha;
        // A paused worker keeps its observation. Read its named ref only to
        // confirm whether it still belongs to the creation or inherited history.
        if (paused && (!pending || (!entry.baseCommit && inheritedBases.length === 0))) {
          continue;
        }
        try {
          const currentSha = gitRevParseHead(config.repoRoot, entry.workerBranch);
          if (isWorkerBaseline(currentSha, entry.baseCommit, inheritedBases)) workersAtBase.add(entry);
          if (paused) continue;
          if (currentSha && currentSha !== entry.lastObservedSha) {
            entry.lastObservedSha = currentSha;
            try {
              persistState();
            } catch {
              // best-effort persistence
            }
            try {
              await appendEvent(config.repoRoot, config.teamName, {
                type: 'commit_observed',
                worker: entry.workerName,
                data: { sha: currentSha },
              });
            } catch {
              // best-effort event logging
            }
          }
        } catch (err) {
          if (paused) continue;
          entry.consecutiveFailures += 1;
          const reason = err instanceof Error ? err.message : String(err);
          try {
            await appendEvent(config.repoRoot, config.teamName, {
              type: 'commit_observed',
              worker: entry.workerName,
              reason: `rev_parse_failed:${reason}`,
            });
          } catch {
            // best-effort event logging
          }
        }
      }

      const candidates = Array.from(workers.values()).filter(
        (w) => w.lastObservedSha && w.lastObservedSha !== w.lastMergedSha && !workersAtBase.has(w),
      );

      for (const entry of candidates) {
        const remaining = drainTimeoutMs - (Date.now() - start);
        if (remaining <= 0) {
          unmerged.push({ workerName: entry.workerName, reason: 'drain-timeout' });
          continue;
        }
        const reason = await Promise.race([
          attemptMergeForWorker(entry).catch(() => 'drain-timeout' as const),
          new Promise<'drain-timeout'>((resolve) => {
            const t = setTimeout(() => resolve('drain-timeout'), remaining);
            if (typeof t.unref === 'function') t.unref();
          }),
        ]);
        if (reason || entry.lastMergedSha !== entry.lastObservedSha) {
          unmerged.push({
            workerName: entry.workerName,
            reason: reason ?? 'merge-conflict',
          });
        }
      }

      // Audit any unmerged drain residue.
      if (unmerged.length > 0) {
        try {
          process.stderr.write(
            `[team/merge-orchestrator] WARNING: auto-merge left worker commits unmerged at shutdown: ${unmerged.map((u) => `${u.workerName}:${u.reason}`).join(', ')}\n`,
          );
        } catch {
          // best-effort warning
        }
        const auditPath = teardownAuditPath(config.repoRoot, config.teamName);
        await mkdir(dirname(auditPath), { recursive: true });
        for (const u of unmerged) {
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
        try {
          await appendToLeaderInbox(config.teamName, message, config.cwd);
        } catch {
          // best-effort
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
      const persisted = JSON.parse(readFileSync(persistedPath, 'utf-8')) as PersistedState;
      persistedShasLoaded = Object.keys(persisted.lastShas ?? {}).length;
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
    if (!isRebaseInProgress(entry.path)) continue;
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
