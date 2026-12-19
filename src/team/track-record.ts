import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWriteJson } from '../lib/atomic-write.js';
import { lockPathFor, withFileLock } from '../lib/file-lock.js';
import { getOmcRoot } from '../lib/worktree-paths.js';

/**
 * Trust tiers follow the completion-count idea from gastown (MIT): a worker gains
 * trust with each completed task. Only the idea is used here, not its code or text.
 */
export type TrustLevel = 'speculative' | 'tentative' | 'operational' | 'proven';

export interface TrackRecordEntry {
  completions: number;
  failures: number;
  /** Reserved for tasks returned to pending; nothing increments it yet, so it stays 0. */
  reopened: number;
  /** Summed elapsed milliseconds from task creation to a terminal status. */
  total_ms: number;
}

/** Keyed by `<worker_cli>:<role>`, for example `codex:executor`. */
export type TrackRecord = Record<string, TrackRecordEntry>;

export interface TrackRecordOutcome {
  kind: 'completed' | 'failed';
  durationMs: number;
}

const LOCK_TIMEOUT_MS = 10_000;

export function trackRecordKey(workerCli: string, role: string): string {
  return `${workerCli}:${role}`;
}

export function trustLevelFor(completions: number): TrustLevel {
  if (completions > 10) return 'proven';
  if (completions >= 4) return 'operational';
  if (completions >= 1) return 'tentative';
  return 'speculative';
}

export function trackRecordPath(cwd: string): string {
  return join(getOmcRoot(cwd), 'state', 'team-track-record.json');
}

export async function readTrackRecord(cwd: string): Promise<TrackRecord> {
  const path = trackRecordPath(cwd);
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('team_track_record_invalid');
  }
  return parsed as TrackRecord;
}

/** Read-modify-write under a file lock, so concurrent completions never lose a count. */
export async function recordTrackRecordOutcome(
  cwd: string,
  key: string,
  outcome: TrackRecordOutcome,
): Promise<void> {
  const path = trackRecordPath(cwd);
  await mkdir(dirname(path), { recursive: true });
  await withFileLock(
    lockPathFor(path),
    async () => {
      const record = await readTrackRecord(cwd);
      const entry = record[key] ?? { completions: 0, failures: 0, reopened: 0, total_ms: 0 };
      record[key] = {
        ...entry,
        completions: entry.completions + (outcome.kind === 'completed' ? 1 : 0),
        failures: entry.failures + (outcome.kind === 'failed' ? 1 : 0),
        total_ms: entry.total_ms + outcome.durationMs,
      };
      await atomicWriteJson(path, record);
    },
    { timeoutMs: LOCK_TIMEOUT_MS },
  );
}
