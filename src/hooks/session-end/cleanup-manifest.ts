import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getOmcRoot, validateSessionId } from '../../lib/worktree-paths.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { isOffRecordEgress } from '../../../scripts/lib/off-record-gate.mjs';

export type SessionEndActionName = 'foreground-cleanup' | 'wiki-capture' | 'team-cleanup' | 'python-cleanup' | 'reply-cleanup' | 'callback' | 'notification' | 'openclaw' | 'spawn-next';
export type ActionStatus = 'pending' | 'claimed' | 'retryable' | 'completed' | 'expired';

export interface SessionEndActionState {
  class: 'required' | 'best-effort'; phase: 'deferred-required' | 'deferred-best-effort'; status: ActionStatus;
  attempts: number; idempotencyKey: string; payload: Record<string, unknown>; budgetMs: number;
  claimantNonce?: string; claimedAt?: string;
  runner?: { attempt: number; runnerNonce: string; phase: 'reserved' | 'started' | 'armed' | 'result-recorded' | 'terminal'; deadlineAt: string };
  lastOutcomeCode?: string; completedAt?: string;
  /** The job was refreshed while this action was claimed, so the result of that run does not count. */
  refreshed?: boolean;
}
export interface ProducerSlot { state: 'absent' | 'prepared' | 'sealed' | 'no-op'; intentKey?: string; payloadDigest?: string; sealedAt?: string; sealedBy?: 'foreground' | 'recovery' | 'wiki-producer'; }
export interface WorkerOwner { nonce: string; pid: number; processStartIdentity: string; claimedAt: string; heartbeatAt: string; leaseExpiresAt: string; runDeadlineAt: string; leaseGeneration: number; claimedFromRevision: number; }
export interface SessionEndJobV1 {
  version: 1; jobId: string; sessionId: string; scopeKey: string; revision: number; createdAt: string; updatedAt: string;
  producerGraceExpiresAt: string; bestEffortDeadlineAt: string; producers: { core: ProducerSlot; wiki: ProducerSlot };
  actions: Record<SessionEndActionName, SessionEndActionState>; owner: WorkerOwner | null;
  phase: 'collecting' | 'ready' | 'processing' | 'recoverable-failure' | 'complete';
  completion?: { completedAt: string; terminalDigest: string; terminalRevision: number };
  /** The started_at of last-start.json that the job was created or last refreshed after, normalized to ISO. Absent when no valid record existed then, and in jobs of older builds. */
  sessionStartedAt?: string;
  /** The boot this job was created or last refreshed in. Absent in jobs of older builds; see isJobFromEarlierBoot. */
  boot?: RecordedBoot;
  /** The job's one presence reading, recorded by its owner before the callback or notification action; absent when no switch needed it. */
  presence?: { state: 'active' | 'away' | 'unknown'; idleSeconds?: number; source: string };
  /**
   * Why the job last landed in `recoverable-failure` (issue #4076). Without
   * this a CI-only failure reports `phase=recoverable-failure error=none` and
   * the cause is unrecoverable from the artifact.
   */
  recoverableFailure?: { reason: string; releasedAt: string; ownerNonce?: string };
  /** Machine-local HMAC over the job, keyed outside the repository, proving this machine wrote it (#6350). */
  provenance?: string;
}

/** The switch and routing of an OpenClaw wake. They belong to the session that ends; tokens are never stored. The config path is made absolute here, because the worker that runs the job may have another working directory or CLAUDE_CONFIG_DIR. */
export const OPENCLAW_ENVIRONMENT_KEYS = ['OMC_OPENCLAW', 'OMC_OPENCLAW_CONFIG', 'OPENCLAW_REPLY_CHANNEL', 'OPENCLAW_REPLY_TARGET', 'OPENCLAW_REPLY_THREAD', 'TMUX', 'TMUX_PANE'] as const;
/** The team worker identity and notify switch of the session that ends. A worker that another session started never decides them for this job. */
export const TEAM_WORKER_ENVIRONMENT_KEYS = ['OMC_TEAM_WORKER', 'OMX_TEAM_WORKER', 'OMC_TEAM_WORKER_NOTIFY'] as const;
function teamWorkerEnvironmentSnapshot(): Record<string, string> {
  return Object.fromEntries(TEAM_WORKER_ENVIRONMENT_KEYS.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
}
function openClawEnvironmentSnapshot(): Record<string, string> {
  const snapshot: Record<string, string> = Object.fromEntries(OPENCLAW_ENVIRONMENT_KEYS.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  if (process.env.OMC_OPENCLAW === '1') snapshot.OMC_OPENCLAW_CONFIG = path.resolve(process.env.OMC_OPENCLAW_CONFIG || path.join(getClaudeConfigDir(), 'omc_config.openclaw.json'));
  return snapshot;
}

const ACTIONS: Array<[SessionEndActionName, 'required' | 'best-effort']> = [
  ['foreground-cleanup', 'required'], ['wiki-capture', 'required'], ['team-cleanup', 'required'], ['python-cleanup', 'required'], ['reply-cleanup', 'required'],
  ['callback', 'best-effort'], ['notification', 'best-effort'], ['openclaw', 'best-effort'], ['spawn-next', 'best-effort'],
];
const TEST_PRODUCER_GRACE_ENV = 'OMC_SESSION_END_TEST_PRODUCER_GRACE_MS';
const PRODUCER_GRACE_MS = process.env.NODE_ENV === 'test' && /^\d+$/.test(process.env[TEST_PRODUCER_GRACE_ENV] ?? '')
  ? Math.max(1, Number(process.env[TEST_PRODUCER_GRACE_ENV]))
  : 30_000;
const REQUIRED_ACTION_EXECUTION_MS = ACTIONS.filter(([, actionClass]) => actionClass === 'required').length * 9_000;
const BEST_EFFORT_ACTION_EXECUTION_MS = ACTIONS.filter(([, actionClass]) => actionClass === 'best-effort').length * 2_000;
const REQUIRED_ACTION_MAX_ATTEMPTS = 3;
const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));
const DISCOVERY_FILE = 'discovery.json';
const WORKER_EXITS_FILE = 'worker-exits.jsonl';
export interface DiscoveryTicket { sessionId: string; claimNonce?: string; leaseExpiresAt?: string; attempts: number; retryAt: string; acknowledgedAt?: string; }
interface DiscoveryIndex { version: 2; cursor: number; tickets: DiscoveryTicket[]; }

