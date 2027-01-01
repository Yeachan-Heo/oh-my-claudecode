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
import {
  loadCarriedCommits, loadDroppedLeaderCommits, loadHeldWorkers, loadMergedTips, loadWithdrawnCommits, mergedTipRef, pinCarriedCommits,
  pinDroppedLeaderCommits, pinHeldWorker, pinMergedTip, pinPendingMergedTip, pinWithdrawnCommits, unpinCarriedCommits, unpinHeldWorker,
  unpinMergedTip,
} from './merge-tip-refs.js';
import { isReplayOf } from './rebase-copy.js';
import { addsLinesOf, movesLinesOf, remerge } from './undone-change.js';
import { NO_FILE, canHideUpdates, isSameReflogFile, leaderReflogFileId } from './leader-reflog-file.js';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type ServiceOwnershipStatus = 'owned' | 'lost' | 'unknown';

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
  ownsService?: () => boolean;
  /**
   * Tri-state ownership check for the poll timer. `unknown` (an inconclusive read)
   * skips the tick without clearing the timer; writes stay fenced because ownsService is false.
   */
  checkServiceOwnership?: () => ServiceOwnershipStatus;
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

interface RetiredBaseEvidence {
  baseSha: string;
  originalSha: string;
  ontoSha: string;
  /** Retirement before a scratch merge; absent for rebase evidence. */
  kind?: 'rebase' | 'merge';
  /** True when Git's own state showed the rebase running onto `ontoSha`, or this owner ran it cleanly while the leader stayed there. */
  observed?: boolean;
  /** True when this owner ran the rebase cleanly onto `ontoSha` while the leader stayed there; proof still requires both tips. */
  completed?: boolean;
  /** The commit the rebase targeted, also when it is not in the leader. Absent when it could not be read. */
  target?: string;
  /** The leader's reflog file when a scratch merge started. Once Git replaced it, it cannot show that nothing was published. */
  leaderLog?: string;
  /** Scratch merge retired before this rebase: its publication must be checked before any base is restored. */
  mergeRetired?: MergeFence;
  /** The leader when this rebase was first seen. Without a reflog file that can be identified, nothing shows later that the worker was not published. */
  seenLeader?: SeenLeader;
}

interface SeenLeader {
  leaderSha: string;
  leaderLog: string;
}

type MergeFence = Pick<RetiredBaseEvidence, 'originalSha' | 'ontoSha' | 'leaderLog'>;

function mergeFenceOf({ originalSha, ontoSha, leaderLog }: RetiredBaseEvidence): MergeFence {
  return { originalSha, ontoSha, ...(leaderLog ? { leaderLog } : {}) };
}

interface PendingRegistrationBase {
  baseSha: string;
  originalSha: string;
  /** The leader tip seen with `originalSha`. Without a HEAD reflog, the base is only proven while the leader keeps it. */
  leaderSha?: string;
  /** The leader's reflog file when `originalSha` was first seen. */
  leaderLog?: string;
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
  verified?: {
    instanceId: string;
    leaderBranch: string;
    bases: Record<string, string>;
    retiredBases?: Record<string, RetiredBaseEvidence>;
    pendingBases?: Record<string, PendingRegistrationBase>;
    /** The leader tip each worker was last checked against. */
    leaderShas?: Record<string, string>;
    /** The leader's reflog file when each worker's last tip was first seen. */
    leaderLogs?: Record<string, string>;
  };
  /** Notices about held workers that the leader already has, by worker name. */
  heldNotices?: Record<string, HeldNotice>;
  service?: { generation: number; attemptId: string };
}

const OBJECT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEX_SHA = /^[0-9a-f]+$/;

// Git writes `<action> (<phase>): <text>` for rebase reflog entries. The action comes from
// GIT_REFLOG_ACTION (possibly empty or custom) and the text may be any commit subject, so only the
// phase token immediately before the first colon identifies the entry. A custom action containing
// that delimiter makes the entry ambiguous and the caller fails closed instead of trusting it.
const REBASE_PHASE_NAMES = new Set([
  'start', 'pick', 'reword', 'edit', 'squash', 'fixup', 'exec', 'abort',
  'continue', 'skip', 'reset', 'merge', 'finish',
]);
// Standard HEAD reflog actions that never carry a rebase phase token. Their first colon delimits
// the action, so any `(<phase>):` text that follows is an ordinary commit or operation subject.
const STANDARD_REFLOG_ACTION_PREFIX = /^(?:commit|merge|checkout|reset|clone|pull|push|branch|tag|stash|am|apply|cherry-pick|revert|fast-forward|bisect|notes|fetch|gc|filter-branch)(?: \([^()]*\))?(?: .*)?$/;

type RebaseReflogPhase = 'start' | 'abort' | 'reset' | 'finish' | 'other' | 'ambiguous' | 'none';

function parseRebaseReflogPhase(message: string): RebaseReflogPhase {
  const colon = message.indexOf(':');
  if (colon < 0) return 'none';
  const prefix = message.slice(0, colon);
  // A merge names the merged branch, which may end in `(start)` or be called `(start)`.
  if (/^(?:merge|pull) /.test(prefix) && /^: (?:Merge made by |Fast-forward)/.test(message.slice(colon))) return 'none';
  // Git separates the phase from the action with a space; an empty action leaves the phase alone.
  const token = /(?:^| )\(([^()]*)\)$/.exec(prefix);
  if (token) {
    const phase = token[1];
    const text = message.slice(colon + 1);
    if (!text.startsWith(' ')) return 'ambiguous';
    if (phase === 'start') return text.startsWith(' checkout ') ? 'start' : 'ambiguous';
    // The text differs between Git versions ("returning to <ref>", older "updating HEAD").
    if (phase === 'abort') return 'abort';
    if (phase === 'finish') return 'finish';
    // An interactive rebase `reset` step moves HEAD like a plain reset; its destination must be checked.
    if (phase === 'reset') return 'reset';
    // An ordinary merge commit is `commit (merge):`, outside any rebase.
    if (prefix === 'commit (merge)') return 'none';
    if (REBASE_PHASE_NAMES.has(phase)) return 'other';
    // Standard actions such as `commit (amend): ...` end in a parenthetical before the colon.
    return STANDARD_REFLOG_ACTION_PREFIX.test(prefix) ? 'none' : 'ambiguous';
  }
  // A standard `git reset` entry returns HEAD to the recorded destination.
  if (prefix === 'reset') return 'reset';
  // Older Git records a merge commit made by `git rebase --rebase-merges` as a plain `rebase:` entry,
  // newer Git as `rebase (merge):`.
  if (prefix === 'rebase') return message.slice(colon + 1).startsWith(' ') ? 'other' : 'ambiguous';
  if (!STANDARD_REFLOG_ACTION_PREFIX.test(prefix) && /\([^()]+\): /.test(message.slice(colon + 1))) {
    return 'ambiguous';
  }
  return 'none';
}

/** Branch ref Git finished a rebase on, or undefined when the finish text names no branch. */
function parseRebaseFinishReturn(message: string): string | undefined {
  const colon = message.indexOf(':');
  if (colon < 0) return undefined;
  const match = /^ returning to (refs\/heads\/[^\s]+)$/.exec(message.slice(colon + 1));
  return match?.[1];
}

function isPendingRegistrationBase(value: unknown): value is PendingRegistrationBase {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<PendingRegistrationBase>;
  return typeof candidate.baseSha === 'string' && OBJECT_SHA.test(candidate.baseSha)
    && typeof candidate.originalSha === 'string' && OBJECT_SHA.test(candidate.originalSha)
    && (candidate.leaderSha === undefined || (typeof candidate.leaderSha === 'string' && OBJECT_SHA.test(candidate.leaderSha)))
    && (candidate.leaderLog === undefined || typeof candidate.leaderLog === 'string');
}

function isRetiredBaseEvidence(value: unknown): value is RetiredBaseEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<RetiredBaseEvidence>;
  const fence = candidate.mergeRetired as { originalSha?: unknown; ontoSha?: unknown; leaderLog?: unknown } | undefined;
  const fenceOk = fence === undefined || (fence !== null && typeof fence === 'object' && !Array.isArray(fence)
    && typeof fence.originalSha === 'string' && OBJECT_SHA.test(fence.originalSha)
    && typeof fence.ontoSha === 'string' && OBJECT_SHA.test(fence.ontoSha)
    && (fence.leaderLog === undefined || typeof fence.leaderLog === 'string'));
  const seen = candidate.seenLeader as { leaderSha?: unknown; leaderLog?: unknown } | undefined;
  const seenOk = seen === undefined || (seen !== null && typeof seen === 'object' && !Array.isArray(seen)
    && typeof seen.leaderSha === 'string' && OBJECT_SHA.test(seen.leaderSha) && typeof seen.leaderLog === 'string');
  return typeof candidate.baseSha === 'string' && OBJECT_SHA.test(candidate.baseSha)
    && typeof candidate.originalSha === 'string' && OBJECT_SHA.test(candidate.originalSha)
    && typeof candidate.ontoSha === 'string' && OBJECT_SHA.test(candidate.ontoSha)
    && (candidate.kind === undefined || candidate.kind === 'rebase' || candidate.kind === 'merge')
    && (candidate.observed === undefined || typeof candidate.observed === 'boolean')
    && (candidate.completed === undefined || typeof candidate.completed === 'boolean')
    && (candidate.leaderLog === undefined || typeof candidate.leaderLog === 'string')
    && (candidate.target === undefined || (typeof candidate.target === 'string' && OBJECT_SHA.test(candidate.target)))
    && fenceOk
    && seenOk;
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
  /**
   * A base retired before Git rewrote the worker branch. Kept as pending evidence
   * across transient failures and restarts until the original tip and ancestry confirm the outcome.
   */
  retiredBase?: RetiredBaseEvidence;
  /**
   * A verified base held back because the worktree's rebase state could not be probed during registration.
   * It becomes usable only after a later successful probe or rewrite check.
   */
  pendingBase?: PendingRegistrationBase;
  /** The last leader tip this worker was checked against, saved for the next owner. */
  observedLeaderSha?: string;
  /** The leader's reflog file when `lastObservedSha` was first seen. A later file can lack a publication of that tip. */
  observedLeaderLog?: string;
  /** Upstream seen during our own rebase, which the worker did not contribute. */
  rebaseBaseSha?: string;
  rebase?: {
    originalSha: string;
    onto?: string;
    baseSha?: string;
    /** For an adopted rebase: saved in place of `baseSha` while it runs, so another owner checks the rewrite first. */
    evidence?: RetiredBaseEvidence;
    /** The leader tip when the rebase started here, or when an adopted rebase was first seen. */
    leaderSha?: string;
    /** Git's files could not all be read, so the next look at the running rebase reads them again. */
    incomplete?: boolean;
  };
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

type PendingReason = 'worker-base-unknown' | 'rebase-in-progress' | 'merge-conflict' | 'leader-blocked' | 'drain-timeout' | 'ownership-unknown';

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

const COMMON_WORDS = new Set((
  'begin break case catch const continue default do done elif else end endif err error esac exit export false fi finally for if in let loop new nil '
  + 'none null pass return strict super switch then this throw true try undefined use var void while yield'
).split(' '));

/**
 * Whether an equal line elsewhere shows repeated work. Lines such as `}`, `return null;` or `} catch (error) {` are the same in unrelated work.
 * Without a name, a number of several digits beside other words still says something, and so does a long line of only signs.
 */
function isTellingLine(line: string): boolean {
  const words = line.match(/[\p{L}\p{N}_$]+/gu) ?? [];
  const names = words.filter((word) => !/^\d+$/.test(word));
  if (names.length === 0) return words.length > 0 || line.length >= 8;
  return names.some((word) => !COMMON_WORDS.has(word.toLowerCase())) || words.some((word) => /^\d{2,}$/.test(word));
}

