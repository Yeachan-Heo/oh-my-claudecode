import { readFile, stat } from 'fs/promises';
import { atomicWriteJson } from '../lib/atomic-write.js';
import { REMOTE_TASK_LEASE_MS } from './remote-protocol.js';
import type { WorkerInfo } from './types.js';
import { TeamPaths, absPath, assertTeamStatePathSafe } from './state-paths.js';

export type RemoteLinkState = 'connected' | 'reconnecting' | 'ended';

/** The leader's view of the link to one remote worker, as `workers/<worker>/remote-link.json` holds it. */
export interface RemoteLinkRecord {
  host: string;
  state: RemoteLinkState;
  since: string;
  launch_attempt_id: string;
  fetched_head: string | null;
  last_error: string | null;
  /** True once the host reports that the agent has started. Absent before that, and in records written before the field existed. */
  started?: true;
  /** Why the leader's worker branch does not take the worker's commits. Absent while it does; an empty string reads as absent. */
  held?: string;
  /** The verdicts the leader holds, by wire path. A panel of the same attempt judges the same bytes against the head each was held at, also after a restart. Absent when none is held. */
  held_verdicts?: HeldVerdictRecord[];
  /** The verdicts the leader refused, by wire path. The same version of bytes, sent again in the same attempt, is refused again for the same reason; a refusal with a head is judged again under it. Absent when none is refused. */
  rejected_verdicts?: RejectedVerdictRecord[];
  /** The verdicts the leader dropped, by wire path: held ones that a drained run left without bytes, and ones the host refused. Absent when none is dropped. */
  dropped_verdicts?: DroppedVerdictRecord[];
  /** The exit reason of the run that ended, as the host reported it; an empty string when it gave none. Absent until a run of this attempt has ended. */
  run_exit?: string;
  /** True while a request to remove the worker's copy on the host has no reply yet. Absent otherwise. */
  removal_requested?: true;
}

/** A verdict the leader holds: the sha256 of its version, and the head it was held at (empty when the host had reported none). */
export interface HeldVerdictRecord {
  path: string;
  sha256: string;
  head: string;
}

/**
 * A verdict the leader refused: the sha256 of its version, and the reason it was refused for. `head` is set when the refusal depends on the
 * repository: it is the head the verdict was held at, and the same version is judged again under a head that follows it. Absent for a refusal
 * of the bytes themselves, which the same version keeps for its attempt.
 */
export interface RejectedVerdictRecord {
  path: string;
  sha256: string;
  reason: string;
  head?: string;
}

/**
 * A verdict the leader dropped: the sha256 of its version, and the reason it was dropped for. The sha256 is the empty string when the host
 * refused the verdict and its version is not known to the leader.
 */
export interface DroppedVerdictRecord {
  path: string;
  sha256: string;
  reason: string;
}

const REMOTE_LINK_STATES: readonly RemoteLinkState[] = ['connected', 'reconnecting', 'ended'];

function remoteLinkPath(teamName: string, workerName: string): string {
  return `${TeamPaths.workerDir(teamName, workerName)}/remote-link.json`;
}

/** The held verdicts of a record: undefined when the key is absent, null when it has another shape. An empty list is returned as it is. */
function parseHeldVerdicts(raw: unknown): HeldVerdictRecord[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const verdicts: HeldVerdictRecord[] = [];
  for (const entry of raw as unknown[]) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const { path, sha256, head } = entry as Record<string, unknown>;
    if (typeof path !== 'string' || typeof sha256 !== 'string' || typeof head !== 'string') return null;
    verdicts.push({ path, sha256, head });
  }
  return verdicts;
}

/** The refused verdicts of a record: undefined when the key is absent, null when it has another shape. An empty list is returned as it is. */
function parseRejectedVerdicts(raw: unknown): RejectedVerdictRecord[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const verdicts: RejectedVerdictRecord[] = [];
  for (const entry of raw as unknown[]) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const { path, sha256, reason, head } = entry as Record<string, unknown>;
    if (typeof path !== 'string' || typeof sha256 !== 'string' || typeof reason !== 'string') return null;
    if (head !== undefined && typeof head !== 'string') return null;
    verdicts.push({ path, sha256, reason, ...(typeof head === 'string' ? { head } : {}) });
  }
  return verdicts;
}

/** The dropped verdicts of a record: undefined when the key is absent, null when it has another shape. An empty list is returned as it is. */
function parseDroppedVerdicts(raw: unknown): DroppedVerdictRecord[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const verdicts: DroppedVerdictRecord[] = [];
  for (const entry of raw as unknown[]) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const { path, sha256, reason } = entry as Record<string, unknown>;
    if (typeof path !== 'string' || typeof sha256 !== 'string' || typeof reason !== 'string') return null;
    verdicts.push({ path, sha256, reason });
  }
  return verdicts;
}