export function sessionEndJobPath(directory: string, sessionId: string): string { validateSessionId(sessionId); return path.join(getOmcRoot(directory), 'state', 'session-end-jobs', `${sessionId}.json`); }
export function sessionEndJobsDirectory(directory: string): string { return path.join(getOmcRoot(directory), 'state', 'session-end-jobs'); }
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function nowIso(): string { return new Date().toISOString(); }
function initialDeadlines(): { producerGraceExpiresAt: string; bestEffortDeadlineAt: string } {
  const startedAt = Date.now();
  return {
    producerGraceExpiresAt: new Date(startedAt + PRODUCER_GRACE_MS).toISOString(),
    bestEffortDeadlineAt: new Date(startedAt + PRODUCER_GRACE_MS + REQUIRED_ACTION_EXECUTION_MS + BEST_EFFORT_ACTION_EXECUTION_MS).toISOString(),
  };
}

function lockPath(file: string): string { return `${file}.lock`; }
interface ManifestLock { pid: number; processStartIdentity: string | null; nonce: string; createdAt: string; }
function lockIsReclaimable(lock: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(lock, 'utf8')) as ManifestLock;
    if (Number.isInteger(parsed.pid) && parsed.pid > 0) {
      try {
        process.kill(parsed.pid, 0);
        if (parsed.processStartIdentity && process.platform === 'linux') { try { const stat = fs.readFileSync(`/proc/${parsed.pid}/stat`, 'utf8'); if ((stat.substring(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '') !== parsed.processStartIdentity) return true; } catch { return true; } }
        return false;
      } catch { return true; }
    }
    return Date.now() - Date.parse(parsed.createdAt) > 30_000;
  } catch { try { return Date.now() - fs.statSync(lock).mtimeMs > 30_000; } catch { return false; } }
}
/** Another process held the lock of `file` until the wait ended. */
class ManifestLockTimeout extends Error {
  constructor(readonly file: string) { super('session-end-manifest-lock-timeout'); }
}
function withLock<T>(file: string, body: () => T): T {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = lockPath(file); const reclaim = `${lock}.reclaim`; let fd: number | undefined; const nonce = randomUUID();
  for (let attempt = 0; attempt < 250; attempt++) {
    try {
      if (fs.existsSync(reclaim)) throw Object.assign(new Error('reclaim-in-progress'), { code: 'EEXIST' });
      fd = fs.openSync(lock, 'wx');
      let processStartIdentity: string | null = null; try { const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8'); processStartIdentity = stat.substring(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null; } catch { /* platform fallback retains nonce/timestamp bounded stale reclaim */ }
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, processStartIdentity, nonce, createdAt: nowIso() }));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (attempt > 20 && lockIsReclaimable(lock)) {
        let reclaimFd: number | undefined;
        try {
          reclaimFd = fs.openSync(reclaim, 'wx');
          if (lockIsReclaimable(lock)) fs.unlinkSync(lock);
        } catch { /* another contender owns reclamation */ }
        finally { if (reclaimFd !== undefined) { fs.closeSync(reclaimFd); try { fs.unlinkSync(reclaim); } catch { /* next contender observes absence */ } } }
      }
      Atomics.wait(LOCK_WAIT, 0, 0, Math.min(20, attempt + 1));
    }
  }
  if (fd === undefined) throw new ManifestLockTimeout(file);
  try { return body(); } finally { fs.closeSync(fd); try { const holder = JSON.parse(fs.readFileSync(lock, 'utf8')) as ManifestLock; if (holder.nonce === nonce) fs.unlinkSync(lock); } catch { /* missing or replaced lock is not ours to remove */ } }
}
const PROVENANCE_KEY_FILE = 'session-end-job.key';
const reportedKeyProblems = new Set<string>();

/** Detached workers have no stderr, so the same line also goes to the worker record next to the jobs. */
function reportProvenanceKey(jobsDirectory: string, reason: string, message: string): void {
  const text = `[omc] session end: ${message}`;
  if (reportedKeyProblems.has(text)) return;
  reportedKeyProblems.add(text);
  process.stderr.write(`${text}\n`);
  appendWorkerRecord(jobsDirectory, { reason, message });
}

/** The stored key, or undefined when there is none or its content is not a key (a crash or a full disk can leave it empty). */
function readProvenanceKey(keyPath: string): { key?: string; exists: boolean } {
  try {
    const key = fs.readFileSync(keyPath, 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(key) ? { key, exists: true } : { exists: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { exists: false };
  }
}

/**
 * User-owned key outside the repository; a committed job cannot carry a valid HMAC without it. A missing or damaged key is
 * written under a lock and moved into place whole, so concurrent processes agree on one key and never read a partial one.
 * It is read on every use: another process may have replaced a damaged key.
 */
function sessionEndProvenanceKey(jobsDirectory: string): string {
  const keyPath = getGlobalOmcStatePath(PROVENANCE_KEY_FILE);
  try {
    const stored = readProvenanceKey(keyPath);
    if (stored.key) return stored.key;
    fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
    return withLock(keyPath, () => {
      const current = readProvenanceKey(keyPath);
      if (current.key) return current.key;
      const created = randomBytes(32).toString('hex');
      atomicWriteFileSync(keyPath, created);
      if (current.exists) reportProvenanceKey(jobsDirectory, 'provenance-key-replaced', `replaced the damaged key ${keyPath}; unfinished jobs signed with the old key are skipped`);
      return created;
    });
  } catch (error) {
    reportProvenanceKey(jobsDirectory, 'provenance-key-unavailable', `cannot read or write the key ${keyPath} (${error instanceof Error ? error.message : String(error)}); cleanup jobs cannot run until this is fixed`);
    throw error;
  }
}

function jobProvenanceDigest(jobPath: string, job: object): string {
  return createHmac('sha256', sessionEndProvenanceKey(path.dirname(jobPath))).update(JSON.stringify(job)).digest('hex');
}

function writeSignedJob(jobPath: string, job: SessionEndJobV1): SessionEndJobV1 {
  const unsigned: SessionEndJobV1 = { ...job };
  delete unsigned.provenance;
  const signed: SessionEndJobV1 = { ...unsigned, provenance: jobProvenanceDigest(jobPath, unsigned) };
  atomicWriteJsonSync(jobPath, signed);
  return signed;
}

function readPath(jobPath: string): SessionEndJobV1 | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(jobPath, 'utf8')) as SessionEndJobV1 | null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.provenance !== 'string' || parsed.sessionId !== path.basename(jobPath, '.json')) return null;
    const { provenance, ...unsigned } = parsed;
    const expected = jobProvenanceDigest(jobPath, unsigned);
    const actualBytes = Buffer.from(provenance, 'utf8');
    const expectedBytes = Buffer.from(expected, 'utf8');
    if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) return null;
    return parsed;
  } catch { return null; }
}
function discoveryPath(directory: string): string { return path.join(sessionEndJobsDirectory(directory), DISCOVERY_FILE); }
function readIndex(file: string): DiscoveryIndex {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DiscoveryIndex>;
    if (parsed.version === 2 && Array.isArray(parsed.tickets)) return { version: 2, cursor: Number.isInteger(parsed.cursor) ? parsed.cursor! : 0, tickets: parsed.tickets.filter((ticket): ticket is DiscoveryTicket => !!ticket && typeof ticket.sessionId === 'string').map(ticket => ({ sessionId: ticket.sessionId, attempts: Number.isInteger(ticket.attempts) ? ticket.attempts : 0, retryAt: typeof ticket.retryAt === 'string' ? ticket.retryAt : nowIso(), claimNonce: ticket.claimNonce, leaseExpiresAt: ticket.leaseExpiresAt, acknowledgedAt: ticket.acknowledgedAt })) };
  } catch { /* empty index */ }
  return { version: 2, cursor: 0, tickets: [] };
}
function updateTicket(directory: string, sessionId: string, present: boolean): void {
  const file = discoveryPath(directory);
  withLock(file, () => {
    const index = readIndex(file); const ticket = index.tickets.find(item => item.sessionId === sessionId);
    if (!present) index.tickets = index.tickets.filter(item => item.sessionId !== sessionId);
    else if (!ticket) index.tickets.push({ sessionId, attempts: 0, retryAt: nowIso() });
    // A ticket acknowledged by a completed manifest is re-armed for the manifest that replaces it, so recovery sees it again.
    else if (ticket.acknowledgedAt) Object.assign(ticket, { acknowledgedAt: undefined, claimNonce: undefined, leaseExpiresAt: undefined, attempts: 0, retryAt: nowIso() });
    index.cursor = index.tickets.length === 0 ? 0 : index.cursor % index.tickets.length;
    atomicWriteJsonSync(file, index);
  });
}
function newAction(name: SessionEndActionName, actionClass: 'required' | 'best-effort', payload: Record<string, unknown>, sessionId: string, jobId = ''): SessionEndActionState { return { class: actionClass, phase: actionClass === 'required' ? 'deferred-required' : 'deferred-best-effort', status: 'pending', attempts: 0, idempotencyKey: digest([name, sessionId, payload, jobId]), payload, budgetMs: actionClass === 'required' ? 9_000 : 2_000 }; }

