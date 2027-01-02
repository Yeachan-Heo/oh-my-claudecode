import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { TeamPaths, absPath } from './state-paths.js';
import {
  MAX_TASK_RECOVERY_CHECKPOINT_BYTES,
  readTaskRecoveryCheckpoint,
  selectTaskRecoveryCheckpoint,
  taskRecoveryClaimTokenHash,
} from './task-recovery-checkpoint.js';
import { normalizeTaskRecord, teamListTasks, teamPublishTaskRecoveryCheckpoint } from './team-ops.js';
import type { TaskRecoveryCheckpoint, TeamTaskV2 } from './types.js';

export type RuntimeCheckpointReason = 'worker_stopped' | 'usage_limit';

export type RuntimeCheckpointError = 'malformed' | 'ambiguous' | 'claim_conflict' | 'invalid_checkpoint' | 'publication_conflict' | 'unexpected_error';

export type RuntimeCheckpointTaskResult =
  | { taskId: string; ok: true; action: 'kept'; sequence: number; path: string }
  | { taskId: string; ok: true; action: 'published'; sequence: number; path: string; previousPayloadIncluded: boolean }
  | { taskId: string; ok: false; error: RuntimeCheckpointError };

const RUNTIME_CHECKPOINT_NOTE = 'The worker was stopped before it saved a checkpoint. Check git status, git diff and the task before continuing.';

interface CheckpointFile {
  sequence: number;
  path: string;
}

async function listCheckpointFiles(root: string): Promise<CheckpointFile[]> {
  if (!existsSync(root)) return [];
  const files: CheckpointFile[] = [];
  for (const name of await readdir(root)) {
    const match = /^(\d+)\.json$/.exec(name);
    if (match) files.push({ sequence: Number(match[1]), path: join(root, name) });
  }
  return files.sort((a, b) => b.sequence - a.sequence);
}

async function latestReceiptSequence(path: string): Promise<number> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as { sequence?: unknown };
    return typeof value.sequence === 'number' && Number.isSafeInteger(value.sequence) && value.sequence > 0 ? value.sequence : 0;
  } catch {
    return 0;
  }
}

async function newestValidCheckpoint(files: CheckpointFile[]): Promise<TaskRecoveryCheckpoint | null> {
  for (const file of files) {
    const validation = await readTaskRecoveryCheckpoint(file.path);
    if (validation.ok) return validation.checkpoint;
  }
  return null;
}

/**
 * Keeps the previous checkpoint's payload only when the nested publication still fits the checkpoint size limit.
 * A dropped payload is marked with previous_payload_omitted so the loss stays visible in the checkpoint itself.
 */
function runtimeCheckpointPayload(reason: RuntimeCheckpointReason, previous: TaskRecoveryCheckpoint | null): { payload: unknown; previousPayloadIncluded: boolean } {
  const base = { source: 'omc-runtime', reason, note: RUNTIME_CHECKPOINT_NOTE, last_status: {} };
  if (!previous) return { payload: { ...base, previous_payload: null }, previousPayloadIncluded: false };
  const withPrevious = { ...base, previous_payload: previous.resume_payload };
  if (Buffer.byteLength(JSON.stringify(withPrevious)) <= MAX_TASK_RECOVERY_CHECKPOINT_BYTES) {
    return { payload: withPrevious, previousPayloadIncluded: true };
  }
  return { payload: { ...base, previous_payload: null, previous_payload_omitted: true }, previousPayloadIncluded: false };
}

async function ensureTaskCheckpoint(
  teamName: string,
  workerName: string,
  task: TeamTaskV2,
  cwd: string,
  reason: RuntimeCheckpointReason,
): Promise<RuntimeCheckpointTaskResult> {
  const claim = task.claim;
  if (!claim) return { taskId: task.id, ok: false, error: 'claim_conflict' };

  const selected = await selectTaskRecoveryCheckpoint(teamName, task, cwd);
  if (selected.ok) return { taskId: task.id, ok: true, action: 'kept', sequence: selected.checkpoint.sequence, path: selected.path };
  if (selected.error === 'malformed' || selected.error === 'ambiguous') return { taskId: task.id, ok: false, error: selected.error };

  const tokenHash = taskRecoveryClaimTokenHash(claim.token);
  let sequence: number;
  let previous: TaskRecoveryCheckpoint | null = null;
  try {
    const files = await listCheckpointFiles(absPath(cwd, TeamPaths.checkpoints(teamName, task.id, tokenHash)));
    const latest = await latestReceiptSequence(absPath(cwd, TeamPaths.checkpointLatest(teamName, task.id, tokenHash)));
    sequence = Math.max(files[0]?.sequence ?? 0, latest) + 1;
    if (selected.error === 'stale') previous = await newestValidCheckpoint(files);
  } catch {
    return { taskId: task.id, ok: false, error: 'malformed' };
  }

  const { payload, previousPayloadIncluded } = runtimeCheckpointPayload(reason, previous);
  const published = await teamPublishTaskRecoveryCheckpoint({
    teamName,
    taskId: task.id,
    workerName,
    taskVersion: task.version,
    claimToken: claim.token,
    sequence,
    resumePayload: payload,
  }, cwd);
  if (!published.ok) return { taskId: task.id, ok: false, error: published.error };
  return { taskId: task.id, ok: true, action: 'published', sequence, path: published.path, previousPayloadIncluded };
}

/**
 * Gives every task that `workerName` has in progress a recovery checkpoint, so a stopped or rate-limited worker
 * leaves a resumable point behind. Tasks with a valid checkpoint are kept as they are; missing and stale ones
 * get a new publication; malformed and ambiguous ones are reported as errors and left untouched.
 */
export async function ensureRuntimeCheckpoints(
  teamName: string,
  workerName: string,
  cwd: string,
  reason: RuntimeCheckpointReason,
): Promise<RuntimeCheckpointTaskResult[]> {
  const tasks = (await teamListTasks(teamName, cwd))
    .map((task) => normalizeTaskRecord(task))
    .filter((task) => task.status === 'in_progress' && task.owner === workerName);
  const results: RuntimeCheckpointTaskResult[] = [];
  for (const task of tasks) {
    try {
      results.push(await ensureTaskCheckpoint(teamName, workerName, task, cwd, reason));
    } catch (err) {
      process.stderr.write(`[team/runtime-checkpoint] checkpoint failed for task ${task.id}: ${err instanceof Error ? err.message : String(err)}\n`);
      results.push({ taskId: task.id, ok: false, error: 'unexpected_error' });
    }
  }
  return results;
}
