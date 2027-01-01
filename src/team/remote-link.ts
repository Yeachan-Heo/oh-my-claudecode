import { readFile } from 'fs/promises';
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
}

const REMOTE_LINK_STATES: readonly RemoteLinkState[] = ['connected', 'reconnecting', 'ended'];

function remoteLinkPath(teamName: string, workerName: string): string {
  return `${TeamPaths.workerDir(teamName, workerName)}/remote-link.json`;
}

/** Every key but started must be present; a missing or mistyped key makes the whole record invalid. */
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
  } = value;
  if (typeof host !== 'string') return null;
  if (!REMOTE_LINK_STATES.includes(state as RemoteLinkState)) return null;
  if (typeof since !== 'string' || !Number.isFinite(Date.parse(since))) return null;
  if (typeof launchAttemptId !== 'string') return null;
  if (fetchedHead !== null && typeof fetchedHead !== 'string') return null;
  if (lastError !== null && typeof lastError !== 'string') return null;
  if (started !== undefined && started !== true) return null;
  return {
    host,
    state: state as RemoteLinkState,
    since,
    launch_attempt_id: launchAttemptId,
    fetched_head: fetchedHead as string | null,
    last_error: lastError as string | null,
    ...(started === true ? { started: true as const } : {}),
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

/** Writes the link record of one remote worker. Throws for a record of the wrong shape or an unsafe path; nothing is written then. */
export async function writeRemoteLink(
  teamName: string,
  workerName: string,
  cwd: string,
  record: RemoteLinkRecord,
): Promise<void> {
  if (parseRemoteLink(record) === null) throw new Error('invalid_remote_link');
  const path = remoteLinkPath(teamName, workerName);
  await assertTeamStatePathSafe(cwd, path);
  await atomicWriteJson(absPath(cwd, path), record);
}

/**
 * The lease a recovery adoption grants a task of this worker. A worker on a remote host gets the remote lease at once,
 * because an adopted task cannot be renewed later. A local worker gets undefined and keeps the default lease.
 */
export function adoptionLeaseMs(worker: Pick<WorkerInfo, 'remote'>): number | undefined {
  return worker.remote === undefined ? undefined : REMOTE_TASK_LEASE_MS;
}