/** Terminality is solely a manifest property. Discovery tickets are deliberately excluded. */
export function isManifestTerminal(job: SessionEndJobV1): boolean { return ['sealed', 'no-op'].includes(job.producers.core.state) && ['sealed', 'no-op'].includes(job.producers.wiki.state) && Object.values(job.actions).every((action) => action.status === 'completed' || action.status === 'expired') && job.owner === null && Object.values(job.actions).every((action) => !action.runner || action.runner.phase === 'terminal'); }
export function readSessionEndJob(directory: string, sessionId: string): SessionEndJobV1 | null { try { return readPath(sessionEndJobPath(directory, sessionId)); } catch { return null; } }

/** Locked expected-revision CAS with an exact post-write reread. */
export function mutateSessionEndJob(directory: string, sessionId: string, expectedRevision: number, mutate: (job: SessionEndJobV1) => void): SessionEndJobV1 | null { const result = casSessionEndJob(directory, sessionId, expectedRevision, mutate); return result === 'revision-mismatch' ? null : result; }
/** Like mutateSessionEndJob, but tells revision drift apart from every final failure (lock timeout, rejected mutation). */
function casSessionEndJob(directory: string, sessionId: string, expectedRevision: number, mutate: (job: SessionEndJobV1) => void): SessionEndJobV1 | 'revision-mismatch' | null {
  try {
    const jobPath = sessionEndJobPath(directory, sessionId);
    const result = withLock(jobPath, (): SessionEndJobV1 | 'revision-mismatch' | null => {
      const current = readPath(jobPath);
      if (!current) return null;
      if (current.revision !== expectedRevision) return 'revision-mismatch';
      mutate(current);
      const next: SessionEndJobV1 = { ...current, revision: current.revision + 1, updatedAt: nowIso() };
      if (isManifestTerminal(next) && next.phase !== 'complete') { next.phase = 'complete'; next.completion = { completedAt: next.updatedAt, terminalDigest: digest({ producers: next.producers, actions: next.actions }), terminalRevision: next.revision }; }
      const signed = writeSignedJob(jobPath, next);
      const reread = readPath(jobPath);
      if (!reread || reread.revision !== next.revision || digest(reread) !== digest(signed)) throw new Error('session-end-manifest-reread-mismatch');
      // The ticket is acknowledged under the job lock, so a refresh cannot reopen the job between its completion and the acknowledgement.
      if (reread.phase === 'complete') acknowledgeSessionEndDiscoveryTicket(directory, sessionId);
      return reread;
    });
    return result;
  } catch { return null; }
}
export interface SessionEndActionAuthority {
  jobId: string;
  actionName: SessionEndActionName;
  attempt: number;
  ownerNonce: string;
  runnerNonce: string;
}

export function updateSessionEndActionPayload(directory: string, sessionId: string, authority: SessionEndActionAuthority, actionNames: readonly SessionEndActionName[], payload: Record<string, unknown>): SessionEndJobV1 | null {
  return mutateLatest(directory, sessionId, (job) => {
    if (job.jobId !== authority.jobId || !job.owner || job.owner.nonce !== authority.ownerNonce) throw new Error('owner-conflict');
    const claimed = job.actions[authority.actionName];
    if (claimed.status !== 'claimed' || claimed.refreshed || claimed.attempts !== authority.attempt || claimed.claimantNonce !== authority.ownerNonce || claimed.runner?.runnerNonce !== authority.runnerNonce || claimed.runner.phase !== 'armed') throw new Error('runner-conflict');
    for (const name of actionNames) job.actions[name].payload = { ...job.actions[name].payload, ...payload };
  });
}
/** Sets the off-record state on the egress actions of a job that an earlier end of the same session prepared. A finished job is left alone. */
export function setSessionEndOffRecord(directory: string, sessionId: string, offRecord: boolean): SessionEndJobV1 | null {
  return mutateLatest(directory, sessionId, (job) => {
    if (job.phase === 'complete') return;
    for (const name of ['callback', 'notification', 'openclaw'] as const) job.actions[name].payload = { ...job.actions[name].payload, offRecord };
  });
}
// Written by every SessionStart next to session-started.json. Nothing but deleting the session directory removes it, so a
// resume stays visible after the marker of the session-end path is gone.
const LAST_START_FILE = 'last-start.json';
/**
 * True when SessionStart ran after the job was created or last refreshed, i.e. the session was resumed since the job's end.
 * A job that stores the start it was created after is resumed by a valid start that differs from it, so a start written ahead of the
 * clock stays comparable. A job without a stored start (an older build, or no record then) is resumed by a start later than its createdAt.
 * A missing record means no start after the job: a repeated end reuses the job, completed or not.
 */
export function sessionStartedAfterJob(directory: string, sessionId: string, job: SessionEndJobV1): boolean {
  const started = lastStartedAt(directory, sessionId);
  if (started === undefined) return false;
  if (job.sessionStartedAt !== undefined) return started !== Date.parse(job.sessionStartedAt);
  return started > Date.parse(job.createdAt);
}