/**
 * Every key but held, held_verdicts, rejected_verdicts, dropped_verdicts, run_exit, started and removal_requested must be present; a missing
 * or mistyped key makes the whole record invalid.
 */
function parseRemoteLink(raw: unknown): RemoteLinkRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const {
    host,
    state,
    since,
    launch_attempt_id: launchAttemptId,
    fetched_head: fetchedHead,
    last_error: lastError,
    started,
    held,
    held_verdicts: heldVerdicts,
    rejected_verdicts: rejectedVerdicts,
    dropped_verdicts: droppedVerdicts,
    run_exit: runExit,
    removal_requested: removalRequested,
  } = value;
  if (typeof host !== 'string') return null;
  if (!REMOTE_LINK_STATES.includes(state as RemoteLinkState)) return null;
  if (typeof since !== 'string' || !Number.isFinite(Date.parse(since))) return null;
  if (typeof launchAttemptId !== 'string') return null;
  if (fetchedHead !== null && typeof fetchedHead !== 'string') return null;
  if (lastError !== null && typeof lastError !== 'string') return null;
  if (started !== undefined && started !== true) return null;
  if (held !== undefined && typeof held !== 'string') return null;
  const verdicts = parseHeldVerdicts(heldVerdicts);
  if (verdicts === null) return null;
  const refused = parseRejectedVerdicts(rejectedVerdicts);
  if (refused === null) return null;
  const dropped = parseDroppedVerdicts(droppedVerdicts);
  if (dropped === null) return null;
  if (runExit !== undefined && typeof runExit !== 'string') return null;
  if (removalRequested !== undefined && removalRequested !== true) return null;
  return {
    host,
    state: state as RemoteLinkState,
    since,
    launch_attempt_id: launchAttemptId,
    fetched_head: fetchedHead as string | null,
    last_error: lastError as string | null,
    ...(started === true ? { started: true as const } : {}),
    ...(typeof held === 'string' && held !== '' ? { held } : {}),
    ...(verdicts !== undefined && verdicts.length > 0 ? { held_verdicts: verdicts } : {}),
    ...(refused !== undefined && refused.length > 0 ? { rejected_verdicts: refused } : {}),
    ...(dropped !== undefined && dropped.length > 0 ? { dropped_verdicts: dropped } : {}),
    ...(typeof runExit === 'string' ? { run_exit: runExit } : {}),
    ...(removalRequested === true ? { removal_requested: true as const } : {}),
  };
}

/**
 * The link record of one remote worker. Null when the file is missing, is not valid JSON, has another shape,
 * or its path is not safe inside the team state. Never throws.
 */
export async function readRemoteLink(
  teamName: string,
  workerName: string,
  cwd: string,
): Promise<RemoteLinkRecord | null> {
  const path = remoteLinkPath(teamName, workerName);
  try {
    await assertTeamStatePathSafe(cwd, path);
    const raw: unknown = JSON.parse(await readFile(absPath(cwd, path), 'utf-8'));
    return parseRemoteLink(raw);
  } catch {
    return null;
  }
}

/**
 * Whether the link file of one remote worker exists, whatever it holds. Only a missing file is absent: a file that cannot be read or parsed
 * still counts as a link. Throws for an unsafe path.
 */
export async function remoteLinkFileExists(teamName: string, workerName: string, cwd: string): Promise<boolean> {
  const path = remoteLinkPath(teamName, workerName);
  await assertTeamStatePathSafe(cwd, path);
  try {
    await stat(absPath(cwd, path));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Writes the link record of one remote worker. Throws for a record of the wrong shape or an unsafe path; nothing is written then. */
export async function writeRemoteLink(
  teamName: string,
  workerName: string,
  cwd: string,
  record: RemoteLinkRecord,
): Promise<void> {
  const normalized = parseRemoteLink(record);
  if (normalized === null) throw new Error('invalid_remote_link');
  const path = remoteLinkPath(teamName, workerName);
  await assertTeamStatePathSafe(cwd, path);
  await atomicWriteJson(absPath(cwd, path), normalized);
}

/**
 * The lease a recovery adoption grants a task of this worker. A worker on a remote host gets the remote lease at once,
 * because an adopted task cannot be renewed later. A local worker gets undefined and keeps the default lease.
 */
export function adoptionLeaseMs(worker: Pick<WorkerInfo, 'remote'>): number | undefined {
  return worker.remote === undefined ? undefined : REMOTE_TASK_LEASE_MS;
}
