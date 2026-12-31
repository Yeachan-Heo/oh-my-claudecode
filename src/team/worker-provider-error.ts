import { readFile } from 'fs/promises';
import type { WorkerInfo } from './types.js';
import { TeamPaths, absPath } from './state-paths.js';

/** A provider error a worker's Stop hook recorded for one launch attempt. */
export interface WorkerProviderError {
  error: string;
  at: string;
  launch_attempt_id: string | null;
  /**
   * Absent for an error from the Claude Stop hook. For a Codex limit: the reset time,
   * or null when the limit has no known reset time.
   */
  resetsAt?: string | null;
}

const PROVIDER_ERROR_CODE = /^[a-z_]{1,64}$/;

function parseProviderError(raw: unknown): WorkerProviderError | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const { error, at, launch_attempt_id: launchAttemptId } = record;
  if (record.schema_version !== 1) return null;
  if (typeof error !== 'string' || !PROVIDER_ERROR_CODE.test(error)) return null;
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return null;
  if (launchAttemptId !== null && typeof launchAttemptId !== 'string') return null;
  return { error, at, launch_attempt_id: launchAttemptId };
}

/**
 * The provider error recorded for this worker. Never throws: a missing,
 * malformed or unreadable file, and a file written by another launch attempt
 * of the same worker, all read as null.
 */
export async function readWorkerProviderError(
  teamName: string,
  cwd: string,
  worker: Pick<WorkerInfo, 'name' | 'launch_attempt_id'>,
): Promise<WorkerProviderError | null> {
  try {
    const raw: unknown = JSON.parse(
      await readFile(absPath(cwd, TeamPaths.providerFailure(teamName, worker.name)), 'utf-8'),
    );
    const failure = parseProviderError(raw);
    if (!failure) return null;
    if (failure.launch_attempt_id && worker.launch_attempt_id && failure.launch_attempt_id !== worker.launch_attempt_id) {
      return null;
    }
    return failure;
  } catch {
    return null;
  }
}