/** The started_at of last-start.json in epoch milliseconds; undefined when the record is missing, unreadable or has no valid time. */
function lastStartedAt(directory: string, sessionId: string): number | undefined {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(getOmcRoot(directory), 'state', 'sessions', sessionId, LAST_START_FILE), 'utf8')) as { started_at?: unknown };
    const started = typeof record.started_at === 'string' ? Date.parse(record.started_at) : NaN;
    return Number.isNaN(started) ? undefined : started;
  } catch {
    return undefined;
  }
}

/** The start a new job is created after, as the job's sessionStartedAt; left out when the record is missing or has no valid time. */
function startedAtField(directory: string, sessionId: string): { sessionStartedAt?: string } {
  const started = lastStartedAt(directory, sessionId);
  return started === undefined ? {} : { sessionStartedAt: new Date(started).toISOString() };
}

/** The kernel boot id of this machine; Linux only, null elsewhere or when unreadable. */
function readLinuxBootId(): string | null {
  if (process.platform !== 'linux') return null;
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch { return null; }
}

/** The boot a job was recorded in: `id` is the kernel boot id (null outside Linux), `time` the start of the boot in epoch seconds. */
export interface BootIdentity { id: string | null; time: number; }
/** The boot field of a job: the boot, and the job's sessionStartedAt when the field was written (null when it had none). */
interface RecordedBoot extends BootIdentity { sessionStartedAt: string | null; }
const TEST_BOOT_ID_ENV = 'OMC_SESSION_END_TEST_BOOT_ID';
/** The current boot. Under test, OMC_SESSION_END_TEST_BOOT_ID replaces the id, since a test cannot restart the machine. */
export function currentBootIdentity(): BootIdentity {
  const testId = process.env.NODE_ENV === 'test' ? process.env[TEST_BOOT_ID_ENV] : undefined;
  return { id: testId || readLinuxBootId(), time: Math.round(Date.now() / 1000 - os.uptime()) };
}

function recordedBoot(sessionStartedAt: string | undefined): RecordedBoot {
  return { ...currentBootIdentity(), sessionStartedAt: sessionStartedAt ?? null };
}

/**
 * Boot-time tolerance in seconds. Two starts of one machine cannot be this close together, so a boot-time difference above it is a restart.
 * A clock correction above it only leaves a team alone, which is the safer error.
 */
const BOOT_TIME_TOLERANCE_SECONDS = 5;

/**
 * Whether the job was recorded before the last restart. A job without the boot field is from an older build: it counts as an earlier boot
 * when the latest of its createdAt and sessionStartedAt is before this boot began plus BOOT_TIME_TOLERANCE_SECONDS. The session start is
 * the later time when an older build refreshed an unfinished manifest after a restart, since that refresh updates sessionStartedAt but
 * leaves createdAt on the previous boot. The boot start is estimated, so a job recorded within that
 * tolerance after it is kept as an earlier boot too: the team is left alone, which is the safer error.
 * The same refresh by an older build keeps the boot field of a newer job, which then names another session start than the job does. Only
 * then does a start after this boot began outweigh the boot field: the wall clock can go back at a restart, so a start alone proves nothing.
 */
export function isJobFromEarlierBoot(job: SessionEndJobV1): boolean {
  const current = currentBootIdentity();
  const bootBegan = (current.time + BOOT_TIME_TOLERANCE_SECONDS) * 1000;
  const started = job.sessionStartedAt === undefined ? NaN : Date.parse(job.sessionStartedAt);
  const refreshedByOlderBuild = !job.boot || job.boot.sessionStartedAt !== (job.sessionStartedAt ?? null);
  if (refreshedByOlderBuild && started >= bootBegan) return false;
  if (!job.boot) return Date.parse(job.createdAt) < bootBegan;
  if (job.boot.id !== null && current.id !== null) return job.boot.id !== current.id;
  return Math.abs(job.boot.time - current.time) > BOOT_TIME_TOLERANCE_SECONDS;
}

/**
 * Whether a team a restart left behind is kept. OMC_KEEP_TEAMS_AFTER_RESTART=1 keeps it, and any other set value shuts it down. When the switch is
 * unset or empty, OMC_RECOVER=1 keeps it, since omc recover resumes that team after the restart.
 */
export function keepTeamsAfterRestart(): boolean {
  const value = process.env.OMC_KEEP_TEAMS_AFTER_RESTART;
  if (value === undefined || value === '') return process.env.OMC_RECOVER === '1';
  return value === '1';
}

/** The cleanup actions a resumed session's worker runs again, with the payload of the new end. */
const RESUME_CLEANUP_ACTIONS: readonly SessionEndActionName[] = ['foreground-cleanup', 'team-cleanup', 'python-cleanup', 'reply-cleanup'];
/**
 * The end-scoped actions of the ended session: its chain link, callbacks, notifications and OpenClaw wake. A resumed session is live, so a worker does not run
 * them (expireResumedEndAction), and the new end of the job runs them with its own payload. Their chain is never the one of an earlier end.
 */
export const END_SCOPED_ACTIONS: readonly SessionEndActionName[] = ['spawn-next', 'callback', 'notification', 'openclaw'];

/**
 * Refreshes an unfinished job in place when its session was resumed. The job keeps its id, owner, producers and the wiki capture, so the wiki intent still
 * runs once. Its start is the start recorded now, so it no longer counts as resumed, and its deadlines are set anew, so its pending actions can run.
 * Each cleanup action and each end-scoped action takes the payload of the new end. An end-scoped action that completed, or expired for another reason,
 * for the earlier end stays so: a chain link or a notification runs once per job. An action that a resume skipped (session-resumed) runs for the new end.
 * A claimed action keeps its claim but is marked refreshed: the result its worker reports does not count, and finishSessionEndAction puts it back to pending.
 * Its attempts restart at 0 as well, so the new end gets all of them whichever way that claim ends.
 */
function refreshResumedJob(job: SessionEndJobV1, directory: string, payloadFor: (name: string) => Record<string, unknown>): void {
  Object.assign(job, { ...initialDeadlines(), ...startedAtField(directory, job.sessionId) });
  job.boot = recordedBoot(job.sessionStartedAt);
  for (const name of [...RESUME_CLEANUP_ACTIONS, ...END_SCOPED_ACTIONS]) {
    const action = job.actions[name];
    if (END_SCOPED_ACTIONS.includes(name) && (action.status === 'completed' || (action.status === 'expired' && action.lastOutcomeCode !== 'session-resumed'))) continue;
    const payload = payloadFor(name);
    if (action.status === 'claimed') {
      action.payload = payload;
      action.refreshed = true;
      // A reaped or released claim hands the action back with these attempts, and the old runner, which is not armed yet,
      // compares them and does not start.
      action.attempts = 0;
      continue;
    }
    resetCleanupAction(job, name, payload);
  }
}

