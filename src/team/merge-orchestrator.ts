// src/team/merge-orchestrator.ts
//
// Auto-merge / auto-rebase orchestrator for v2 team runtime.
//
// Responsibilities:
//   - Watch each registered worker branch HEAD (commit watcher).
//   - On observed SHA change: drive auto-merge from a dedicated "merger" worktree
//     and fast-forward the leader worktree under the same mutex.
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
import { getOmcRoot } from '../lib/worktree-paths.js';
import { safeRealpath } from '../lib/safe-realpath.js';
import { isRuntimeV2Enabled } from './runtime-flags.js';
import { sanitizeName } from './tmux-session.js';
import { listTeamWorktrees, getWorktreePath, getBranchName } from './git-worktree.js';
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
  consecutiveFailures: number;
  publicationBlocker?: string;
}

type PendingPublication = WorkerTips & { candidate: string; receiverBases?: Record<string, string> };

interface WorkerTips {
  workerSha: string;
  leaderSha: string;
}

type PendingReason = 'publication-blocked' | 'worker-base-unknown' | 'rebase-in-progress' | 'merge-conflict' | 'drain-timeout';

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
  | 'publication_blocked'
  | 'merge_attempted'
  | 'merge_succeeded'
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

// Detached HEAD skips onbranch includes. Share only merge-related settings
// in Git's config order, leaving credentials and worktree routing local.
function leaderMergeConfig(repoRoot: string): string[] {
  try {
    return gitOutput(repoRoot, 'config', '--null', '--get-regexp',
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

function ensureMergerWorktree(repoRoot: string, mergerPath: string, leaderBranch: string): void {
  ensureDirWithMode(dirname(mergerPath));
  if (existsSync(mergerPath) && isWorktreeRegistered(repoRoot, mergerPath)) return;
  const conversions = conversionArgs(leaderMergeConfig(repoRoot));
  gitOutput(repoRoot, ...conversions, 'worktree', 'add', '--force', '--detach', mergerPath, `refs/heads/${leaderBranch}`);
}

function leaderBlocker(repoRoot: string, leaderBranch: string): string | undefined {
  const gitDir = gitOutput(repoRoot, 'rev-parse', '--absolute-git-dir');
  const operation = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START',
    'rebase-merge', 'rebase-apply', 'sequencer'].find(marker => existsSync(join(gitDir, marker)));
  if (operation) return `Finish the Git operation indicated by ${operation}.`;
  if (gitOutput(repoRoot, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=no')) {
    return 'Commit or set aside your tracked changes.';
  }
  if (gitOutput(repoRoot, 'branch', '--show-current') !== leaderBranch) return `Switch back to ${leaderBranch}.`;
}

function fastForwardLeader(repoRoot: string, branch: string, base: string, candidate: string): void {
  const lock = gitOutput(repoRoot, 'rev-parse', '--path-format=absolute', '--git-path', `refs/heads/${branch}.lock`);
  if (existsSync(lock)) throw new Error(`Leader ref is locked: ${lock}`);
  try {
    gitOutput(repoRoot, 'merge', '--ff-only', '--no-verify-signatures', '--no-autostash', '--no-overwrite-ignore', candidate);
  } catch (err) {
    // Git can write the candidate before locking the ref. Undo only that exact
    // checkout, using a two-tree merge so Git still protects concurrent edits.
    try {
      gitOutput(repoRoot, 'diff', '--cached', '--quiet', candidate, '--');
      gitOutput(repoRoot, 'diff', '--quiet', '--');
      if (gitOutput(repoRoot, 'branch', '--show-current') === branch && gitOutput(repoRoot, 'rev-parse', 'HEAD') === base) {
        gitOutput(repoRoot, 'read-tree', '-m', '-u', candidate, base);
      }
    } catch {
      // A mismatch or refused rollback leaves the original publication error actionable.
    }
    throw err;
  }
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
  // Registration writes state one worker at a time. Keep pending publications
  // independently so registering a receiver first cannot erase the sender.
  const pendingFanOut = new Map<string, PendingPublication>();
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
    } catch {
      // Missing or unreadable state cannot establish a pending publication.
    }
  }
  const mutex = createMutex();
  let stopped = false;
  let polling = false;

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

  async function fanOutRebase(triggeringWorker: string, receiverBases?: Record<string, string>): Promise<void> {
    for (const other of workers.values()) {
      if (stopped || !ownsService()) return;
      if (other.workerName === triggeringWorker) continue;
      const savedBase = receiverBases?.[other.workerName];
      if (receiverBases && !savedBase) continue;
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
          if (receiverBases) delete receiverBases[other.workerName];
          continue;
        }

        other.baseSha = undefined;
        const rebased = readTips(other);
        if (rebased.leaderSha === tips.leaderSha && isAncestor(tips.leaderSha, rebased.workerSha)) {
          other.baseSha = tips.leaderSha;
          other.rebaseBaseSha = tips.leaderSha;
          if (receiverBases) delete receiverBases[other.workerName];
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

  async function processWorker(entry: WorkerEntry, deadline?: number): Promise<PendingReason | undefined> {
    return mutex(async () => {
      if (!canProcess(entry, deadline)) return 'drain-timeout';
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
          if (gitOutput(config.repoRoot, 'branch', '--show-current') !== leaderBranchName) return 'publication-blocked';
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

        if (rebaseStateDir(wtPath)) {
          if (!entry.rebase) entry.baseSha = undefined;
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
          const blocker = leaderBlocker(config.repoRoot, leaderBranchName);
          if (blocker) return reportBlocked(entry, blocker);
          await logEvent({ type: 'merge_attempted', worker: entry.workerName, data: { targetSha: workerSha } });
          if (!tipsMatch(entry, tips)) {
            return 'worker-base-unknown';
          }
        }
        if (!canProcess(entry, deadline)) return 'drain-timeout';

        // The conflict preview reads attributes from the merger worktree.
        const mergeConfig = leaderMergeConfig(config.repoRoot);
        const conversions = conversionArgs(mergeConfig);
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
        if (isHookPaused(wtPath) || !tipsMatch(entry, tips)) {
          return 'worker-base-unknown';
        }
        if (!canProcess(entry, deadline)) return 'drain-timeout';

        // Checkout can run a hook. Check the worker phase again at the actual merge.
        const result = mergeWorkerBranch(entry.workerBranch, leaderBranchName, mergerPath, {
          ...tips,
          mergeOptions: gitOutput(config.repoRoot, 'config', '--default', '', '--get', `branch.${leaderBranchName}.mergeOptions`),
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
          const blocker = leaderBlocker(config.repoRoot, leaderBranchName);
          if (blocker) return reportBlocked(entry, blocker);
          if (!tipsMatch(entry, tips)) {
            await logEvent({ type: 'publication_blocked', worker: entry.workerName, reason: 'Leader or worker tip changed.' });
            return 'worker-base-unknown';
          }
          if (rebaseStateDir(wtPath) || isHookPaused(wtPath)) return 'rebase-in-progress';
          if (!canProcess(entry, deadline)) return 'drain-timeout';
          fastForwardLeader(config.repoRoot, leaderBranchName, tips.leaderSha, candidate);
        } catch (err) {
          const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
          return reportBlocked(entry, stderr || (err instanceof Error ? err.message : String(err)));
        }

        // A leader post-merge hook can undo publication before Git returns.
        entry.baseSha = undefined;
        const branch = gitOutput(config.repoRoot, 'branch', '--show-current');
        if (branch !== leaderBranchName) {
          if (!draining) {
            const receiverBases: Record<string, string> = {};
            for (const other of workers.values()) {
              if (other !== entry && other.baseSha) receiverBases[other.workerName] = other.baseSha;
            }
            pendingFanOut.set(entry.workerName, { ...tips, candidate, receiverBases });
            persistState();
          }
          const head = gitOutput(config.repoRoot, 'rev-parse', 'HEAD');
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
        entry.lastObservedSha = gitRevParseHead(config.repoRoot, workerBranch);
        if (!rebaseStateDir(workerWorktreePath)) {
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

    async pollOnce(): Promise<void> {
      await runPollOnce();
    },

    async drainAndStop(): Promise<{ unmerged: Array<{ workerName: string; reason: string }> }> {
      if (!ownsService()) return { unmerged: [] };
      stopped = true;
      clearInterval(interval);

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
