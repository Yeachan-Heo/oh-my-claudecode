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
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { formatMergeConflictForLeader, formatRebaseConflictForWorker } from './conflict-mailbox.js';
import { copiesLinesOf, keepsEditedLinesOf } from './copied-lines.js';
import { atomicWriteJson, validateResolvedPath } from './fs-utils.js';
import { getBranchName, getWorktreePath, keptCommitRefs, listKeptCommits, listTeamWorktrees, untrustedWorktreeGit } from './git-worktree.js';
import { keepsModeChangeOf, keepsRemovalOf } from './kept-removals.js';
import { appendToLeaderInbox, ensureLeaderInbox } from './leader-inbox.js';
import {
  autoMergeCommandDirectoryHint, configKey, conversionArgs, effectiveGpgFormat, leaderConfigContext, leaderHookSource, readMergeConfig,
} from './leader-merge-config.js';
import {
  formatLeaderBlockedMessage, formatWorkerBaseRewrittenMessage, formatWorkerLookalikeMessage, formatWorkerWithdrawnMessage, type Lookalike,
} from './leader-merge-messages.js';
import { advanceLeader, gitErrorText, type LeaderAdvance, leaderBlocker } from './leader-publication.js';
import { asciiLowerCase } from './merge-config.js';
import {
  checkMergeConflicts, configureHarnessMergeAttributes, mergeWorkerBranch, removeHarnessMergeAttributes, validateBranchName,
} from './merge-coordinator.js';
import { gitConfigValue, gitOutput, gitOutputWithEnv, gitRevParseHead, isDetachedHead, leaderWorktreePath, OBJECT_SHA, rebaseStateDir } from './merge-git.js';
import { commitsWithPatch, computePatchSet, type PatchSet } from './merge-patch-sets.js';
import { leaderMergeOptions, publicationSignatureRejected } from './merge-signature-policy.js';
import {
  carryingTipAt, loadCarriedCommits, loadCarryingTip, loadDroppedLeaderCommits, loadHeldWorkers, loadMergedTips, loadWithdrawnCommits, mergedTipRef,
  pendingMergeLanded, pinCarriedCommits, pinCarryingTip, pinDroppedLeaderCommits, pinHeldWorker, pinMergedTip, pinPendingMergedTip, pinWithdrawnCommits,
  unpinCarriedCommits, unpinHeldWorker, unpinMergedTip,
} from './merge-tip-refs.js';
import { ensureMergerWorktree, materializeTrackedAttributes, withTrackedFilterPrograms } from './merger-worktree.js';
import { leaderHasChangesOf, sameInPathsOf } from './restored-changes.js';
import { isRuntimeV2Enabled } from './runtime-flags.js';
import { teamOmcRoot } from './state-paths.js';
import { sanitizeName } from './tmux-session.js';
import {
  addsAnything, addsLinesOf, addsOnlyLinesOf, dropsLinesOf, editsPlaceOf, keepsAddedLinesOf, keepsLinesOf, keepsOpaqueFileOf, movesLinesOf, remerge,
  renamedAfterRestore, tookVersionOf,
} from './undone-change.js';
import { appendToInbox } from './worker-bootstrap.js';
import { isHookPaused, pauseHookViaSentinel, resumeHookViaSentinel } from './worker-commit-cadence.js';
import { INBOX_SECTION_DELIMITER, REBASE_RESOLVED_NOTICE } from './worker-inbox.js';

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
const PATCH_BUFFER_SIZE = 64 * 1024 * 1024;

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
   * Whether a leader commit is the merge that published this worker's own branch: its second parent was that branch's tip, and it
   * brought the leader nothing else. Someone who merges by hand can add a change of the leader to the merge commit.
   * What a worker may publish again after such a merge was undone is decided by the withdrawal records, not by the dropped merge.
   */
  function publishedWorker(workerBranch: string, sha: string): boolean {
    const [first, second, ...more] = gitOutput(config.repoRoot, 'rev-parse', `${sha}^@`).split('\n').filter(Boolean);
    if (!first || !second || more.length > 0) return false;
    return gitOutput(config.repoRoot, 'log', '-g', '--format=%H', `refs/heads/${workerBranch}`, '--').split('\n').includes(second)
      && remerge(config.repoRoot, second, sha, first) === 'same';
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