/**
 * A resumed session does not run an end-scoped action of its ended job, so it is expired with the reason session-resumed; the next end of the job runs it.
 * The worker calls this under its own claim of the job, before it claims the action.
 */
export function expireResumedEndAction(directory: string, sessionId: string, ownerNonce: string, name: SessionEndActionName): SessionEndJobV1 | null {
  return updateSessionEndJob(directory, sessionId, ownerNonce, (job) => {
    const action = job.actions[name];
    if (action.status !== 'pending' && action.status !== 'retryable') return;
    action.status = 'expired';
    action.lastOutcomeCode = 'session-resumed';
  });
}

/** Puts a cleanup action back to a fresh pending state for the payload of the new end; its claim, result and refresh mark are cleared. */
function resetCleanupAction(job: SessionEndJobV1, name: SessionEndActionName, payload: Record<string, unknown>): void {
  const action = job.actions[name];
  action.payload = payload;
  action.status = 'pending';
  action.attempts = 0;
  action.lastOutcomeCode = undefined;
  action.claimantNonce = undefined;
  action.claimedAt = undefined;
  action.runner = undefined;
  action.completedAt = undefined;
  action.refreshed = undefined;
  action.idempotencyKey = digest([name, job.sessionId, payload, job.jobId]);
}

/** Retries the CAS only on revision drift; a conflict thrown by `mutate` is final. */
function mutateLatest(directory: string, sessionId: string, mutate: (job: SessionEndJobV1) => void): SessionEndJobV1 | null { for (let i = 0; i < 8; i++) { const current = readSessionEndJob(directory, sessionId); if (!current) return null; const result = casSessionEndJob(directory, sessionId, current.revision, mutate); if (result !== 'revision-mismatch') return result; } return null; }

/**
 * Prepares the core manifest of a session end and returns it. The off-record flag is read here, where the hook still has the
 * real environment: the deferred actions run in children without OMC_OFF_RECORD. A repeated end of the same round gets that round's job
 * back, completed or not. A resumed session gets a new job when its job completed, and otherwise its unfinished job is refreshed; either way
 * the flag of this end is written to the egress actions when it differs.
 * 'busy' means that another process holds the job and does the cleanup; null means that there is no job, so nobody else does it.
 */
export function prepareSessionEndManifest(directory: string, sessionId: string, payload: Record<string, unknown>): SessionEndJobV1 | 'busy' | null {
  const offRecord = isOffRecordEgress({ sessionId });
  let manifest: SessionEndJobV1 | null;
  try {
    manifest = prepareCoreManifest(directory, sessionId, offRecord ? { ...payload, offRecord: true } : payload);
  } catch (error) {
    if (error instanceof ManifestLockTimeout) return 'busy';
    throw error;
  }
  if (manifest && (manifest.actions.callback.payload?.offRecord === true) !== offRecord) setSessionEndOffRecord(directory, sessionId, offRecord);
  return manifest;
}