/** Like gitOutput(), for output that can outgrow any fixed buffer: Git writes it to a file first. */
function gitOutputOfAnySize(cwd: string, ...args: string[]): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-diff-')));
  try {
    const path = join(dir, 'output.txt');
    gitToFile(cwd, args, path);
    return readFileSync(path, 'utf-8').trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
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

/** True only when Git positively reports `sha` as a missing object (for example pruned by gc). */
function gitObjectMissing(repoRoot: string, sha: string): boolean {
  const object = execFileSync('git', ['cat-file', '--batch-check'], {
    cwd: repoRoot,
    input: `${sha}\n`,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  }).trim();
  if (object === `${sha} missing`) return true;
  if (object.startsWith(`${sha} `)) return false;
  throw new Error(`Unexpected git cat-file output for ${sha}: ${object}`);
}

interface HeadReflogEntry {
  oldSha: string;
  newSha: string;
  message: string;
}

/** True when a reflog entry moved HEAD nowhere, such as `git reset --hard HEAD`. */
function isNoOpReflogEntry(entry: HeadReflogEntry): boolean {
  return entry.oldSha === entry.newSha;
}

/** True when a reflog entry records a merge of commits, not a rebase step whose text happens to start with `pull`. */
function isMergeReflogEntry(message: string, phase: RebaseReflogPhase): boolean {
  return phase !== 'other' && /^(?:merge |pull|commit \(merge\):)/.test(message);
}

/**
 * Raw reflog of a ref, by default a worktree's HEAD: empty when there is none, undefined when it is malformed.
 * Throws when it cannot be read, so callers keep their evidence and try again.
 */
function readReflog(worktreePath: string, ref = 'HEAD'): HeadReflogEntry[] | undefined {
  const reported = gitOutput(worktreePath, 'rev-parse', '--git-path', `logs/${ref}`);
  if (!reported) return undefined;
  let raw: string;
  try {
    raw = readFileSync(isAbsolute(reported) ? reported : join(worktreePath, reported), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const entries: HeadReflogEntry[] = [];
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) continue;
    const tab = line.indexOf('\t');
    const header = tab >= 0 ? line.slice(0, tab) : line;
    const message = tab >= 0 ? line.slice(tab + 1) : '';
    const match = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) /.exec(header);
    if (!match) return undefined;
    entries.push({ oldSha: match[1], newSha: match[2], message });
  }
  return entries;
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
  /** The leader still has the known base, but nothing proves where the worker's newer commits come from. */
  unproven: boolean;
}): string {
  const steps = [
    ...(input.staleBaseSha
      ? [`In the worker's worktree, run \`git rebase --onto ${input.leaderBranch} ${input.staleBaseSha} ${input.workerBranch}\`. It keeps only the commits made after the old leader commit. A plain \`git rebase\` can copy commits the leader dropped.`]
      : ['Remove commits the leader dropped on purpose from the worker branch, if it has any.']),
    `Check \`git log ${input.leaderBranch}..${input.workerBranch}\`: it must not list commits dropped from \`${input.leaderBranch}\` on purpose.`,
    `In the leader's worktree, run \`git merge ${input.workerBranch}\`. Automatic merging of ${input.workerName} resumes after that; until then the worker should not commit.`,
  ];
  if (input.unproven) {
    return [
      `## Auto-merge held: the commits of ${input.workerName} could not be checked`,
      '',
      `Git's records do not show whether commits on \`${input.workerBranch}\` come from a version of \`${input.leaderBranch}\` that was changed later.`,
      'They are not merged automatically, because that could bring back work the leader dropped.',
      '',
      ...steps.map((step, index) => `${index + 1}. ${step}`),
    ].join('\n');
  }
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
  const serviceOwnership = (): ServiceOwnershipStatus => {
    const current = liveServiceOwners.get(config.teamName);
    if (service && (current?.generation !== service.generation || current.attemptId !== service.attemptId)) return 'lost';
    try {
      if (config.checkServiceOwnership) return config.checkServiceOwnership();
      return config.ownsService ? (config.ownsService() ? 'owned' : 'lost') : 'owned';
    } catch {
      return 'unknown';
    }
  };
  const ownsService = (): boolean => serviceOwnership() === 'owned';
  const requireKnownOwnership = (): Exclude<ServiceOwnershipStatus, 'unknown'> => {
    const ownership = serviceOwnership();
    if (ownership === 'unknown') throw new Error('auto_merge_service_ownership_unknown');
    return ownership;
  };

  const workers = new Map<string, WorkerEntry>();
  // Keep unregistered workers' bases through the successor's incremental registration.
  const bases = new Map<string, string>();
  const retired = new Map<string, RetiredBaseEvidence>();
  // Fenced registration bases that are not usable until a later probe or rewrite check resolves them.
  const pendingBases = new Map<string, PendingRegistrationBase>();
  // Workers this team instance registered before and this process has not registered yet, with their last tips.
  const savedShas = new Map<string, string>();
  const savedLeaderShas = new Map<string, string>();
  const savedLeaderLogs = new Map<string, string>();
  if (config.instanceId) {
    try {
      const { verified, lastShas } = JSON.parse(readFileSync(persistedPath, 'utf-8')) as PersistedState;
      if (verified?.instanceId === config.instanceId && verified.leaderBranch === leaderBranchName) {
        for (const [name, sha] of Object.entries(verified.bases)) {
          if (typeof sha === 'string' && OBJECT_SHA.test(sha)) bases.set(name, sha);
        }
        for (const [name, evidence] of Object.entries(verified.retiredBases ?? {})) {
          if (isRetiredBaseEvidence(evidence)) retired.set(name, evidence);
        }
        for (const [name, pending] of Object.entries(verified.pendingBases ?? {})) {
          if (isPendingRegistrationBase(pending)) pendingBases.set(name, pending);
        }
        for (const [name, sha] of Object.entries(lastShas ?? {})) savedShas.set(name, String(sha));
        for (const [name, sha] of Object.entries(verified.leaderShas ?? {})) {
          if (typeof sha === 'string' && OBJECT_SHA.test(sha)) savedLeaderShas.set(name, sha);
        }
        for (const [name, log] of Object.entries(verified.leaderLogs ?? {})) {
          if (typeof log === 'string') savedLeaderLogs.set(name, log);
        }
      }
    } catch (error) {
      // Let reconciliation retry I/O failures before registration overwrites the snapshot.
      const code = (error as NodeJS.ErrnoException).code;
      if (code && code !== 'ENOENT') throw error;
    }
  }
  if (service) liveServiceOwners.set(config.teamName, service);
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

  /** The base evidence another owner may use. While an adopted rebase runs, its base counts only after the rewrite is checked. */
  function durableBase(entry: WorkerEntry): { baseSha?: string; retiredBase?: RetiredBaseEvidence } {
    const evidence = entry.baseSha ? entry.rebase?.evidence : undefined;
    return evidence ? { retiredBase: evidence } : { baseSha: entry.baseSha, retiredBase: entry.retiredBase };
  }

  function persistState(excluded?: WorkerEntry): void {
    // Build the snapshot without mutating the in-memory map first so a failed write
    // keeps the last durable bases and a later poll retries the change. Callers that
    // retire a base before rewriting a branch pass the worker and fail closed on error.
    const nextBases = new Map(bases);
    const nextRetired = new Map(retired);
    const nextPending = new Map(pendingBases);
    if (config.instanceId) {
      for (const worker of workers.values()) {
        const { baseSha, retiredBase } = durableBase(worker);
        if (worker !== excluded && baseSha) nextBases.set(worker.workerName, baseSha);
        else nextBases.delete(worker.workerName);
        if (retiredBase) nextRetired.set(worker.workerName, retiredBase);
        else nextRetired.delete(worker.workerName);
        if (worker !== excluded && worker.pendingBase && !baseSha && !retiredBase) {
          nextPending.set(worker.workerName, worker.pendingBase);
        } else {
          nextPending.delete(worker.workerName);
        }
      }
    }
    const heldNotices: Record<string, HeldNotice> = Object.fromEntries(savedNotices);
    for (const worker of workers.values()) {
      const { rewrittenBaseReported: baseSha, lookalikeReported: lookalikeSha, heldTipSha: tipSha } = worker;
      if (baseSha || lookalikeSha || tipSha) heldNotices[worker.workerName] = { baseSha, lookalikeSha, tipSha };
    }
    const leaderShas = Object.fromEntries([
      ...savedLeaderShas,
      ...Array.from(workers.values()).flatMap((w): [string, string][] => w.observedLeaderSha ? [[w.workerName, w.observedLeaderSha]] : []),
    ]);
    const leaderLogs = Object.fromEntries([
      ...savedLeaderLogs,
      ...Array.from(workers.values()).flatMap((w): [string, string][] => w.observedLeaderLog ? [[w.workerName, w.observedLeaderLog]] : []),
    ]);
    const payload: PersistedState = {
      ...(config.instanceId ? {
        verified: {
          instanceId: config.instanceId,
          leaderBranch: leaderBranchName,
          bases: Object.fromEntries(nextBases),
          ...(nextRetired.size > 0 ? { retiredBases: Object.fromEntries(nextRetired) } : {}),
          ...(nextPending.size > 0 ? { pendingBases: Object.fromEntries(nextPending) } : {}),
          ...(Object.keys(leaderShas).length > 0 ? { leaderShas } : {}),
          ...(Object.keys(leaderLogs).length > 0 ? { leaderLogs } : {}),
        },
      } : {}),
      lastShas: Object.fromEntries([
        ...savedShas,
        ...Array.from(workers.values()).map((w): [string, string] => [w.workerName, w.lastObservedSha]),
      ]),
      ...(Object.keys(heldNotices).length > 0 ? { heldNotices } : {}),
      ...(service ? { service } : {}),
    };
    try {
      atomicWriteJson(persistedPath, payload);
      bases.clear();
      for (const [name, sha] of nextBases) bases.set(name, sha);
      retired.clear();
      for (const [name, evidence] of nextRetired) retired.set(name, evidence);
      pendingBases.clear();
      for (const [name, pending] of nextPending) pendingBases.set(name, pending);
    } catch (error) {
      if (excluded) throw error;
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
  async function reportUnknownBase(entry: WorkerEntry, tips: WorkerTips, settled = false): Promise<void> {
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
    let unproven: boolean;
    try {
      // A tip that was merged before has nothing new, also when the leader now has it only as a copy.
      if (Array.from(mergedTips).some((tip) => isAncestor(tips.workerSha, tip))) return;
      staleBaseSha = formerLeaderCommit(tips);
      unproven = !staleBaseSha && (!baseSha || isAncestor(baseSha, tips.leaderSha));
      // Before a poll has checked the worker, its base may still be proven.
      if (unproven && (!settled || entry.rewrittenBaseReported !== undefined)) return;
    } catch {
      // Git could not tell; the message is owed until a later check can.
      entry.noticeOwed = true;
      entry.consecutiveFailures += 1;
      return;
    }
    // The branch still ends at a former leader commit: there is no worker commit to hold yet.
    if (staleBaseSha === tips.workerSha) return;
    const reported = baseSha ?? staleBaseSha ?? entry.heldTipSha;
    if (entry.rewrittenBaseReported === reported) return;
    const told = await tellLeader(entry, formatWorkerBaseRewrittenMessage({
      workerName: entry.workerName,
      workerBranch: entry.workerBranch,
      leaderBranch: config.leaderBranch,
      staleBaseSha,
      unproven,
    }));
    if (!told) return;
    entry.rewrittenBaseReported = reported;
    await logEvent({ type: 'worker_base_rewritten', worker: entry.workerName });
    persistState();
  }

  async function applyWithdrawnStatus(
    entry: WorkerEntry,
    status: 'integrated' | 'inherited' | 'withdrawn' | 'eligible' | 'unknown',
    tips: WorkerTips,
    settled = false,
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
      const hadCommits = carriedByBranch.get(entry.workerBranch);
      if (status !== 'unknown' && hadCommits) {
        carriedByBranch.delete(entry.workerBranch);
        unpinCarriedCommits(config.repoRoot, config.teamName, entry.workerBranch, Array.from(hadCommits));
      }
      if (status === 'unknown') {
        // The leader may be merging the tip it was told about while the worker commits more, so keep that tip
        // unless the worker rewrote its branch.
        const told = entry.rewrittenBaseReported !== undefined || entry.lookalikeReported !== undefined;
        if (!told || !entry.heldTipSha || !isAncestor(entry.heldTipSha, tips.workerSha)) {
          const changed = entry.heldTipSha !== tips.workerSha;
          entry.heldTipSha = tips.workerSha;
          if (changed) persistState();
        }
        await reportUnknownBase(entry, tips, settled);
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
    const hadCommits = carriedByBranch.get(entry.workerBranch) ?? new Set<string>();
    const carriedDropped = carriedDroppedLeaderCommits(entry.workerBranch, tips)
      .filter((sha) => !recordedDroppedCommits.has(sha) || !hadCommits.has(sha));
    if (carriedDropped.length > 0) {
      try {
        pinDroppedLeaderCommits(config.repoRoot, config.teamName, carriedDropped);
        for (const sha of carriedDropped) recordedDroppedCommits.add(sha);
        pinCarriedCommits(config.repoRoot, config.teamName, entry.workerBranch, carriedDropped);
        carriedByBranch.set(entry.workerBranch, new Set([...hadCommits, ...carriedDropped]));
      } catch {
        entry.noticeOwed = true; // the next poll records the evidence, although nothing moved
      }
    }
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

  function processGate(entry: WorkerEntry, deadline?: number): { run: true } | { run: false; reason?: PendingReason } {
    const ownership = serviceOwnership();
    if (ownership === 'unknown') return { run: false, reason: 'ownership-unknown' };
    if (ownership === 'lost' || workers.get(entry.workerName) !== entry) return { run: false };
    if (deadline === undefined ? stopped : Date.now() >= deadline) return { run: false, reason: 'drain-timeout' };
    return { run: true };
  }

  function canProcess(entry: WorkerEntry, deadline?: number): boolean {
    return processGate(entry, deadline).run;
  }

  /** The leader to save with a rebase. `leaderLog` is its reflog file when the original worker tip was first seen. */
  function seenLeaderOf(leaderSha: string, leaderLog: string | undefined): { seenLeader: SeenLeader } {
    return { seenLeader: { leaderSha, leaderLog: leaderLog ?? leaderReflogFileId(config.repoRoot, leaderBranchName) } };
  }

  /**
   * Adopts a rebase that Git has paused in a worker worktree and this process did not start: one left across a
   * hand-off, or one the worker started itself. Its resolution then sets the base as for a rebase this process
   * started. `onto` counts only when it is an ancestor of the leader, because the worker's Git state is not trusted.
   * A rebase of another branch leaves the worker branch where it is, so its own tip is then the original one.
   * A failed read is repeated on every look while the rebase runs; until one succeeds, the first record stays.
   */
  function adoptRebase(entry: WorkerEntry, rebaseDir: string): void {
    const earlier = entry.rebase;
    if (earlier && !earlier.incomplete) return;
    let originalSha = entry.lastObservedSha;
    let onto: string | undefined;
    let target: string | undefined;
    let leaderSha = earlier?.leaderSha;
    let incomplete = false;
    const read = (name: string): string => {
      const text = readFileSync(join(rebaseDir, name), 'utf-8').trim();
      if (!text) throw new Error(`rebase_state_empty:${name}`);
      return text;
    };
    try {
      const currentLeaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
      leaderSha ??= currentLeaderSha;
      if (read('head-name') === `refs/heads/${entry.workerBranch}`) {
        const origHead = read('orig-head');
        if (origHead !== originalSha) throw new Error('rebase_orig_head_mismatch');
        originalSha = origHead;
      }
      const candidate = read('onto');
      if (OBJECT_SHA.test(candidate)) target = candidate;
      if (isAncestor(candidate, currentLeaderSha)) onto = candidate;
    } catch {
      // Without Git's files the rebase still resolves; its base stays unknown.
      if (earlier) {
        earlier.leaderSha = leaderSha;
        return;
      }
      incomplete = true;
    }
    const saved = entry.retiredBase;
    const baseSha = entry.baseSha ?? saved?.baseSha;
    const evidence: RetiredBaseEvidence | undefined = baseSha
      ? {
        baseSha,
        originalSha,
        // Without a target from the leader, the leader tip shows which commits were in the leader at this time.
        ontoSha: onto ?? leaderSha ?? baseSha,
        kind: 'rebase',
        ...(onto ? { observed: true } : {}),
        ...(target ? { target } : {}),
        ...(earlier?.evidence?.seenLeader ? { seenLeader: earlier.evidence.seenLeader }
          : leaderSha ? seenLeaderOf(leaderSha, entry.observedLeaderLog) : {}),
      }
      : undefined;
    let rebaseEvidence = evidence;
    if (evidence && !entry.baseSha) {
      // A base retired earlier (for example before a failed scratch merge) has no usable baseSha;
      // replace that record so another owner validates the adopted rewrite instead of the old retirement.
      // Saved rebase evidence stays until its rewrite is settled: a later read can be incomplete or see
      // a leader reset that drops proof the target was removed. Only the incomplete record this owner
      // wrote for the same rebase can be replaced once the files are readable again.
      const replaceRetired = !saved
        || saved.kind === 'merge'
        || (earlier?.incomplete === true && saved === earlier.evidence);
      if (replaceRetired) {
        const fence = saved?.kind === 'merge'
          ? mergeFenceOf(saved)
          : saved?.mergeRetired;
        const adopted: RetiredBaseEvidence = fence ? { ...evidence, mergeRetired: fence } : evidence;
        entry.retiredBase = adopted;
        rebaseEvidence = adopted;
      }
    }
    entry.rebase = {
      originalSha, onto, leaderSha,
      ...(baseSha ? { baseSha } : {}),
      ...(rebaseEvidence ? { evidence: rebaseEvidence } : {}),
      ...(incomplete ? { incomplete } : {}),
    };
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
   * Whether the worker still adds a part of a dropped commit that it once had: it edited the work, which then conflicts
   * with the commit, or kept or moved only some of it. A worker that never had the commit wrote such lines itself.
   */
  function addsEditedDroppedWork(sha: string, inWorker: 'altered' | 'conflict', bases: string[], workerBranch: string, workerSha: string): boolean {
    return bases.some((base) => (inWorker === 'conflict' && addsLinesOf(config.repoRoot, [sha], base, workerSha))
      || movesLinesOf(config.repoRoot, sha, base, workerSha)) && workerOnceHad(workerBranch, sha);
  }

  /**
   * Commits the leader dropped whose change the worker has under any commit id, whole or edited, and still adds to the merge base.
   * Merging it again would bring back work the leader removed.
   */
  function carriedDroppedLeaderCommits(workerBranch: string, tips: WorkerTips): string[] {
    const { workerSha, leaderSha } = tips;
    const dropped = droppedLeaderEvidence(leaderSha);
    if (dropped.length === 0) return [];
    const carried: string[] = [];
    let bases: string[] | undefined;
    for (const sha of dropped) {
      const inWorker = remerge(config.repoRoot, `${sha}^`, sha, workerSha);
      bases ??= mergeBases(workerSha, leaderSha);
      if (inWorker !== 'same') {
        if (addsEditedDroppedWork(sha, inWorker, bases, workerBranch, workerSha) && !addedAgainAfterRemoval(sha, bases, tips)) carried.push(sha);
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

  function carriesDroppedLeaderWork(workerBranch: string, tips: WorkerTips): boolean {
    return carriedDroppedLeaderCommits(workerBranch, tips).length > 0;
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
      entry.retiredBase = undefined;
      entry.pendingBase = undefined;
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
    if (entry.withdrawnBaseSha) baseCandidates.push(...mergeBases(workerSha, leaderSha));
    for (let i = 0; i < baseCandidates.length; i += 1) {
      const baseSha = baseCandidates[i];
      if (!baseSha) continue;
      if (isAncestor(baseSha, workerSha) && isAncestor(baseSha, leaderSha)) {
        // The worker may have picked up a later leader commit that the leader dropped since. Only a worker released
        // by a restored change still contains such commits rightly.
        if ((i === 0 || baseSha === entry.heldTipSha) && formerLeaderCommit(tips)) continue;
        if (carriesDroppedLeaderWork(entry.workerBranch, tips)) return 'withdrawn';
        entry.baseSha = baseSha;
        entry.pendingBase = undefined;
        if (freshWorktreeBaseSha && baseSha === freshWorktreeBaseSha) entry.retiredBase = undefined;
        entry.withdrawnBaseSha = undefined;
        return 'eligible';
      }
    }
    return 'unknown';
  }

  /** Whether surviving HEAD reflog entries show a commit rewrite or a rebase of the worker branch. */
  function reflogEntriesShowRewrite(entries: HeadReflogEntry[]): boolean {
    for (const entry of entries) {
      if (isNoOpReflogEntry(entry)) continue;
      if (parseRebaseReflogPhase(entry.message) !== 'none') return true;
      if (/^0+$/.test(entry.oldSha)) continue;
      if (/^0+$/.test(entry.newSha)) return true;
      if (!isAncestor(entry.oldSha, entry.newSha)) return true;
    }
    return false;
  }

  /** Whether one of these reflog entries had `sha` in its history. Commits Git has pruned since then are skipped. */
  function wasInEarlierHead(sha: string, entries: HeadReflogEntry[]): boolean {
    const heads = new Set(entries.flatMap((entry) => [entry.oldSha, entry.newSha]).filter((head) => !/^0+$/.test(head)));
    if (heads.has(sha)) return true;
    return execFileSync('git', ['rev-list', '--max-count=1', '--ignore-missing', '--stdin'], {
      cwd: config.repoRoot,
      input: [sha, ...Array.from(heads, (head) => `^${head}`), ''].join('\n'),
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    }).trim() === '';
  }

  /**
   * The rebase targets Git checked out in the worker worktree after `originalSha` was its tip,
   * without the attempts Git aborted. An attempt that neither finished nor aborted still counts:
   * `git rebase --quit` can leave its target in the worker's history. A finished rebase that
   * returned to another branch, or one of a detached HEAD that was left for the worker branch,
   * does not count unless its target was brought into the worker branch. A target the worker had
   * before the attempt brought nothing new, so it need not be in the leader. Undefined unless the
   * HEAD reflog reaches back to originalSha, has no gap and no ambiguous entry after it, and a missing start
   * entry leaves originalSha in the worker tip (a rewrite without a matched start entry stays
   * unknown). `fromLeader` holds the targets that the current leader or a recorded former leader
   * tip contains; one that was removed from the leader since then proves no base. `ownRewrite` means that the worker
   * replaced originalSha by rebasing its commits onto its own earlier ones.
   */
  function provenRebaseTargets(
    entries: HeadReflogEntry[],
    originalSha: string,
    workerSha: string,
    leaderSha: string,
    workerBranch: string,
    formerLeaderShas: string[],
  ): { fromLeader: string[]; allProven: boolean; amended?: true; ownRewrite?: true } | undefined {
    if (entries.length === 0) return undefined;
    const boundary = entries.findIndex((entry) => entry.oldSha === originalSha || entry.newSha === originalSha);
    if (boundary < 0) return undefined;
    // `git reflog expire --expire-unreachable` drops single entries, such as a rebase start whose target the leader dropped.
    if (entries.slice(boundary + 1).some((entry, index) => entry.oldSha !== entries[boundary + index]!.newSha)
      || entries[entries.length - 1]!.newSha !== workerSha) return undefined;
    // When a rebase start is what first checked out originalSha, that commit is the target and not the worker's earlier tip.
    const first = entries[boundary]!;
    const originalWasFirst = first.oldSha === originalSha || parseRebaseReflogPhase(first.message) !== 'start';
    const attempts: Array<{
      startIndex: number;
      startedFrom: string;
      target: string;
      aborted: boolean;
      abortIndex?: number;
      resets: Array<{ to: string; headsSince: string[] }>;
      finished?: boolean;
      finishReturn?: string;
      leftForWorker?: boolean;
    }> = [];
    let rebasing = false;
    for (const [offset, entry] of entries.slice(boundary).entries()) {
      const latest = attempts[attempts.length - 1];
      const phase = parseRebaseReflogPhase(entry.message);
      if (phase === 'ambiguous') return undefined;
      // A step without its start names no target. `git reflog expire --rewrite` can close the gap that the start left.
      // The step that made originalSha belongs to an earlier rebase.
      const madeOriginal = offset === 0 && entry.newSha === originalSha;
      if (['other', 'finish', 'abort'].includes(phase) && !rebasing && !madeOriginal && !isNoOpReflogEntry(entry)) return undefined;
      if (phase === 'start') rebasing = true;
      else if (phase === 'finish' || phase === 'abort') rebasing = false;
      for (const attempt of attempts) for (const reset of attempt.resets) reset.headsSince.push(entry.newSha);
      if (phase === 'start') {
        attempts.push({ startIndex: boundary + offset, startedFrom: entry.oldSha, target: entry.newSha, aborted: false, resets: [] });
      } else if (phase === 'abort' && latest && entry.newSha === latest.startedFrom) {
        latest.aborted = true;
        latest.abortIndex = boundary + offset;
      } else if (phase === 'reset') {
        if (!isNoOpReflogEntry(entry)) {
          for (const attempt of attempts) attempt.resets.push({ to: entry.newSha, headsSince: [entry.newSha] });
        }
      } else if (phase === 'finish' && latest) {
        latest.finished = true;
        latest.finishReturn = parseRebaseFinishReturn(entry.message);
      } else if (/^checkout: moving from \S+ to (.+)$/.exec(entry.message)?.[1] === workerBranch) {
        // Git records no finish for a rebase of a detached HEAD: checking out the worker branch afterwards left its result.
        for (const attempt of attempts) if (!attempt.finished) attempt.leftForWorker = true;
        rebasing = false;
        // `git checkout -B` moves the worker branch like a reset, but only this entry records it.
        for (const attempt of attempts) attempt.resets.push({ to: entry.newSha, headsSince: [entry.newSha] });
      }
    }
    const abortedRanges = attempts
      .filter((attempt) => attempt.aborted && attempt.abortIndex !== undefined)
      .map((attempt) => [attempt.startIndex, attempt.abortIndex!] as const);
    /** Entries before `upTo` without verified aborted rebases, whose discarded history the worker reflog returned from. */
    const amendmentChain = (upTo: number, tip: string, rebasesChecked = false): boolean => {
      const kept = entries.filter((_, index) =>
        index < upTo && !abortedRanges.some(([start, end]) => index >= start && index <= end));
      const index = kept.findIndex((entry) => entry.oldSha === originalSha || entry.newSha === originalSha);
      return index >= 0 && provenAmendOnlyChain(kept, index, originalSha, tip, rebasesChecked);
    };
    const workerRef = `refs/heads/${workerBranch}`;
    const fromLeader: string[] = [];
    let counted = 0;
    let allProven = true;
    for (let index = 0; index < attempts.length; index += 1) {
      const attempt = attempts[index]!;
      if (attempt.aborted) continue;
      // Everything an attempt rewrote descends from its target. A reset of the worker branch to a commit HEAD already
      // had before the attempt, such as its start or a saved tip, discarded it only if HEAD never contained that
      // target again: a later rebase could have copied its commits under new names.
      const { resets, startIndex, startedFrom, target } = attempt;
      if (resets.some((reset) => (isAncestor(reset.to, startedFrom) || wasInEarlierHead(reset.to, entries.slice(0, startIndex)))
        && ![...reset.headsSince, workerSha].some((head) => isAncestor(target, head)))) continue;
      // A rebase of another branch or of a detached HEAD says nothing about the worker's, unless the worker's history or
      // the start of a later rebase contains its target: then its commits may have come along.
      const otherBranch = attempt.leftForWorker
        || (attempt.finishReturn !== undefined && attempt.finishReturn !== workerRef);
      if (otherBranch && ![workerSha, ...attempts.slice(index + 1).map((later) => later.startedFrom)]
        .some((head) => isAncestor(target, head))) continue;
      counted += 1;
      const current = isAncestor(target, leaderSha);
      const removed = !current && formerLeaderShas.some((sha) => isAncestor(target, sha));
      if (current || removed) fromLeader.push(target);
      if (current) continue;
      // A commit the worker itself made after originalSha is its own as well.
      const own = isAncestor(target, originalSha) || (allProven && isAncestor(target, startedFrom)
        && amendmentChain(startIndex, startedFrom, true));
      if (removed || !originalWasFirst || !own) allProven = false;
    }
    // The leader's reflog cannot settle this: Git can expire a dropped commit and the reset that dropped it without a gap.
    if (allProven && movedOntoUnknownCommit(entries.slice(first.newSha === originalSha ? boundary + 1 : boundary), originalSha, leaderSha, workerBranch)) allProven = false;
    if (counted === 0 && !isAncestor(originalSha, workerSha)) {
      if (!amendmentChain(entries.length, workerSha)) return undefined;
      return { fromLeader, allProven, amended: true };
    }
    if (counted > 0 && allProven && fromLeader.length === 0 && !isAncestor(originalSha, workerSha)
      && amendmentChain(entries.length, workerSha, true)) return { fromLeader, allProven, ownRewrite: true };
    return { fromLeader, allProven };
  }

  /**
   * Whether a reset, checkout or merge brought the worker branch a commit that is neither its own nor in the leader. It
   * can be a leader commit that was dropped since. The target of a rebase is judged elsewhere, but its exec steps can
   * move HEAD as well, and that counts for the worker branch once the rebase finishes there. A later return to an own or
   * current commit discards it again, but a rebase copies it. Work that the worker made on another branch from such commits is its own too.
   */
  function movedOntoUnknownCommit(entries: HeadReflogEntry[], originalSha: string, leaderSha: string, workerBranch: string): boolean {
    const own = [originalSha];
    let onBranch = true;
    let unknown = false;
    let rebase: { made: string[]; onBranchBefore: boolean; unknownBefore: boolean } | undefined;
    const isKnown = (sha: string): boolean => isAncestor(sha, leaderSha) || [...own, ...(rebase?.made ?? [])].some((head) => isAncestor(sha, head));
    const mergesKnown = (oldSha: string, newSha: string): boolean => {
      if (isKnown(newSha)) return true;
      const parents = gitOutput(config.repoRoot, 'rev-list', '--max-count=1', '--parents', newSha).trim().split(/\s+/).slice(1);
      return parents.length > 1 && parents.filter((parent) => parent !== oldSha).every(isKnown);
    };
    for (const entry of entries) {
      const { oldSha, newSha, message } = entry;
      const phase = parseRebaseReflogPhase(message);
      const checkedOut = /^checkout: moving from \S+ to (.+)$/.exec(message)?.[1];
      if (phase === 'start') {
        rebase = { made: [newSha], onBranchBefore: rebase?.onBranchBefore ?? onBranch, unknownBefore: unknown || rebase?.unknownBefore === true };
        unknown = false;
        continue;
      }
      if (phase === 'abort') {
        if (rebase) ({ onBranchBefore: onBranch, unknownBefore: unknown } = rebase);
        rebase = undefined;
        continue;
      }
      if (phase === 'finish' || (checkedOut !== undefined && (!rebase || checkedOut === workerBranch))) {
        onBranch = checkedOut !== undefined ? checkedOut === workerBranch
          : [undefined, `refs/heads/${workerBranch}`].includes(parseRebaseFinishReturn(message));
        if (checkedOut !== undefined && onBranch) unknown = !isKnown(newSha);
        else if (rebase?.unknownBefore) unknown = true;
        if (onBranch) own.push(...(rebase?.made ?? []), ...(unknown ? [] : [newSha]));
        rebase = undefined;
        continue;
      }
      if (isNoOpReflogEntry(entry)) continue;
      const merges = isMergeReflogEntry(message, phase);
      // `git cherry-pick --ff` takes the commit itself when it can, like a merge that fast-forwards.
      const picksItself = message === 'cherry-pick: fast-forward';
      const makesCommit = !merges && !picksItself && /^(?:commit\b|cherry-pick\b|revert\b|am: )/.test(message);
      if (!onBranch && !rebase) {
        if (isKnown(oldSha) && (makesCommit || (merges && mergesKnown(oldSha, newSha)))) own.push(newSha);
        continue;
      }
      const fastForward = picksItself || /: (?:updating HEAD|Fast-forward)$/.test(message);
      // The `merge` command of an interactive rebase has the reflog name of a normal rebase step.
      if (merges || (phase === 'other' && isMergeCommit(newSha))) {
        // A fast-forward did not create `newSha`; it must itself already be known instead of a dropped merge.
        if (fastForward ? !isKnown(newSha) : !mergesKnown(oldSha, newSha)) unknown = true;
      } else if (fastForward || (phase !== 'other' && !makesCommit)) {
        // A reset or merge in an exec step can carry the name of a rebase step.
        unknown = !isKnown(newSha);
      }
      if (!unknown && !rebase?.unknownBefore) (rebase?.made ?? own).push(newSha);
    }
    return unknown;
  }

  /** True when the commit has more than one parent. */
  function isMergeCommit(sha: string): boolean {
    const line = gitOutput(config.repoRoot, 'rev-list', '--max-count=1', '--parents', sha);
    if (!line) throw new Error('missing_commit_for_amend_proof');
    return line.trim().split(/\s+/).length > 2;
  }

  /**
   * Whether an entry only made or amended a commit on the tip it left. `git revert` makes one as well, but a reset can carry that name
   * through GIT_REFLOG_ACTION, so the new commit must have the old tip as its only parent.
   */
  function isPlainCommitEntry({ oldSha, newSha, message }: HeadReflogEntry): boolean {
    if (/^commit(?::| \((?:initial|amend)\):)/.test(message)) return true;
    return message.startsWith('revert:')
      && gitOutput(config.repoRoot, 'rev-list', '--max-count=1', '--parents', newSha).trim() === `${newSha} ${oldSha}`;
  }

  /**
   * Prove a worker tip reached only by commits, reverts and amendments on its branch from originalSha.
   * The reflog must be contiguous to the current tip; any reset, checkout, merge, pull, cherry-pick or
   * unknown entry breaks the proof, and so does a rebase unless the caller checked its targets. Amending a merge commit
   * is never proof.
   */
  function provenAmendOnlyChain(
    entries: HeadReflogEntry[],
    boundary: number,
    originalSha: string,
    workerSha: string,
    rebasesChecked = false,
  ): boolean {
    const first = entries[boundary]!;
    let index = boundary;
    let cursor = originalSha;
    if (first.newSha === originalSha) {
      // This entry produced originalSha; the chain from the saved tip starts at the next entry.
      index = boundary + 1;
    } else if (first.oldSha !== originalSha) {
      return false;
    }
    for (; index < entries.length; index += 1) {
      const entry = entries[index]!;
      if (entry.oldSha !== cursor) return false;
      // `git stash` and `git reset --hard HEAD` record a reset that leaves HEAD where it was.
      if (isNoOpReflogEntry(entry)) continue;
      const phase = parseRebaseReflogPhase(entry.message);
      // A `--rebase-merges` topology rebuild emits non-no-op `rebase (reset)` entries. Callers that pass
      // `rebasesChecked` have already verified their destinations, so accept them unlike a plain reset.
      const topologyReset = phase === 'reset'
        && /(?:^| )\(reset\)$/.test(entry.message.slice(0, entry.message.indexOf(':')));
      const rebased = rebasesChecked && !['none', 'ambiguous'].includes(phase)
        && (phase !== 'reset' || topologyReset);
      if (!rebased && !isPlainCommitEntry(entry)) return false;
      if (entry.message.startsWith('commit (amend):') && isMergeCommit(entry.oldSha)) return false;
      cursor = entry.newSha;
    }
    return cursor === workerSha;
  }

  /**
   * Whether a worker tip that still contains originalSha may have taken a leader version that was dropped since,
   * without a worker reflog that reaches originalSha to show it. The leader's own reflog cannot settle that: it can
   * look complete after `reflog expire --expire-unreachable` pruned a publication and its rewind. ORIG_HEAD cannot
   * either: `git checkout -B` moves a branch without writing it, and a later reset overwrites it. A worker that has
   * new commits on a tip which the leader has or may have had therefore stays held until a manual merge.
   */
  function mayHaveTakenNewerLeader(leaderTip: string, originalSha: string, workerSha: string, leaderSha: string): boolean {
    if (workerSha === originalSha) return false;
    if (gitOutput(config.repoRoot, 'rev-list', '--max-count=1', '--merges', `${originalSha}..${workerSha}`) !== '') return true;
    // A linear history keeps originalSha through a move only if that leader version contained it. An amended, replaced or
    // rebased leader commit does not contain leaderTip and looks like the worker's own commit.
    return isAncestor(leaderTip, workerSha) || isAncestor(originalSha, leaderSha);
  }

  /**
   * Whether the worker tip is the result of the one rebase of originalSha onto target, without any commit on top: nothing
   * shows whether such a commit is the worker's own or one that a newer leader version had.
   * Without reflogs, a later rebase onto a newer leader version looks alike, because that version contains target too.
   * It leaves another tip in ORIG_HEAD, or puts the newer leader commits below the copies of the worker's commits.
   */
  function isResultOfRebase(target: string, originalSha: string, workerSha: string, worktreePath: string): boolean {
    if (workerSha === target) return true;
    let before: string;
    try {
      before = gitOutput(worktreePath, 'rev-parse', '--verify', '--quiet', 'ORIG_HEAD').trim();
    } catch (err) {
      if ((err as { status?: number }).status === 1) return false;
      throw err;
    }
    if (before !== originalSha) return false;
    // A rebase copy keeps the author, the author date and the subject, but `git commit -C` can copy those too, so
    // every original commit must have exactly one copy at the same position, in order. Equal patch ids leave out whitespace
    // and the place of the change, so applying the original again must give the copy. A conflict-resolved copy stays unproven
    // without a reflog.
    const range = (tip: string): string[] => gitOutput(
      config.repoRoot, 'rev-list', '--reverse', '--topo-order', `${target}..${tip}`,
    ).split('\n').filter(Boolean);
    const hasMerge = (tip: string): boolean => gitOutput(
      config.repoRoot, 'rev-list', '--max-count=1', '--min-parents=2', `${target}..${tip}`,
    ) !== '';
    if (hasMerge(workerSha) || hasMerge(originalSha)) return false;
    const originalCommits = range(originalSha);
    if (originalCommits.length === 0) return false;
    const workerCommits = range(workerSha);
    if (workerCommits.length !== originalCommits.length) return false;
    const originalPatches = patchSetNotIn(originalSha, target);
    const originalIds = originalCommits.map((sha) => originalPatches.byCommit.get(sha));
    if (originalIds.some((id) => !id)) return false;
    const workerPatches = patchSetNotIn(workerSha, target);
    if (originalIds.some((id, index) => workerPatches.byCommit.get(workerCommits[index]!) !== id)) return false;
    return originalCommits.every((sha, index) => isReplayOf(config.repoRoot, sha, workerCommits[index]!));
  }

  /**
   * Resolve the durable base after a rewrite. A proven landed target in the worker's history
   * authorizes only that real target, and only while every recorded target is in the leader's
   * history or was the worker's own; it never falls back to a stale snapshot. A target that never was in
   * the leader is not reported as landed: it can be the worker's unmerged work. The retired base is restored
   * only when the worker tip still contains the original commit and ancestry confirms it.
   * Throws when Git's data cannot be read; the caller then keeps the evidence. A reflog that cannot prove the
   * rewrite (malformed, expired before reaching originalSha, or showing a rewrite without reaching it) is reported
   * as `unproven`, because a rebase this process just ran can still be verified without it.
   */
  function resolveRewrittenBase(
    evidence: {
      baseSha?: string;
      originalSha: string;
      ontoSha?: string;
      observedOnto?: string;
      target?: string;
      mergeRetired?: MergeFence;
      /** The leader tip and reflog file seen with `originalSha`, when no rebase was seen. */
      leaderSha?: string;
      leaderLog?: string;
      seenLeader?: SeenLeader;
    },
    workerSha: string,
    leaderSha: string,
    worktreePath: string,
    workerBranch: string,
    options?: { skipPublicationCheck?: boolean; missingReflogUnproven?: boolean },
  ): { base?: string; landedOnto?: string; unproven?: true } {
    const merged = evidence.mergeRetired;
    if (merged && isAncestor(merged.originalSha, leaderSha)) {
      // The merge retired before this rebase is still in the leader, so an unchanged worker continues from its tip:
      // the older base could bring that work back after a later leader reset.
      if (isAncestor(merged.originalSha, workerSha)) evidence = { ...evidence, baseSha: merged.originalSha };
    } else if (merged && !options?.skipPublicationCheck && workerWasPublishedAndRemoved(merged, leaderSha)) {
      // Work that merge published and the leader then removed must not come back through this rewrite.
      return {};
    }
    // Work can have been published and removed again without a trace once Git has rewritten the leader's reflog. A worker
    // that only added commits still holds that work, so its older base proves nothing then.
    const leaderThen = { leaderSha: evidence.leaderSha ?? evidence.seenLeader?.leaderSha, leaderLog: evidence.leaderLog ?? evidence.seenLeader?.leaderLog };
    const publicationHidden = leaderThen.leaderLog !== undefined && !options?.skipPublicationCheck
      && !isAncestor(evidence.originalSha, leaderSha)
      && canHideUpdates(config.repoRoot, leaderBranchName, leaderThen.leaderLog);
    const entries = readReflog(worktreePath);
    if (!entries) return { unproven: true };
    if (entries.length === 0) {
      // A rewritten worker without a HEAD reflog has no proof for the rewrite; plain append-only work was
      // already proven by ancestry before reaching here.
      if (options?.missingReflogUnproven && !isAncestor(evidence.originalSha, workerSha)) return { unproven: true };
      // Without a reflog, a worker tip that still contains the original commit, but nothing the rebase target
      // would have added, shows that the rebase was refused, aborted or quit and rewrote nothing. The worker may
      // have committed since. The retired base then still holds while it reaches both tips and the leader keeps
      // the recorded onto.
      const { baseSha, originalSha, ontoSha, observedOnto: observed } = evidence;
      const target = evidence.target ?? observed;
      const unchanged = workerSha === originalSha;
      if (evidence.leaderSha && baseSha) {
        if (publicationHidden) return { unproven: true };
        // No rebase was seen. A worker that only added commits to the recorded tip keeps its base while the leader
        // also only added commits. A leader that moved back may have dropped work the worker holds, so that stays
        // unknown, also when it moved forward first and back to the saved tip afterwards.
        return isAncestor(originalSha, workerSha) && isAncestor(evidence.leaderSha, leaderSha)
          && isAncestor(baseSha, workerSha) && isAncestor(baseSha, leaderSha)
          && !mayHaveTakenNewerLeader(evidence.leaderSha, originalSha, workerSha, leaderSha)
          ? { base: baseSha }
          : {};
      }
      if (publicationHidden) return { unproven: true };
      const kept = unchanged || (target !== undefined && isAncestor(originalSha, workerSha)
        && (gitObjectMissing(config.repoRoot, target)
          || ((!isAncestor(target, workerSha) || isAncestor(target, originalSha))
            && !mayHaveTakenNewerLeader(target, originalSha, workerSha, leaderSha))));
      if (kept && baseSha && ontoSha) {
        return isAncestor(baseSha, workerSha) && isAncestor(baseSha, leaderSha) && isAncestor(ontoSha, leaderSha)
          ? { base: baseSha }
          : {};
      }
      if (unchanged) return {};
      // After an actual rewrite, accept only the real onto this owner read from the active rebase
      // state directory, validated against both tips.
      if (!observed || !isAncestor(observed, workerSha) || !isAncestor(observed, leaderSha)) return {};
      if (!isResultOfRebase(observed, originalSha, workerSha, worktreePath)) return {};
      return { landedOnto: observed, base: observed };
    }
    if (!entries.some((entry) => entry.oldSha === evidence.originalSha || entry.newSha === evidence.originalSha)) {
      // A partially expired reflog may still have entries after the saved tip without reaching it. An append-only
      // handoff is still proven by the saved tip and leader witness while the surviving entries show no rewrite; a
      // rewrite it cannot attribute leaves the outcome unproven.
      if (reflogEntriesShowRewrite(entries)) return { unproven: true };
      const { baseSha, originalSha, leaderSha: savedLeaderSha } = evidence;
      if (!savedLeaderSha || !baseSha || publicationHidden) return { unproven: true };
      return isAncestor(originalSha, workerSha) && isAncestor(savedLeaderSha, leaderSha)
        && isAncestor(baseSha, workerSha) && isAncestor(baseSha, leaderSha)
        && !mayHaveTakenNewerLeader(savedLeaderSha, originalSha, workerSha, leaderSha)
        ? { base: baseSha }
        : { unproven: true };
    }
    /** The saved base after the worker rewrote its own commits, while the leader neither has nor had them. */
    const baseOfOwnRewrite = (): { base?: string; unproven?: true } => {
      const { baseSha, originalSha, leaderSha: savedLeaderSha, leaderLog } = evidence;
      if (!baseSha || !savedLeaderSha) return { unproven: true };
      if (!isAncestor(baseSha, workerSha) || !isAncestor(baseSha, leaderSha)) return { unproven: true };
      // If the saved original is already in the leader, the rewritten branch cannot reuse the older base safely.
      if (isAncestor(originalSha, leaderSha)) return { unproven: true };
      if (!options?.skipPublicationCheck
        && workerWasPublishedAndRemoved({ originalSha, ontoSha: savedLeaderSha, leaderLog }, leaderSha)) {
        return {};
      }
      return { base: baseSha };
    };
    const formerLeaderShas = [evidence.ontoSha, evidence.observedOnto].filter((sha) => sha !== undefined);
    const proof = provenRebaseTargets(entries, evidence.originalSha, workerSha, leaderSha, workerBranch, formerLeaderShas);
    if (!proof) {
      // The worker can have discarded the saved tip for a commit the leader still has or for an own earlier one, and then only committed.
      const plain = evidence.baseSha
        ? baseBelowPlainCommits({ baseSha: evidence.baseSha, originalSha: evidence.originalSha }, workerSha, leaderSha, worktreePath)
        : undefined;
      if (plain?.rewound) return baseOfOwnRewrite();
      if (!plain?.base || !plain.landed) return { unproven: true };
      // A reset can leave removed published work staged, and the next commit then has it again.
      const { originalSha } = evidence;
      const { leaderSha: savedLeaderSha, leaderLog } = leaderThen;
      if (savedLeaderSha && !options?.skipPublicationCheck && !isAncestor(originalSha, leaderSha)
        && hasWorkAgain(originalSha, plain.base, workerSha)
        && (publicationHidden
          || workerWasPublishedAndRemoved({ originalSha, ontoSha: savedLeaderSha, leaderLog }, leaderSha))) return { unproven: true };
      return { base: plain.base };
    }
    if (proof.amended) return baseOfOwnRewrite();
    // The last leader commit a rebase targeted that is still in the worker's history is the base the rewrite landed on.
    let landed: string | undefined;
    for (const target of proof.fromLeader) {
      if (isAncestor(target, workerSha)) landed = target;
    }
    if (landed) {
      // The rebase can have copied work that was published and then removed from the leader. Only commits made on the
      // landed target after the rebase can be new, and only if they do not have that work again.
      const { originalSha } = evidence;
      const { leaderSha: savedLeaderSha, leaderLog } = leaderThen;
      if (savedLeaderSha && !options?.skipPublicationCheck && !isAncestor(originalSha, leaderSha)) {
        const at = entries.map((entry) => entry.newSha).lastIndexOf(landed);
        const onlyNew = at >= 0 && entries.slice(at + 1).every(isPlainCommitEntry)
          && !hasWorkAgain(originalSha, landed, workerSha);
        if (!onlyNew && (publicationHidden
          || workerWasPublishedAndRemoved({ originalSha, ontoSha: savedLeaderSha, leaderLog }, leaderSha))) return { unproven: true };
      }
      return { landedOnto: landed, ...(proof.allProven ? { base: landed } : {}) };
    }
    if (!proof.allProven) return {};
    if (evidence.ontoSha && isAncestor(evidence.ontoSha, workerSha)) {
      return {
        landedOnto: evidence.ontoSha,
        ...(isAncestor(evidence.ontoSha, leaderSha) ? { base: evidence.ontoSha } : {}),
      };
    }
    if (!evidence.baseSha) return {};
    if (proof.ownRewrite) return baseOfOwnRewrite();
    if (isAncestor(evidence.originalSha, workerSha)
        && isAncestor(evidence.baseSha, workerSha)
        && isAncestor(evidence.baseSha, leaderSha)) {
      return publicationHidden ? { unproven: true } : { base: evidence.baseSha };
    }
    return {};
  }

  /**
   * Resolve a base fenced while registration could not read the worktree's rebase state.
   * An active rebase of the unchanged branch adopts it for the normal rewrite check; otherwise the HEAD reflog
   * must prove the base still reaches the current tips without a rewrite that dropped leader work.
   */
  function resolvePendingRegistrationBase(
    entry: WorkerEntry,
    tips: WorkerTips,
    rebaseDir: string | undefined,
  ): void {
    const pending = entry.pendingBase;
    if (!pending) return;
    if (rebaseDir) {
      if (tips.workerSha === pending.originalSha) {
        // Without a leader reflog a merge fence could never be lifted. This evidence still shows whether one was made since.
        if (pending.leaderSha && pending.leaderLog === NO_FILE) return;
        // The branch has not moved since registration, so the active rebase is the first possible rewrite.
        if (pending.leaderSha && pending.leaderLog) {
          // The leader can have published and removed the saved tip since. Like a base retired before a merge, this one
          // takes that check through the rebase, also when the worker aborts it.
          entry.retiredBase ??= {
            baseSha: pending.baseSha, originalSha: pending.originalSha, ontoSha: pending.leaderSha, leaderLog: pending.leaderLog, kind: 'merge',
          };
        } else {
          entry.baseSha = pending.baseSha;
        }
        entry.pendingBase = undefined;
      }
      // A branch that moved while no owner watched keeps the pending evidence until the active rebase resolves:
      // the rebase can abort back to the saved work, land on it, or fail entirely.
      return;
    }
    try {
      const resolved = resolveRewrittenBase(
        pending,
        tips.workerSha,
        tips.leaderSha,
        entry.workerWorktreePath,
        entry.workerBranch,
      );
      // A reflog that cannot prove the rewrite yet cannot settle the pending base; keep it fenced for the next poll.
      if (resolved.unproven) return;
      if (resolved.base) {
        entry.baseSha = resolved.base;
        entry.pendingBase = undefined;
        entry.retiredBase = undefined;
        if (resolved.landedOnto) entry.rebaseBaseSha = resolved.landedOnto;
        if (config.instanceId) persistState();
      }
      // Without a proven base, keep the pending evidence fenced for the next poll, drain or owner.
    } catch {
      // Transient Git read failure: keep the fenced base for the next poll or drain.
    }
  }

  /**
   * Retry a base retired before a rewrite. It stays out of `baseSha` (never merges on
   * inherited evidence) and is restored only once the original tip and ancestry confirm it.
   */
  function reconcileRetiredBase(entry: WorkerEntry, wtPath: string): boolean {
    let pending = entry.retiredBase;
    if (!pending || !isCurrentWorker(entry)) return false;
    let rebaseDir: string | undefined;
    try {
      rebaseDir = rebaseStateDir(wtPath);
    } catch {
      return false;
    }
    if (rebaseDir) {
      adoptRebase(entry, rebaseDir);
      if (entry.rebase && !entry.rebase.baseSha) entry.rebase.baseSha = pending.baseSha;
      return false;
    }
    try {
      const workerSha = gitRevParseHead(config.repoRoot, entry.workerBranch);
      const leaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
      if (pending.completed && pending.kind !== 'merge') {
        // This owner ran the rebase cleanly while the leader stayed on `ontoSha`. Once the worker and leader
        // still contain that target, the completed attempt proves the rewrite without a HEAD reflog.
        const landed = isAncestor(pending.ontoSha, workerSha) && isAncestor(pending.ontoSha, leaderSha);
        pending = landed
          ? { ...pending, observed: true, completed: undefined }
          : { ...pending, completed: undefined };
        entry.retiredBase = pending;
        if (config.instanceId) persistState();
      }
      if (pending.kind === 'merge') {
        const resolved = resolveMergeRetiredBase(pending, workerSha, leaderSha, wtPath, entry.workerBranch);
        if (resolved.unproven) return false;
        if (resolved.base) {
          entry.baseSha = resolved.base;
          entry.retiredBase = undefined;
          entry.pendingBase = undefined;
          if (config.instanceId) persistState();
          return true;
        }
        // The leader rewound or the worker was published and removed: keep the base unknown for good.
        // An inconclusive Git read throws above and keeps the retired evidence for a later poll.
        entry.retiredBase = undefined;
        if (config.instanceId) persistState();
        return false;
      }
      const observedOnto = entry.rebase && entry.rebase.originalSha === pending.originalSha
        ? entry.rebase.onto
        : pending.observed ? pending.ontoSha : undefined;
      const resolved = resolveRewrittenBase(
        {
          ...pending,
          ...(observedOnto ? { observedOnto } : {}),
        },
        workerSha,
        leaderSha,
        wtPath,
        entry.workerBranch,
      );
      // A reflog that cannot prove the outcome keeps the retired evidence for a later poll.
      if (resolved.unproven) return false;
      if (resolved.base) {
        entry.baseSha = resolved.base;
        if (resolved.landedOnto) entry.rebaseBaseSha = resolved.landedOnto;
        entry.retiredBase = undefined;
        entry.pendingBase = undefined;
        // This outcome also settles the rebase: a second check could only lose the base to a failed read.
        entry.rebase = undefined;
        if (config.instanceId) persistState();
        return true;
      }
      if (resolved.landedOnto) entry.rebaseBaseSha = resolved.landedOnto;
    } catch {
      // Transient Git read failure: keep the evidence for the next poll or drain.
    }
    return false;
  }

  /**
   * A base retired before a scratch merge may be reused only while the leader did not rewind,
   * the base still reaches both tips, the worker was not published and then removed, and a worker
   * that changed since retirement did not rewrite or gain commits the leader later removed.
   */
  function resolveMergeRetiredBase(
    evidence: RetiredBaseEvidence,
    workerSha: string,
    leaderSha: string,
    wtPath: string,
    workerBranch: string,
    publishedInProcess?: boolean,
  ): { base?: string; unproven?: true } {
    if (!isAncestor(evidence.ontoSha, leaderSha)) return {};
    if (!isAncestor(evidence.baseSha, workerSha) || !isAncestor(evidence.baseSha, leaderSha)) return {};
    const published = isAncestor(evidence.originalSha, leaderSha);
    if (published) {
      // The leader already contains the worker tip this base was retired for: the merge
      // was published. Never restore the older base; anchor the worker at the published
      // tip so a later leader rewind cannot bring deliberately removed work back.
      if (!isAncestor(evidence.originalSha, workerSha)) return {};
      evidence = { ...evidence, baseSha: evidence.originalSha };
    } else if (publishedInProcess !== false && workerWasPublishedAndRemoved(evidence, leaderSha)) {
      return {};
    }
    if (workerSha === evidence.originalSha) return { base: evidence.baseSha };
    // The worker tip changed while no owner watched. A worker that gained a commit the leader has since
    // removed must not restore the base; merging it would bring that removed work back.
    if (formerLeaderCommit({ workerSha, leaderSha }) || workerMergedOutsideLeader(evidence.originalSha, workerSha, leaderSha)) {
      // The leader can restore such a commit, so the published tip is kept for a later check.
      return published ? { unproven: true } : {};
    }
    if (isAncestor(evidence.originalSha, workerSha)) {
      const plain = baseBelowPlainCommits(evidence, workerSha, leaderSha, wtPath);
      // Without a worker reflog, a worker moved onto a leader that published this tip and withdrew it looks plain too.
      if (plain?.base && readReflog(wtPath)?.length === 0
        && mayHaveTakenNewerLeader(evidence.ontoSha, evidence.originalSha, workerSha, leaderSha)) return { unproven: true };
      if (plain) return plain;
    }
    // A rewritten worker needs the HEAD reflog rewrite proof instead of inherited ancestry.
    const resolved = resolveRewrittenBase(
      {
        baseSha: evidence.baseSha,
        originalSha: evidence.originalSha,
        ontoSha: evidence.ontoSha,
        leaderSha: evidence.ontoSha,
        mergeRetired: mergeFenceOf(evidence),
      },
      workerSha,
      leaderSha,
      wtPath,
      workerBranch,
      { skipPublicationCheck: publishedInProcess === false, missingReflogUnproven: true },
    );
    if (resolved.base) return { base: resolved.base };
    // Missing or inconclusive rewrite proof keeps the evidence and holds the worker.
    return { unproven: true };
  }

  /**
   * The base of a worker that, by its HEAD reflog, only committed, reverted or amended since originalSha. A rebase that was aborted
   * changed nothing. A reset, checkout or fast-forward to a commit the leader still has discards what came before, so that
   * commit is the base if only commits follow, and `landed` is set. Any other move is unproven; `rewound` tells that it went
   * back to an own commit that the leader does not have: one between the base and originalSha, or one made since. Undefined when the reflog cannot reach originalSha
   * or shows another rebase, so the normal rewrite proof decides. Entries that Git expired can have been resets, so a gap is
   * no proof either.
   */
  function baseBelowPlainCommits(
    { baseSha, originalSha }: Pick<RetiredBaseEvidence, 'baseSha' | 'originalSha'>, workerSha: string, leaderSha: string, wtPath: string,
  ): { base?: string; landed?: true; unproven?: true; rewound?: true } | undefined {
    const entries = readReflog(wtPath);
    if (!entries) return { unproven: true };
    if (entries.length === 0) return { base: baseSha };
    const boundary = entries.findIndex((entry) => entry.oldSha === originalSha || entry.newSha === originalSha);
    if (boundary < 0) return undefined;
    // The entry that made originalSha can have expired. The first one left then already moved the worker away from it.
    const since = entries.slice(entries[boundary]!.newSha === originalSha ? boundary + 1 : boundary);
    const rest: HeadReflogEntry[] = [];
    let start: number | undefined;
    for (const entry of since) {
      if (isNoOpReflogEntry(entry)) continue;
      const phase = parseRebaseReflogPhase(entry.message);
      if (phase === 'abort' && start !== undefined && entry.newSha === rest[start]!.oldSha) {
        rest.length = start;
        start = undefined;
        continue;
      }
      if (phase === 'start') start = rest.length;
      else if (phase === 'finish') start = undefined;
      rest.push(entry);
    }
    const reachesWorker = (from: string, made: HeadReflogEntry[]): boolean => {
      let cursor = from;
      for (const entry of made) {
        if (!isPlainCommitEntry(entry) || entry.oldSha !== cursor) return false;
        cursor = entry.newSha;
      }
      return cursor === workerSha;
    };
    const others = rest.filter((entry) => !isPlainCommitEntry(entry));
    if (others.length === 0) return reachesWorker(originalSha, rest) ? { base: baseSha } : { unproven: true };
    if (others.every((entry) => !['none', 'reset', 'ambiguous'].includes(parseRebaseReflogPhase(entry.message)))) return undefined;
    const lastMove = others[others.length - 1]!;
    const landed = lastMove.newSha;
    if (!reachesWorker(landed, rest.slice(rest.indexOf(lastMove) + 1))) return { unproven: true };
    if (!isAncestor(landed, leaderSha)) {
      const made = new Set<string>();
      const isOwn = (sha: string): boolean => isAncestor(baseSha, sha) && (made.has(sha) || isAncestor(sha, originalSha));
      let cursor = originalSha;
      let onOwn = true;
      for (const entry of rest.slice(0, rest.indexOf(lastMove))) {
        onOwn &&= entry.oldSha === cursor;
        if (!isPlainCommitEntry(entry)) onOwn = isOwn(entry.newSha);
        else if (onOwn) made.add(entry.newSha);
        cursor = entry.newSha;
      }
      return isOwn(landed) ? { unproven: true, rewound: true } : { unproven: true };
    }
    // Amending the leader's own commit would leave it out of the worker's history.
    return isAncestor(landed, workerSha) ? { base: landed, landed: true } : { unproven: true };
  }

  /**
   * Whether the worker's changes on top of `landed` touch a file that the work of `originalSha` changed, or repeat one of
   * its changed lines or files elsewhere, such as after a reset that left the work staged and a rename.
   */
  function hasWorkAgain(originalSha: string, landed: string, workerSha: string): boolean {
    const changesOf = (range: string[]): Set<string> => {
      const changes = new Set<string>();
      const raw = gitOutputOfAnySize(config.repoRoot, 'diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-relative', '--ignore-submodules=none', ...range).split('\0');
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const blob = raw[i]!.split(' ')[3]!;
        changes.add(`path ${raw[i + 1]}`);
        if (!/^0+$/.test(blob)) changes.add(`blob ${blob}`);
      }
      let inHunk = false;
      // `--text`: a `-diff` attribute must not hide the lines.
      const patch = gitOutputOfAnySize(config.repoRoot, 'diff', '-U0', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-relative', '--ignore-submodules=none', ...range);
      for (const line of patch.split('\n')) {
        if (line.startsWith('diff --git ')) inHunk = false;
        else if (line.startsWith('@@ ')) inHunk = true;
        else if (inHunk && /^[+-]/.test(line) && isTellingLine(line.slice(1).trim())) changes.add(line[0] + line.slice(1).trim());
      }
      return changes;
    };
    const work = changesOf([`${landed}...${originalSha}`]);
    return Array.from(changesOf([landed, workerSha])).some((change) => work.has(change));
  }

  /** True when a merge on the worker branch brought in commits the leader no longer contains. */
  function workerMergedOutsideLeader(originalSha: string, workerSha: string, leaderSha: string): boolean {
    const merges = gitOutput(config.repoRoot, 'rev-list', '--merges', '--parents', `${originalSha}..${workerSha}`);
    if (!merges) return false;
    for (const line of merges.split('\n')) {
      const parents = line.trim().split(/\s+/).slice(1);
      for (const parent of parents) {
        if (!isAncestor(originalSha, parent) && !isAncestor(parent, leaderSha)) return true;
      }
    }
    return false;
  }

  /**
   * True when the leader reflog shows a commit that contained both the merged worker and the old leader tip.
   * Throws when the reflog cannot answer: it is empty (disabled/expired), misses the retirement snapshot ontoSha,
   * or cannot be read. The caller then keeps the retired evidence for a later poll instead of restoring or
   * dropping the base on incomplete evidence.
   *
   * A reflog entry whose commit object was pruned (verified with git cat-file, not a read error) cannot prove
   * publication either. Entries older than the retirement snapshot ontoSha cannot have published this worker
   * after retirement, so a pruned old tip is normal gc and is skipped. A pruned candidate newer than ontoSha is
   * real doubt and stays inconclusive (throws) so missing evidence never authorizes restoring the base. So is a reflog
   * that Git has rewritten since a scratch merge started: the publication can have been expired from it without a gap.
   */
  function workerWasPublishedAndRemoved(evidence: MergeFence, leaderSha: string): boolean {
    const entries = gitOutput(
      config.repoRoot,
      'reflog',
      'show',
      '--format=%H',
      `refs/heads/${leaderBranchName}`,
    ).split('\n').filter(Boolean);
    const ontoIndex = entries.lastIndexOf(evidence.ontoSha);
    if (ontoIndex < 0) {
      // The reflog cannot prove whether the worker was published and removed. Throw so the caller keeps the
      // retirement evidence instead of dropping it while the proof is missing.
      throw new Error('leader reflog cannot prove the worker was not published');
    }
    for (let index = 0; index < entries.length; index += 1) {
      const sha = entries[index];
      if (sha === leaderSha) continue;
      let matched: boolean;
      try {
        matched = isAncestor(evidence.originalSha, sha) && isAncestor(evidence.ontoSha, sha);
      } catch (error) {
        const originalMissing = gitObjectMissing(config.repoRoot, evidence.originalSha);
        const ontoMissing = gitObjectMissing(config.repoRoot, evidence.ontoSha);
        const entryMissing = gitObjectMissing(config.repoRoot, sha);
        if (!originalMissing && !ontoMissing && !entryMissing) throw error;
        if (originalMissing || ontoMissing || index < ontoIndex) throw error;
        // A pruned older reflog entry cannot prove publication; gc must not block the worker forever.
        continue;
      }
      if (matched) return true;
    }
    if (evidence.leaderLog && !isSameReflogFile(evidence.leaderLog, leaderReflogFileId(config.repoRoot, leaderBranchName))) {
      throw new Error('leader reflog was rewritten and cannot prove the worker was not published');
    }
    return false;
  }

  /** Restore or drop the base retired before a scratch merge once the attempt leaves Git. */
  function settleMergeBaseAfterAttempt(
    entry: WorkerEntry,
    evidence: RetiredBaseEvidence | undefined,
    publicationUndone: boolean,
    published: boolean,
    publicationUnknown: boolean,
    committed: boolean,
  ): void {
    if (committed) return;
    if (!evidence || publicationUndone || published) {
      // Once the leader ref moved to the merge commit, never restore the old pre-merge base:
      // a later rewind of the leader must not turn the removed worker history mergeable again.
      // The published tip is safe to keep: it counts only while the leader still contains it.
      entry.baseSha = published && !publicationUndone ? evidence?.originalSha : undefined;
      entry.retiredBase = undefined;
      entry.pendingBase = undefined;
      return;
    }
    if (publicationUnknown) {
      // The leader ref may have moved, but a Git read failed before that could be proven.
      // Keep the retirement evidence for a later poll instead of restoring the old base.
      entry.baseSha = undefined;
      entry.retiredBase = evidence;
      return;
    }
    try {
      const workerSha = gitRevParseHead(config.repoRoot, entry.workerBranch);
      const leaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
      // This attempt did not commit or publish its merge: do not lose the base when reflogs are off.
      const resolved = resolveMergeRetiredBase(
        evidence, workerSha, leaderSha, entry.workerWorktreePath, entry.workerBranch, false,
      );
      if (resolved.unproven) {
        entry.baseSha = undefined;
        entry.retiredBase = evidence;
        return;
      }
      entry.baseSha = resolved.base;
      entry.retiredBase = undefined;
      entry.pendingBase = undefined;
    } catch {
      // A transient Git read failure keeps the persisted evidence for reconcileRetiredBase().
      entry.baseSha = undefined;
      entry.retiredBase = evidence;
    }
  }

  /** Why host git must not run in a worker worktree; an unreadable `.git` refuses that worker without failing the others. */
  function refusedWorktreeGit(wtPath: string): string | undefined {
    try {
      return untrustedWorktreeGit(config.repoRoot, wtPath);
    } catch {
      return 'an unreadable path';
    }
  }

  async function fanOutRebase(triggeringWorker: string): Promise<void> {
    for (const other of workers.values()) {
      if (stopped || !ownsService()) return;
      if (other.workerName === triggeringWorker) continue;
      const wtPath = other.workerWorktreePath;
      const foreign = refusedWorktreeGit(wtPath);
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

        // Retire the persisted base before Git rewrites the branch: an owner exit before the
        // replacement is verified must not leave the inherited base for a successor to merge.
        const baseBeforeRebase = other.baseSha;
        const retiredBeforeRebase = other.retiredBase;
        other.baseSha = undefined;
        other.retiredBase = baseBeforeRebase
          ? {
            baseSha: baseBeforeRebase, originalSha: tips.workerSha, ontoSha: tips.leaderSha, kind: 'rebase',
            target: tips.leaderSha, ...seenLeaderOf(tips.leaderSha, undefined),
          }
          : retiredBeforeRebase;
        if (config.instanceId) {
          try {
            persistState(other);
          } catch (error) {
            other.baseSha = baseBeforeRebase;
            other.retiredBase = retiredBeforeRebase;
            await logEvent({
              type: 'rebase_start_failed',
              worker: other.workerName,
              reason: `base retirement persist failed: ${error instanceof Error ? error.message : String(error)}`,
            });
            continue;
          }
        }
        try {
          // pre-rebase hooks receive the upstream name. Verify against its snapshot afterward.
          gitOutput(wtPath, 'rebase', leaderBranchName);
        } catch (err) {
          const stateDir = rebaseStateDir(wtPath);
          rebaseActive = Boolean(stateDir);
          if (!stateDir) {
            // Git refused to start the rebase and left the branch unchanged: verify before restoring.
            reconcileRetiredBase(other, wtPath);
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
            const pendingBase = baseBeforeRebase ?? other.retiredBase?.baseSha;
            const savedEvidence = other.retiredBase;
            other.rebase = {
              originalSha: tips.workerSha,
              leaderSha: tips.leaderSha,
              ...(pendingBase ? { baseSha: pendingBase } : {}),
              ...(savedEvidence ? { evidence: savedEvidence } : {}),
            };
            let observed = false;
            try {
              const candidateOnto = readFileSync(join(stateDir, 'onto'), 'utf-8').trim();
              const originalSha = readFileSync(join(stateDir, 'orig-head'), 'utf-8').trim();
              if (OBJECT_SHA.test(candidateOnto) && originalSha === tips.workerSha) {
                observed = true;
                onto = candidateOnto;
                other.rebase.onto = candidateOnto;
                const saved = other.retiredBase ?? other.rebase.evidence;
                const fence = saved?.kind === 'merge'
                  ? mergeFenceOf(saved)
                  : saved?.mergeRetired;
                if (pendingBase) {
                  const next: RetiredBaseEvidence = {
                    baseSha: pendingBase, originalSha: tips.workerSha, ontoSha: candidateOnto, kind: 'rebase',
                    observed: true, target: candidateOnto,
                    ...(fence ? { mergeRetired: fence } : {}),
                    ...(saved?.seenLeader ? { seenLeader: saved.seenLeader } : {}),
                  };
                  other.retiredBase = next;
                  other.rebase.evidence = next;
                  if (config.instanceId) persistState();
                }
              }
            } catch {
              // A failed or incomplete rebase may not have written both files.
            }
            // The files are read again while the rebase runs until both are readable and match.
            if (!observed) other.rebase.incomplete = true;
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

        if (baseBeforeRebase && other.retiredBase) {
          // Git completed this clean rebase. Retain the completed attempt before any later read so missing proof
          // can retry verification: without HEAD reflogs this owner is the only proof it landed on the target.
          other.retiredBase = { ...other.retiredBase, completed: true };
          if (config.instanceId) persistState();
          try {
            if (gitRevParseHead(config.repoRoot, leaderBranchName) !== tips.leaderSha) {
              // The leader moved during the rebase, so this clean attempt did not land on the recorded target.
              other.retiredBase = { ...other.retiredBase, completed: undefined };
              if (config.instanceId) persistState();
            }
          } catch {
            // A missing leader read keeps the completed attempt for the next verification.
          }
        }
        const rebased = readTips(other);
        if (baseBeforeRebase && other.retiredBase) {
          const landed = rebased.leaderSha === tips.leaderSha
            && isAncestor(tips.leaderSha, rebased.workerSha);
          if (landed || other.retiredBase.completed) {
            // The leader did not move, so this clean rebase landed on the recorded target. Save that before the
            // reflog is read: without HEAD reflogs, a later poll or a successor has no other proof. A completed
            // attempt that no longer matches the live tips is dropped instead of being trusted later.
            other.retiredBase = landed
              ? { ...other.retiredBase, observed: true, completed: undefined }
              : { ...other.retiredBase, completed: undefined };
            if (config.instanceId) persistState();
          }
        }
        const rebaseEvidence = other.retiredBase ?? {
          originalSha: tips.workerSha,
          ontoSha: tips.leaderSha,
          ...(baseBeforeRebase ? { baseSha: baseBeforeRebase } : {}),
        };
        const resolved = resolveRewrittenBase(
          rebaseEvidence,
          rebased.workerSha,
          rebased.leaderSha,
          wtPath,
          other.workerBranch,
        );
        if (resolved.base) {
          other.baseSha = resolved.base;
          other.retiredBase = undefined;
          other.pendingBase = undefined;
        }
        if (resolved.landedOnto) other.rebaseBaseSha = resolved.landedOnto;
        // With core.logAllRefUpdates=false there is no HEAD reflog to prove the target on later recovery.
        // Within this process we just rebased and re-read the tips: accept the snapshot only when the leader
        // did not move and its tip is an ancestor of the rebased branch. Recovery after a restart stays unknown.
        // A reflog that cannot prove the rewrite must not be treated as an absent reflog.
        const headReflog = resolved.unproven || resolved.base ? undefined : readReflog(wtPath);
        if (!resolved.unproven && !resolved.base && (!headReflog || headReflog.length === 0)
            && rebased.leaderSha === tips.leaderSha
            && isAncestor(tips.leaderSha, rebased.workerSha)) {
          other.baseSha = tips.leaderSha;
          other.rebaseBaseSha = tips.leaderSha;
          other.retiredBase = undefined;
          other.pendingBase = undefined;
        }
        observeTip(other, rebased.workerSha);
        other.lastCheckedLeaderSha = undefined;
        // Save only the verified replacement; a failed verification keeps the base retired.
        if (config.instanceId) persistState();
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

  // Every lease is released through this bounded retry so a failed git/ledger write cannot
  // throw out of a timer or promise, and the same lease is never released twice.
  const MERGE_LEASE_RELEASE_ATTEMPTS = 4;
  const pendingLeaseReleases = new Map<string, { attempts: number; timer?: ReturnType<typeof setTimeout> }>();
  function reportLeaseReleaseFailure(error: unknown): void {
    try {
      process.stderr.write(
        `[team/merge-orchestrator] harness merge lease release failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    } catch {
      // best-effort report
    }
  }
  function releaseLeaseOnce(lease: string): boolean {
    try {
      removeHarnessMergeAttributes(config.repoRoot, lease);
      const pending = pendingLeaseReleases.get(lease);
      if (pending?.timer !== undefined) clearTimeout(pending.timer);
      pendingLeaseReleases.delete(lease);
      return true;
    } catch (error) {
      const pending = pendingLeaseReleases.get(lease) ?? { attempts: 0 };
      pending.attempts += 1;
      pendingLeaseReleases.set(lease, pending);
      reportLeaseReleaseFailure(error);
      return false;
    }
  }
  function scheduleLeaseReleaseRetry(lease: string): void {
    const pending = pendingLeaseReleases.get(lease);
    if (!pending || pending.timer !== undefined) return;
    if (pending.attempts >= MERGE_LEASE_RELEASE_ATTEMPTS) return;
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      if (!releaseLeaseOnce(lease)) scheduleLeaseReleaseRetry(lease);
    }, Math.min(Math.max(1, pollIntervalMs), 1_000));
  }
  function releaseLeaseWithRetry(lease: string): boolean {
    if (releaseLeaseOnce(lease)) return true;
    scheduleLeaseReleaseRetry(lease);
    return false;
  }

  async function processWorker(entry: WorkerEntry, deadline?: number): Promise<PendingReason | undefined> {
    // Each attempt holds its own lease, so a merge the drain timeout left running keeps the attributes until it ends.
    const lease = configureHarnessMergeAttributes(config.repoRoot);
    try {
      return await processWorkerLocked(entry, deadline);
    } finally {
      releaseLeaseWithRetry(lease);
    }
  }

  async function processWorkerLocked(entry: WorkerEntry, deadline?: number): Promise<PendingReason | undefined> {
    return mutex(async () => {
      const initialGate = processGate(entry, deadline);
      if (!initialGate.run) return initialGate.reason;
      // The worker can rewrite its .git file; host git in its worktree would then read a foreign repository's config and hooks.
      const foreign = refusedWorktreeGit(entry.workerWorktreePath);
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

      let wasPaused: boolean;
      try {
        wasPaused = entry.rebase !== undefined || isHookPaused(wtPath);
      } catch (err) {
        // Only this worker waits until its pause marker is readable again.
        entry.consecutiveFailures += 1;
        await logEvent({
          type: 'commit_observed',
          worker: entry.workerName,
          reason: `pause_check_failed:${err instanceof Error ? err.message : String(err)}`,
        });
        return 'worker-base-unknown';
      }
      const idle = !draining && workerSha === entry.lastObservedSha && !wasPaused
        && entry.retiredBase === undefined && entry.pendingBase === undefined;
      let mergeBaseEvidence: RetiredBaseEvidence | undefined;
      let mergeBaseCleared = false;
      let mergePublicationUndone = false;
      let mergePublished = false;
      let mergePublicationUnknown = false;
      let mergeCommitted = false;
      try {
        if (workerSha !== entry.lastObservedSha || !entry.observedLeaderLog) {
          entry.observedLeaderLog = leaderReflogFileId(config.repoRoot, leaderBranchName);
        }
        const tips = { workerSha, leaderSha: gitRevParseHead(config.repoRoot, leaderBranchName) };
        entry.observedLeaderSha = tips.leaderSha;
        if (idle && !entry.noticeOwed && tips.leaderSha === entry.lastCheckedLeaderSha) return;

        if (observeTip(entry, workerSha)) {
          await logEvent({ type: 'commit_observed', worker: entry.workerName, data: { sha: workerSha } });
          const gate = processGate(entry, deadline);
          if (!gate.run) return gate.reason;
          if (!tipsMatch(entry, tips)) return 'worker-base-unknown';
        }

        if (entry.retiredBase) reconcileRetiredBase(entry, wtPath);
        const rebaseDir = rebaseStateDir(wtPath);
        if (rebaseDir) {
          if (entry.pendingBase) resolvePendingRegistrationBase(entry, tips, rebaseDir);
          adoptRebase(entry, rebaseDir);
          if (isAncestor(workerSha, tips.leaderSha) || isInheritedTip(entry, workerSha)) {
            entry.withdrawnReported = false;
            entry.withdrawnBaseSha = undefined;
            return;
          }
          return 'rebase-in-progress';
        }
        if (!wasPaused && entry.pendingBase) resolvePendingRegistrationBase(entry, tips, undefined);
        if (wasPaused) {
          await handleRebaseResolution(entry, workerSha, deadline);
          const gate = processGate(entry, deadline);
          if (!gate.run) return gate.reason;
          if (!tipsMatch(entry, tips)) return 'worker-base-unknown';
          if (isHookPaused(wtPath) || rebaseStateDir(wtPath)) return 'rebase-in-progress';
          if (entry.retiredBase) reconcileRetiredBase(entry, wtPath);
          // Resolve the registration fence after the finished rebase has settled its own base evidence.
          if (entry.pendingBase) resolvePendingRegistrationBase(entry, tips, rebaseStateDir(wtPath));
        }

        const status = workerStatus(entry, tips);
        await applyWithdrawnStatus(entry, status, tips, true);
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
        const previewGate = processGate(entry, deadline);
        if (!previewGate.run) return previewGate.reason;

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
        const mergeGate = processGate(entry, deadline);
        if (!mergeGate.run) return mergeGate.reason;

        // Checkout can run a hook. Check the worker phase again at the actual merge.
        // The merger is detached: the leader sha is the base. The merge commit reaches the leader below.
        // canMerge retires the persisted base before the merge rewrites the branch; every exit
        // goes through settleMergeBaseAfterAttempt() so a forward leader move does not lose the base.
        const result = mergeWorkerBranch(entry.workerBranch, tips.leaderSha, mergerPath, {
          ...tips,
          hooksPath: leaderHooksPath(config.repoRoot, leaderBranchName),
          canMerge: () => {
            if (isHookPaused(wtPath) || rebaseStateDir(wtPath) || !canProcess(entry, deadline)) return false;
            // Git may move the merged tip even if reading the merge result fails.
            if (config.instanceId) {
              const previousRetired = entry.retiredBase;
              if (entry.baseSha) {
                const leaderLog = leaderReflogFileId(config.repoRoot, leaderBranchName);
                const evidence: RetiredBaseEvidence = {
                  baseSha: entry.baseSha,
                  originalSha: workerSha,
                  ontoSha: tips.leaderSha,
                  kind: 'merge',
                  ...(leaderLog ? { leaderLog } : {}),
                };
                entry.retiredBase = evidence;
                try {
                  persistState(entry);
                } catch (error) {
                  entry.retiredBase = previousRetired;
                  throw error;
                }
                mergeBaseEvidence = evidence;
              } else {
                try {
                  persistState(entry);
                } catch (error) {
                  entry.retiredBase = previousRetired;
                  throw error;
                }
              }
              entry.baseSha = undefined;
              mergeBaseCleared = true;
            }
            return true;
          },
        });
        if (!result) {
          const afterMergeGate = processGate(entry, deadline);
          if (!afterMergeGate.run) return afterMergeGate.reason;
          return rebaseStateDir(wtPath) ? 'rebase-in-progress' : 'worker-base-unknown';
        }
        if (!result.success) {
          entry.lastCheckedLeaderSha = tips.leaderSha;
          const files = result.conflicts.length ? result.conflicts : ['(merge failed after clean check)'];
          await reportMergeConflict(entry, files, 'unknown');
          return draining && !tipsMatch(entry, tips) ? 'worker-base-unknown' : 'merge-conflict';
        }

        if (!result.mergeCommit) return 'worker-base-unknown';
        // A post-merge hook can move the merger before Git returns. The leader must never move to a commit without its work.
        if (!isAncestor(tips.leaderSha, result.mergeCommit)) {
          throw new Error(`merge result ${result.mergeCommit} does not contain ${leaderBranchName} at ${tips.leaderSha}`);
        }
        if (!isAncestor(workerSha, result.mergeCommit)) {
          mergePublicationUndone = true;
          return 'worker-base-unknown';
        }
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
        // An unreadable leader may hold the merge, so its record stays pending and is settled from Git's evidence later.
        const dropPending = (): void => {
          if (pendingRecord === 'pending' && !mergePublicationUnknown) unpinMergedTip(config.repoRoot, config.teamName, workerSha);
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
          // Git can report a failure after the update landed. Drop the record only when the leader is known not to hold it.
          try {
            const leaderNow = gitRevParseHead(config.repoRoot, leaderBranchName);
            if (isAncestor(result.mergeCommit, leaderNow)) mergePublicationUnknown = true;
            else dropPending();
          } catch {
            mergePublicationUnknown = true;
          }
          throw err;
        }
        // A hook or checkout error can still leave the leader ref at the merge commit, and a
        // compare-and-swap can lose to a concurrent update that already published this merge.
        let leaderHoldsMerge = landed.status === 'advanced';
        if (!leaderHoldsMerge) {
          try {
            leaderHoldsMerge = gitRevParseHead(config.repoRoot, leaderBranchName) === result.mergeCommit;
          } catch {
            mergePublicationUnknown = true;
          }
        }
        if (!leaderHoldsMerge) {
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
          dropPending();
          return 'worker-base-unknown';
        }
        // Record publication before any later bookkeeping read can fail. From here the old base
        // must never be restored, even when these reads throw or the merge is later undone.
        mergePublished = true;
        entry.leaderBlockedKey = undefined;
        // The merge reached the leader. Record the worker tip even if a post-merge hook resets it now.
        recordMergedTip(workerSha, landed.status === 'advanced' ? landed.recordSettled : pendingRecord === 'settled', pendingRecord === 'settled');

        // A post-merge hook can undo the merge before Git returns.
        entry.baseSha = undefined;
        const mergedLeaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
        if (!isAncestor(workerSha, mergedLeaderSha)) {
          mergePublicationUndone = true;
          return 'worker-base-unknown';
        }
        entry.baseSha = workerSha;
        entry.retiredBase = undefined;
        entry.pendingBase = undefined;
        mergeCommitted = true;
        entry.lastCheckedLeaderSha = mergedLeaderSha;
        entry.observedLeaderSha = mergedLeaderSha;
        entry.consecutiveFailures = 0;
        await logEvent({
          type: 'merge_succeeded',
          worker: entry.workerName,
          data: { mergeCommit: result.mergeCommit, targetSha: workerSha },
        });

        const landedGate = processGate(entry, deadline);
        if (!landedGate.run) return landedGate.reason;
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
      } finally {
        if (mergeBaseCleared) {
          settleMergeBaseAfterAttempt(
            entry, mergeBaseEvidence, mergePublicationUndone, mergePublished, mergePublicationUnknown, mergeCommitted,
          );
        }
        if (config.instanceId && isCurrentWorker(entry)) {
          const { baseSha, retiredBase } = durableBase(entry);
          if (bases.get(entry.workerName) !== baseSha || retired.get(entry.workerName) !== retiredBase
              || pendingBases.get(entry.workerName) !== entry.pendingBase) persistState();
        }
      }
    });
  }

  /** Restore or keep the base after a rebase only when the rewrite evidence confirms it. */
  function restoreAbortedRebaseBase(entry: WorkerEntry, rebase: NonNullable<WorkerEntry['rebase']>, workerSha: string): void {
    // The pending evidence shows what the leader had at the saved tip. A rebase from a later tip can still copy work that the
    // leader published and removed since, so only the check of that evidence may settle this rebase.
    if (entry.pendingBase) return;
    try {
      const leaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
      const recorded = entry.retiredBase ?? rebase.evidence;
      const resolved = resolveRewrittenBase(
        {
          baseSha: rebase.baseSha,
          originalSha: rebase.originalSha,
          ...(recorded ? { ontoSha: recorded.ontoSha } : {}),
          ...(recorded?.target ? { target: recorded.target } : {}),
          ...(rebase.onto ? { observedOnto: rebase.onto } : {}),
          ...(recorded?.mergeRetired ? { mergeRetired: recorded.mergeRetired } : {}),
          ...(recorded?.seenLeader ? { seenLeader: recorded.seenLeader } : {}),
        },
        workerSha,
        leaderSha,
        entry.workerWorktreePath,
        entry.workerBranch,
      );
      // The reflog may be readable again on a later poll, so keep the evidence as after a failed read.
      if (resolved.unproven) throw new Error('HEAD reflog cannot prove the rebase outcome');
      if (resolved.landedOnto) entry.rebaseBaseSha = resolved.landedOnto;
      if (resolved.base) entry.baseSha = resolved.base;
    } catch {
      // Leave the base unknown when its ancestry cannot be verified, and keep the evidence for the next poll,
      // drain or owner. A rebase that was adopted, not started here, has none saved yet, and without a reflog
      // only the target seen while the rebase ran can prove the outcome. That target may not be in the leader.
      const saved = entry.retiredBase;
      const baseSha = rebase.baseSha ?? saved?.baseSha;
      const fence = saved?.mergeRetired ?? rebase.evidence?.mergeRetired;
      const seenLeader = saved?.seenLeader ?? rebase.evidence?.seenLeader;
      const kept: RetiredBaseEvidence | undefined = baseSha && rebase.onto
        ? {
          baseSha, originalSha: rebase.originalSha, ontoSha: rebase.onto, kind: 'rebase', observed: true,
          target: rebase.onto,
          ...(fence ? { mergeRetired: fence } : {}),
          ...(seenLeader ? { seenLeader } : {}),
        }
        : saved ?? rebase.evidence;
      if (kept && (!saved || saved.originalSha === rebase.originalSha)) {
        entry.baseSha = undefined;
        entry.retiredBase = kept;
      }
    }
  }

  async function handleRebaseResolution(entry: WorkerEntry, workerSha: string, deadline?: number): Promise<void> {
    const rebase = entry.rebase;
    if (rebase) {
      if (workerSha !== rebase.originalSha) entry.baseSha = undefined;
      restoreAbortedRebaseBase(entry, rebase, workerSha);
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
  let harnessLeaseReleased = false;
  const releaseHarnessLease = (): boolean => {
    if (harnessLeaseReleased) return true;
    if (!releaseLeaseWithRetry(harnessLease)) return false;
    harnessLeaseReleased = true;
    return true;
  };
  let pollTickCount = 0;
  // The timer is referenced on purpose: the poll loop keeps the process alive
  // until drainAndStop clears it, or until a superseding owner takes the service.
  const interval = setInterval(() => {
    const ownership = serviceOwnership();
    if (ownership === 'lost') {
      clearInterval(interval);
      // A confirmed loss must not leave this handle's harness lease behind, and a failed release
      // must be retried without throwing out of this timer and killing a replacement owner process.
      releaseHarnessLease();
      return;
    }
    // An inconclusive read pauses this tick; the next tick verifies ownership again.
    if (ownership !== 'owned') return;
    pollTickCount += 1;
    void runPollOnce().catch((error) => {
      try {
        process.stderr.write(
          `[team/merge-orchestrator] poll failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      } catch {
        // best-effort report
      }
    });
  }, pollIntervalMs);

  // ----- Public handle -----
  return {
    async registerWorker(workerName: string, freshWorktreeBaseSha?: string): Promise<void> {
      // Reconciliation caches the worker only when this promise resolves.
      if (stopped || !ownsService()) throw new Error('auto_merge_service_not_owned');
      if (workers.has(workerName)) return;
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
      const persistedRetired = retired.get(workerName);
      if (persistedRetired) entry.retiredBase = persistedRetired;
      // Pending retirement evidence is verified against live refs; worktree metadata may still name the retired base.
      // The creation base only counts for a worker this team instance has not registered before: afterwards the saved
      // base, or its absence, also records work that was published and then removed from the leader.
      const savedBaseSha = bases.get(workerName);
      const savedPendingBase = savedBaseSha === undefined && !persistedRetired
        ? pendingBases.get(workerName)
        : undefined;
      if (savedPendingBase) entry.pendingBase = savedPendingBase;
      const known = savedBaseSha !== undefined || savedPendingBase !== undefined || savedShas.has(workerName);
      const initialBaseSha = persistedRetired ? undefined : known ? savedBaseSha : freshWorktreeBaseSha;
      const lastSavedSha = savedShas.get(workerName);
      const savedTip = lastSavedSha !== undefined && OBJECT_SHA.test(lastSavedSha) ? lastSavedSha : undefined;
      const savedLeaderSha = savedLeaderShas.get(workerName);
      const savedLeaderLog = savedLeaderLogs.get(workerName);
      const savedLeader = savedLeaderSha
        ? { leaderSha: savedLeaderSha, ...(savedLeaderLog ? { leaderLog: savedLeaderLog } : {}) } : {};
      // Until this owner checks the worker, the next owner needs the tip the saved evidence was seen with.
      entry.observedLeaderSha = savedLeaderSha;
      entry.observedLeaderLog = savedLeaderLog;
      let rebaseStateProbed = false;
      try {
        entry.lastObservedSha = gitRevParseHead(config.repoRoot, workerBranch);
        const leaderLogReplaced = savedLeaderLog !== undefined
          && canHideUpdates(config.repoRoot, leaderBranchName, savedLeaderLog);
        if (initialBaseSha && savedTip && (savedTip !== entry.lastObservedSha || leaderLogReplaced)) {
          // The branch moved while no owner watched it. A finished rebase can have landed on work the leader has since
          // removed, so the saved base stays fenced until the reflog from the saved tip proves it. An unmoved branch can
          // have been published and removed without a trace once Git has rewritten the leader's reflog.
          entry.pendingBase = { baseSha: initialBaseSha, originalSha: savedTip, ...savedLeader };
        }
        if (savedTip !== entry.lastObservedSha || !savedLeaderLog) {
          entry.observedLeaderLog = leaderReflogFileId(config.repoRoot, leaderBranchName);
        }
        const rebaseDir = rebaseStateDir(workerWorktreePath);
        rebaseStateProbed = true;
        if (rebaseDir) {
          // A rebase paused across the registration keeps its resolution and the commits after it. The base the worktree
          // started from is durable and is checked against both tips on every use, so it also survives an abort of this rebase.
          // The leader can have published and removed the saved tip already, and its reflog can expire while the rebase is paused.
          if (initialBaseSha && savedTip) {
            entry.pendingBase ??= { baseSha: initialBaseSha, originalSha: savedTip, ...savedLeader };
          }
          if (entry.pendingBase) {
            const leaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
            resolvePendingRegistrationBase(entry, { workerSha: entry.lastObservedSha, leaderSha }, rebaseDir);
          } else if (initialBaseSha) {
            entry.baseSha = initialBaseSha;
          }
          adoptRebase(entry, rebaseDir);
        } else {
          const leaderSha = gitRevParseHead(config.repoRoot, leaderBranchName);
          entry.observedLeaderSha = leaderSha;
          const tips = { workerSha: entry.lastObservedSha, leaderSha };
          const status = workerStatus(
            entry,
            tips,
            entry.pendingBase ? undefined : initialBaseSha ?? savedBaseSha,
          );
          // Leave any eligible work observed during registration for the first poll.
          if (status !== 'eligible') {
            entry.lastCheckedLeaderSha = leaderSha;
            // Keep the creation base for when a withdraw-before-restart is later restored to the leader.
            if (status === 'withdrawn' && freshWorktreeBaseSha) entry.baseSha = freshWorktreeBaseSha;
          }
          if (status === 'unknown') entry.reportBaseSha = freshWorktreeBaseSha;
          await applyWithdrawnStatus(entry, status, tips);
        }
      } catch {
        // Without a HEAD reflog the next owner needs a leader tip to check a fenced base against. A worker no owner saved
        // before has none, so the tip read now stands in. If that fails as well, the base stays unproven.
        let leaderEvidence: { leaderSha?: string; leaderLog?: string } = savedLeader;
        if (!savedTip && !rebaseStateProbed) {
          try {
            const leaderLog = entry.observedLeaderLog ??= leaderReflogFileId(config.repoRoot, leaderBranchName);
            leaderEvidence = { leaderSha: gitRevParseHead(config.repoRoot, leaderBranchName), ...(leaderLog ? { leaderLog } : {}) };
          } catch {
            // Keep the base without leader evidence.
          }
        }
        if (entry.lastObservedSha && !rebaseStateProbed) {
          // A rebase may be paused; keep the base fenced until the state probe succeeds on a later poll.
          if (!entry.pendingBase && initialBaseSha) {
            entry.pendingBase = { baseSha: initialBaseSha, originalSha: entry.lastObservedSha, ...leaderEvidence };
          }
        } else if (!rebaseStateProbed) {
          // No worker tip was read, so a paused rebase cannot be ruled out. Keep the base fenced too; a later poll
          // checks the reflog from the last saved tip, or from the base itself, where a new branch starts.
          if (!entry.pendingBase && initialBaseSha) {
            entry.pendingBase = {
              baseSha: initialBaseSha,
              originalSha: savedTip ?? initialBaseSha,
              ...leaderEvidence,
            };
          }
        } else if (!entry.retiredBase && !entry.pendingBase) {
          // A live tip can be reconciled on a later poll or drain when Git is readable.
          entry.baseSha = initialBaseSha;
        }
        // Until a poll checks it, the registration's notice to the leader stays owed.
        entry.noticeOwed = true;
      }
      workers.set(workerName, entry);
      savedShas.delete(workerName);
      savedLeaderShas.delete(workerName);
      savedLeaderLogs.delete(workerName);
      savedNotices.delete(workerName);
      persistState();
    },

    async unregisterWorker(workerName: string): Promise<void> {
      // A confirmed ownership loss stops cleanly; an inconclusive read must fail so callers retry.
      const ownership = serviceOwnership();
      if (ownership === 'lost') return;
      if (ownership === 'unknown') throw new Error('auto_merge_service_ownership_unknown');
      bases.delete(workerName);
      retired.delete(workerName);
      pendingBases.delete(workerName);
      savedShas.delete(workerName);
      savedLeaderShas.delete(workerName);
      savedLeaderLogs.delete(workerName);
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
      const deadline = Date.now() + drainTimeoutMs;
      const unmerged: Array<{ workerName: string; reason: string }> = [];
      try {
        // A confirmed ownership loss stops cleanly; an inconclusive read must fail so callers retry.
        if (requireKnownOwnership() === 'lost') return { unmerged: [] };
        for (const entry of workers.values()) {
          if (requireKnownOwnership() === 'lost') break;
          if (workers.get(entry.workerName) !== entry) continue;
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
            if (reason === 'ownership-unknown') throw new Error('auto_merge_service_ownership_unknown');
            if (requireKnownOwnership() === 'lost') break;
            if (reason && workers.get(entry.workerName) === entry) unmerged.push({ workerName: entry.workerName, reason });
          } finally {
            clearTimeout(timer);
          }
        }
      } finally {
        // Release the start lease. Merges still running hold their own leases, so the attributes stay until they end.
        releaseHarnessLease();
      }

      // Audit any unmerged drain residue.
      if (unmerged.length > 0 && requireKnownOwnership() === 'owned' && !options.handOff) {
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
          if (requireKnownOwnership() === 'lost') break;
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
        if (requireKnownOwnership() === 'owned') {
          await appendToLeaderInbox(config.teamName, message, config.cwd).catch(() => undefined);
        }
      }

      const finalOwnership = requireKnownOwnership();
      if (service && finalOwnership === 'owned') liveServiceOwners.delete(config.teamName);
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