export function prepareCoreManifest(directory: string, sessionId: string, payload: Record<string, unknown>): SessionEndJobV1 | null {
  const durablePayload = payload;
  const openClawPayload = { ...payload, openClawEnvironment: openClawEnvironmentSnapshot() };
  const notifyPayload = { ...payload, teamWorkerEnvironment: teamWorkerEnvironmentSnapshot() };
  const payloadFor = (name: string): Record<string, unknown> => name === 'openclaw' ? openClawPayload : name === 'callback' || name === 'notification' ? notifyPayload : durablePayload;
  let jobPath: string; try { jobPath = sessionEndJobPath(directory, sessionId); } catch { return null; }
  try {
    let written = false;
    const result = withLock(jobPath, () => {
      const existing = readPath(jobPath);
      // A repeated end of the same round reuses its job, completed or not: a completed one sends nothing twice, an unfinished one keeps its actions.
      // A session that started again after the job was created or last refreshed (a resume) is a new end. A completed job then gets a new job;
      // an unfinished one is refreshed in place, so its id, owner, producers, chain and wiki intent stay with it.
      const resumed = existing !== null && sessionStartedAfterJob(directory, sessionId, existing);
      if (existing?.phase === 'complete' && !resumed) return existing;
      if (existing && existing.phase !== 'complete') {
        // Coexistence: a manifest created by an older OMC build (e.g. a plugin
        // install predating this version) carries a stale action list. Seed any
        // actions this build knows that the manifest lacks — otherwise new
        // deferred actions (spawn-next chain enqueue) are silently dropped and
        // the chain halts despite a recorded 'enqueued' decision.
        const missing = ACTIONS.filter(([name]) => !(name in existing.actions));
        if (existing.producers.core.state !== 'absent' && missing.length === 0 && !resumed) return existing;
        const next: SessionEndJobV1 = { ...existing, actions: { ...existing.actions }, revision: existing.revision + 1, updatedAt: nowIso(), boot: recordedBoot(existing.sessionStartedAt) };
        for (const [name, klass] of missing) next.actions[name] = newAction(name, klass, payloadFor(name), sessionId, existing.jobId);
        if (existing.producers.core.state === 'absent') {
          next.producers = { ...existing.producers, core: { state: 'prepared' as const, intentKey: digest(durablePayload), payloadDigest: digest(durablePayload) } };
          // A wiki-first manifest seeded these actions with an empty payload, so their key must follow the merged payload and session.
          for (const [name, action] of Object.entries(next.actions)) if (name !== 'wiki-capture') { action.payload = payloadFor(name); action.idempotencyKey = digest([name, sessionId, action.payload, existing.jobId]); }
        }
        if (resumed) refreshResumedJob(next, directory, payloadFor);
        writeSignedJob(jobPath, next); written = true; const reread = readPath(jobPath); if (!reread || reread.revision !== next.revision) throw new Error('session-end-manifest-reread-mismatch'); return reread;
      }
      const now = nowIso(); const jobId = randomUUID(); const actions = Object.fromEntries(ACTIONS.map(([name, klass]) => [name, newAction(name, klass, payloadFor(name), sessionId, jobId)])) as SessionEndJobV1['actions'];
      const started = startedAtField(directory, sessionId);
      const job: SessionEndJobV1 = { version: 1, jobId, sessionId, scopeKey: digest(directory), revision: 0, createdAt: now, ...started, boot: recordedBoot(started.sessionStartedAt), updatedAt: now, ...initialDeadlines(), producers: { core: { state: 'prepared', intentKey: digest(durablePayload), payloadDigest: digest(durablePayload) }, wiki: { state: 'absent' } }, actions, owner: null, phase: 'collecting' };
      writeSignedJob(jobPath, job); written = true; return readPath(jobPath);
    });
    if (result && written) updateTicket(directory, sessionId, true);
    return result;
  } catch (error) {
    if (error instanceof ManifestLockTimeout && error.file === jobPath) throw error;
    return null;
  }
}
/** Foreground cleanup is idempotent local work; its durable result is the prerequisite for producer-grace sealing. */
export function completeForegroundCleanup(directory: string, sessionId: string, outcome: Record<string, unknown>): SessionEndJobV1 | null {
  return mutateLatest(directory, sessionId, job => {
    const action = job.actions['foreground-cleanup'];
    if (action.status === 'completed') return;
    if (action.status !== 'pending' && action.status !== 'retryable') throw new Error('foreground-cleanup-conflict');
    action.status = 'completed'; action.completedAt = nowIso(); action.lastOutcomeCode = 'completed'; action.payload = { ...action.payload, foregroundResult: outcome };
  });
}
export function completeForegroundCleanupAndSealCore(
  directory: string,
  sessionId: string,
  outcome: Record<string, unknown>,
): SessionEndJobV1 | null {
  return mutateLatest(directory, sessionId, (job) => {
    const action = job.actions['foreground-cleanup'];
    if (action.status !== 'completed') {
      if (action.status !== 'pending' && action.status !== 'retryable') throw new Error('foreground-cleanup-conflict');
      action.status = 'completed';
      action.completedAt = nowIso();
      action.lastOutcomeCode = 'completed';
      action.payload = { ...action.payload, foregroundResult: outcome };
    }
    if (job.phase !== 'complete' && job.producers.core.state !== 'sealed') {
      job.producers.core = { ...job.producers.core, state: 'sealed', sealedAt: nowIso(), sealedBy: 'foreground' };
      if (job.phase === 'collecting') job.phase = 'ready';
    }
  });
}
export function sealCoreManifest(directory: string, sessionId: string): SessionEndJobV1 | null { return mutateLatest(directory, sessionId, (job) => { if (job.phase !== 'complete' && job.producers.core.state !== 'sealed') { job.producers.core = { ...job.producers.core, state: 'sealed', sealedAt: nowIso(), sealedBy: 'foreground' }; if (job.phase === 'collecting') job.phase = 'ready'; } }); }
export function sealWikiManifest(directory: string, sessionId: string, payload?: Record<string, unknown>): SessionEndJobV1 | null {
  let jobPath: string; try { jobPath = sessionEndJobPath(directory, sessionId); } catch { return null; }
  try {
    let written = false;
    const result = withLock(jobPath, () => {
      const existing = readPath(jobPath);
      // Same rule as prepareCoreManifest: a completed job is final unless its session started again (a resume), which seals the wiki intent
      // into a new job. An unfinished job is sealed into, resumed or not; prepareCoreManifest then refreshes it.
      const resumed = existing !== null && sessionStartedAfterJob(directory, sessionId, existing);
      if (existing?.phase === 'complete' && !resumed) return existing;
      if (!existing || existing.phase === 'complete') {
        const now = nowIso();
        const jobId = randomUUID(); const actions = Object.fromEntries(ACTIONS.map(([name, klass]) => [name, newAction(name, klass, {}, sessionId, jobId)])) as SessionEndJobV1['actions'];
        const wiki = payload ? { state: 'sealed' as const, intentKey: digest(payload), payloadDigest: digest(payload), sealedAt: now, sealedBy: 'wiki-producer' as const } : { state: 'no-op' as const, sealedAt: now, sealedBy: 'wiki-producer' as const };
        if (payload) actions['wiki-capture'].payload = payload; else { actions['wiki-capture'].status = 'completed'; actions['wiki-capture'].completedAt = now; }
        const started = startedAtField(directory, sessionId);
        const job: SessionEndJobV1 = { version: 1, jobId, sessionId, scopeKey: digest(directory), revision: 0, createdAt: now, ...started, boot: recordedBoot(started.sessionStartedAt), updatedAt: now, ...initialDeadlines(), producers: { core: { state: 'absent' }, wiki }, actions, owner: null, phase: 'collecting' };
        writeSignedJob(jobPath, job); written = true; return readPath(jobPath);
      }
      if (['sealed', 'no-op'].includes(existing.producers.wiki.state)) return existing;
      const now = nowIso(); const next = structuredClone(existing); next.revision++; next.updatedAt = now;
      next.producers.wiki = payload ? { state: 'sealed', intentKey: digest(payload), payloadDigest: digest(payload), sealedAt: now, sealedBy: 'wiki-producer' } : { state: 'no-op', sealedAt: now, sealedBy: 'wiki-producer' };
      if (payload) next.actions['wiki-capture'].payload = payload; else { next.actions['wiki-capture'].status = 'completed'; next.actions['wiki-capture'].completedAt = now; }
      writeSignedJob(jobPath, next); written = true; return readPath(jobPath);
    });
    if (result && written) updateTicket(directory, sessionId, true);
    return result;
  } catch { return null; }
}
export function claimSessionEndJob(directory: string, sessionId: string, nonce: string, identity: string, deadlineAt: number): SessionEndJobV1 | null { const current = readSessionEndJob(directory, sessionId); if (!current) return null; const now = Date.now(); return mutateSessionEndJob(directory, sessionId, current.revision, (job) => { if (job.phase === 'complete' || job.owner) throw new Error('claim-conflict'); if (Object.values(job.actions).some(action => action.status === 'claimed' && action.runner && action.runner.phase !== 'terminal' && Date.now() < Date.parse(action.runner.deadlineAt))) throw new Error('runner-still-bounded'); for (const action of Object.values(job.actions)) { if (action.status !== 'claimed') continue; action.status = action.class === 'required' ? 'retryable' : 'expired'; action.claimantNonce = undefined; if (action.runner) action.runner.phase = 'terminal'; } job.owner = { nonce, pid: process.pid, processStartIdentity: identity, claimedAt: nowIso(), heartbeatAt: nowIso(), leaseExpiresAt: new Date(Math.min(now + 750, deadlineAt)).toISOString(), runDeadlineAt: new Date(deadlineAt).toISOString(), leaseGeneration: 1, claimedFromRevision: job.revision }; job.phase = 'processing'; }); }
export function renewSessionEndLease(directory: string, sessionId: string, nonce: string, generation: number, deadlineAt: number): SessionEndJobV1 | null { return mutateLatest(directory, sessionId, (job) => { const owner = job.owner; if (!owner || owner.nonce !== nonce || owner.leaseGeneration !== generation) throw new Error('lease-conflict'); owner.leaseGeneration++; owner.heartbeatAt = nowIso(); owner.leaseExpiresAt = new Date(Math.min(Date.now() + 750, deadlineAt)).toISOString(); }); }
/** Reaping is intentionally separate from a new claim. Caller must establish dead or PID-reused identity. */
export function reapStaleSessionEndOwner(directory: string, sessionId: string, expectedNonce: string, expectedGeneration: number, liveness: 'dead' | 'mismatch'): SessionEndJobV1 | null { const current = readSessionEndJob(directory, sessionId); if (!current || Date.now() < Date.parse(current.owner?.leaseExpiresAt ?? '')) return null; return mutateSessionEndJob(directory, sessionId, current.revision, (job) => { if (!job.owner || job.owner.nonce !== expectedNonce || job.owner.leaseGeneration !== expectedGeneration || Date.now() < Date.parse(job.owner.leaseExpiresAt) || (liveness !== 'dead' && liveness !== 'mismatch')) throw new Error('reap-conflict'); if (Object.values(job.actions).some(action => action.status === 'claimed' && action.runner && action.runner.phase !== 'terminal' && Date.now() < Date.parse(action.runner.deadlineAt))) throw new Error('runner-still-bounded'); for (const action of Object.values(job.actions)) { if (action.status === 'claimed' && action.claimantNonce === expectedNonce) { action.status = action.class === 'best-effort' ? 'expired' : 'retryable'; action.claimantNonce = undefined; action.lastOutcomeCode = action.class === 'best-effort' ? 'delivery-uncertain-owner-reaped' : 'owner-reaped'; if (action.runner) action.runner.phase = 'terminal'; } } job.owner = null; job.phase = 'recoverable-failure'; job.recoverableFailure = { reason: `owner-reaped-${liveness}`, releasedAt: nowIso(), ownerNonce: expectedNonce }; }); }
/**
 * Releasing ownership without reaching `complete` is the one path that leaves a
 * job non-terminal, so the caller's reason is persisted with it (issue #4076).
 */
export function releaseSessionEndJob(directory: string, sessionId: string, nonce: string, generation: number, reason = 'worker-released'): SessionEndJobV1 | null { return mutateLatest(directory, sessionId, (job) => { if (!job.owner || job.owner.nonce !== nonce || job.owner.leaseGeneration !== generation) throw new Error('release-conflict'); for (const action of Object.values(job.actions)) { if (action.status !== 'claimed' || !action.runner || action.runner.phase !== 'reserved') continue; action.status = 'pending'; action.attempts = Math.max(0, action.attempts - 1); action.claimantNonce = undefined; action.runner = undefined; } job.owner = null; if (job.phase !== 'complete') { job.phase = 'recoverable-failure'; job.recoverableFailure = { reason, releasedAt: nowIso(), ownerNonce: nonce }; } }); }
/** Evidence for a worker that exits still owning its job: it cannot be written to the manifest it failed to release (#4844). */
function appendWorkerRecord(jobsDirectory: string, entry: Record<string, unknown>): void { try { fs.mkdirSync(jobsDirectory, { recursive: true }); fs.appendFileSync(path.join(jobsDirectory, WORKER_EXITS_FILE), `${JSON.stringify({ at: nowIso(), ...entry })}\n`); } catch { /* best effort evidence only */ } }
export function recordSessionEndWorkerExit(directory: string, entry: Record<string, unknown>): void { try { appendWorkerRecord(sessionEndJobsDirectory(directory), entry); } catch { /* best effort evidence only */ } }
export function updateSessionEndJob(directory: string, sessionId: string, expectedOwner: string, mutate: (job: SessionEndJobV1) => void): SessionEndJobV1 | null { return mutateLatest(directory, sessionId, (job) => { if (job.owner?.nonce !== expectedOwner || job.phase === 'complete') throw new Error('owner-conflict'); mutate(job); }); }
export function claimSessionEndAction(directory: string, sessionId: string, ownerNonce: string, name: SessionEndActionName, deadlineAt: number): SessionEndJobV1 | null { return updateSessionEndJob(directory, sessionId, ownerNonce, (job) => { const action = job.actions[name]; if (!action || !['pending', 'retryable'].includes(action.status) || action.claimantNonce) throw new Error('action-claim-conflict'); if (action.class === 'best-effort' && action.attempts > 0) { action.status = 'expired'; action.lastOutcomeCode = 'delivery-attempted'; return; } if ((action.class === 'required' && (action.attempts >= REQUIRED_ACTION_MAX_ATTEMPTS || Date.now() >= Date.parse(job.bestEffortDeadlineAt))) || (action.class === 'best-effort' && Date.now() >= Date.parse(job.bestEffortDeadlineAt))) { action.status = 'expired'; action.lastOutcomeCode = action.class === 'required' ? action.attempts >= REQUIRED_ACTION_MAX_ATTEMPTS ? 'required-attempt-limit' : 'required-deadline-expired' : 'deadline-expired'; return; } action.status = 'claimed'; action.attempts++; action.claimantNonce = ownerNonce; action.refreshed = undefined; action.claimedAt = nowIso(); action.runner = { attempt: action.attempts, runnerNonce: randomUUID(), phase: 'reserved', deadlineAt: new Date(deadlineAt).toISOString() }; }); }
export function markSessionEndActionRunner(directory: string, sessionId: string, ownerNonce: string, name: SessionEndActionName, runnerNonce: string, phase: 'started' | 'armed' | 'result-recorded'): SessionEndJobV1 | null { return updateSessionEndJob(directory, sessionId, ownerNonce, (job) => { const action = job.actions[name]; if (action.status !== 'claimed' || action.runner?.runnerNonce !== runnerNonce) throw new Error('runner-phase-conflict'); action.runner.phase = phase; }); }
export function finishSessionEndAction(directory: string, sessionId: string, ownerNonce: string, name: SessionEndActionName, runnerNonce: string, completed: boolean, code: string): SessionEndJobV1 | null { return updateSessionEndJob(directory, sessionId, ownerNonce, (job) => { const action = job.actions[name]; if (action.status !== 'claimed' || action.claimantNonce !== ownerNonce || action.runner?.runnerNonce !== runnerNonce) throw new Error('action-result-conflict'); if (action.refreshed) { resetCleanupAction(job, name, action.payload); return; } action.status = completed ? 'completed' : action.class === 'best-effort' ? 'expired' : 'retryable'; action.lastOutcomeCode = code; action.completedAt = completed ? nowIso() : undefined; action.claimantNonce = undefined; action.runner.phase = 'terminal'; }); }
/** Records the job's presence reading under its owner's nonce; the notification actions read it from the manifest. */
export function recordSessionEndPresence(directory: string, sessionId: string, ownerNonce: string, presence: { state: 'active' | 'away' | 'unknown'; idleSeconds?: number; source: string }): SessionEndJobV1 | null { return updateSessionEndJob(directory, sessionId, ownerNonce, (job) => { job.presence = presence; }); }
/** Claims fair durable discovery tickets and retires tickets whose manifests are terminal. */
export function claimSessionEndDiscoveryTickets(directory: string, limit = 4, leaseMs = 15_000): Array<{ sessionId: string; nonce: string }> {
  try { const file = discoveryPath(directory); if (!fs.existsSync(file)) return []; const claimed = withLock(file, () => {
    const index = readIndex(file); const now = Date.now(); const claimed: Array<{ sessionId: string; nonce: string }> = [];
    for (let offset = 0; offset < index.tickets.length && claimed.length < Math.max(0, limit); offset++) {
      const ticket = index.tickets[(index.cursor + offset) % index.tickets.length];
      if (ticket.acknowledgedAt) continue;
      const job = readSessionEndJob(directory, ticket.sessionId);
      // A ticket whose job is missing or fails machine-local provenance is foreign to this machine (#6350): skip it.
      if (!job) continue;
      if (job.phase === 'complete' || isManifestTerminal(job)) { ticket.acknowledgedAt = nowIso(); ticket.claimNonce = undefined; ticket.leaseExpiresAt = undefined; continue; }
      const leased = ticket.leaseExpiresAt && Date.parse(ticket.leaseExpiresAt) > now;
      if (leased || Date.parse(ticket.retryAt) > now) continue;
      const nonce = randomUUID(); ticket.claimNonce = nonce; ticket.leaseExpiresAt = new Date(now + leaseMs).toISOString(); claimed.push({ sessionId: ticket.sessionId, nonce });
    }
    index.cursor = index.tickets.length ? (index.cursor + Math.max(1, claimed.length)) % index.tickets.length : 0; atomicWriteJsonSync(file, index); return claimed;
  });
  return claimed;
  } catch { return []; }
}
export function releaseSessionEndDiscoveryTicket(directory: string, sessionId: string, nonce: string, spawned: boolean): void {
  try { const file = discoveryPath(directory); withLock(file, () => { const index = readIndex(file); const ticket = index.tickets.find(item => item.sessionId === sessionId); if (!ticket || ticket.claimNonce !== nonce) return; ticket.claimNonce = undefined; ticket.leaseExpiresAt = undefined; if (!spawned) { ticket.attempts++; ticket.retryAt = new Date(Date.now() + Math.min(30_000, 250 * 2 ** Math.min(ticket.attempts, 7))).toISOString(); } else ticket.retryAt = nowIso(); atomicWriteJsonSync(file, index); }); } catch { /* recovery retries lease expiry */ }
}
export function acknowledgeSessionEndDiscoveryTicket(directory: string, sessionId: string): void { try { const file = discoveryPath(directory); withLock(file, () => { const index = readIndex(file); const ticket = index.tickets.find(item => item.sessionId === sessionId); if (!ticket) return; ticket.acknowledgedAt = nowIso(); ticket.claimNonce = undefined; ticket.leaseExpiresAt = undefined; atomicWriteJsonSync(file, index); }); } catch { /* terminal ticket remains safely rediscoverable */ } }
/** Compatibility read-only page retained for callers that do not claim tickets. */
export function takeSessionEndDiscoveryPage(directory: string, limit = 4): string[] { return claimSessionEndDiscoveryTickets(directory, limit).map(ticket => ticket.sessionId); }


/** Recovery may seal a prepared core only after foreground cleanup has a durable completed result. */
export function recoverPreparedCoreProducer(directory: string, sessionId: string): SessionEndJobV1 | null {
  return mutateLatest(directory, sessionId, job => {
    if (!['prepared', 'sealed'].includes(job.producers.core.state) || Date.now() < Date.parse(job.producerGraceExpiresAt)) return;
    const foreground = job.actions['foreground-cleanup'];
    if (foreground?.status !== 'completed') return;
    if (job.producers.core.state === 'prepared') job.producers.core = { ...job.producers.core, state: 'sealed', sealedAt: nowIso(), sealedBy: 'recovery' };
    if (job.producers.wiki.state === 'absent') {
      job.producers.wiki = { state: 'no-op', sealedAt: nowIso(), sealedBy: 'recovery' };
      const wikiCapture = job.actions['wiki-capture'];
      if (wikiCapture.status === 'pending' || wikiCapture.status === 'retryable') {
        wikiCapture.status = 'completed';
        wikiCapture.completedAt = nowIso();
        wikiCapture.lastOutcomeCode = 'producer-absent';
      }
    }
    if (job.phase === 'collecting') job.phase = 'ready';
  });
}

/** A prepared core cannot be recovered once its foreground prerequisite is exhausted after grace. */
export function failClosedExhaustedForegroundCleanup(directory: string, sessionId: string): SessionEndJobV1 | null {
  return mutateLatest(directory, sessionId, job => {
    const foreground = job.actions['foreground-cleanup'];
    const exhausted = foreground.status === 'expired'
      || (foreground.status === 'retryable' && foreground.attempts >= REQUIRED_ACTION_MAX_ATTEMPTS);
    if (job.producers.core.state !== 'prepared' || Date.now() < Date.parse(job.producerGraceExpiresAt) || !exhausted) return;

    const evidence = {
      reason: 'foreground-cleanup-exhausted',
      attempts: foreground.attempts,
      outcomeCode: foreground.lastOutcomeCode,
    };
    job.producers.core = { ...job.producers.core, state: 'no-op', sealedAt: nowIso(), sealedBy: 'recovery' };
    if (job.producers.wiki.state === 'absent') job.producers.wiki = { state: 'no-op', sealedAt: nowIso(), sealedBy: 'recovery' };
    for (const [name, action] of Object.entries(job.actions) as Array<[SessionEndActionName, SessionEndActionState]>) {
      if (action.status !== 'pending' && action.status !== 'retryable') continue;
      action.status = 'expired';
      action.lastOutcomeCode = name === 'foreground-cleanup'
        ? 'required-foreground-cleanup-exhausted'
        : action.class === 'required'
          ? 'required-core-producer-unavailable'
          : 'best-effort-core-producer-unavailable';
      action.payload = { ...action.payload, terminalization: evidence };
      if (action.runner) action.runner.phase = 'terminal';
    }
    if (job.phase === 'collecting') job.phase = 'ready';
  });
}

/** A wiki-only handoff cannot safely infer the missing core cleanup intent. */
export function failClosedMissingCoreProducer(directory: string, sessionId: string): SessionEndJobV1 | null {
  return mutateLatest(directory, sessionId, job => {
    if (job.producers.core.state !== 'absent' || !['sealed', 'no-op'].includes(job.producers.wiki.state) || Date.now() < Date.parse(job.producerGraceExpiresAt)) return;
    job.producers.core = { state: 'no-op', sealedAt: nowIso(), sealedBy: 'recovery' };
    for (const [name, action] of Object.entries(job.actions) as Array<[SessionEndActionName, SessionEndActionState]>) {
      if (name === 'wiki-capture' || (action.status !== 'pending' && action.status !== 'retryable')) continue;
      action.status = 'expired';
      action.lastOutcomeCode = action.class === 'required' ? 'required-core-producer-absent' : 'best-effort-core-producer-absent';
    }
    if (job.phase === 'collecting') job.phase = 'ready';
  });
}
