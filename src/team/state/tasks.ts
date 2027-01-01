import { randomUUID } from 'crypto';
import { join } from 'path';
import { lstat, readFile, readdir } from 'fs/promises';
import { TASK_ID_SAFE_PATTERN } from '../contracts.js';
import { createSwallowedErrorLogger } from '../../lib/swallowed-error.js';
import { taskRecoveryClaimTokenHash } from '../task-recovery-checkpoint.js';
import {
  isTaskBlockedAfterFailures,
  MAX_RECORDED_RETRIES,
  readTaskFailureRecord,
  recordTaskFailure,
  resolveTaskFailureLimit,
} from './task-failures.js';
import type { Dirent } from 'fs';
import type { TeamTaskStatus } from '../contracts.js';
import type {
  TeamTask,
  TeamTaskDelegationComplianceEvidence,
  TeamTaskEscalation,
  TeamTaskRetry,
  TeamTaskV2,
  TaskReadiness,
  ClaimTaskResult,
  TransitionTaskResult,
  ReleaseTaskClaimResult,
  RenewTaskClaimResult,
  TaskRecoveryAdoptionProof,
  TaskRecoveryAdoptionResult,
  TaskRecoveryCheckpoint,
  TaskRecoveryReleaseResult,
  TaskRecoveryRequeueResult,
  TaskRecoveryRequeueSidecar,
  TeamTaskRecoveryReservation,
} from '../types.js';

interface TaskReadDeps {
  readTask: (teamName: string, taskId: string, cwd: string) => Promise<TeamTask | null>;
}

const logEventAppendFailure = createSwallowedErrorLogger(
  'team.state.tasks transitionTaskStatus appendTeamEvent failed',
);
const logCompletionMarkerFailure = createSwallowedErrorLogger(
  'team.state.tasks transitionTaskStatus completion marker failed',
);
const logTrackRecordFailure = createSwallowedErrorLogger(
  'team.state.tasks transitionTaskStatus track record failed',
);

/** Lease window granted by claim, renewal, and recovery adoption. */
export const TASK_CLAIM_LEASE_MS = 15 * 60 * 1000;

/** Lease a claim gets when its worker asks the leader a question and waits for the answer. */
export const TEAM_QUESTION_LEASE_MS = 24 * 60 * 60 * 1000;

/** Upper bound for OMC_TEAM_TASK_LEASE_MS. */
const TASK_LEASE_CAP_MS = 4 * 60 * 60 * 1000;

/**
 * Lease window for claim, renewal, and recovery adoption. OMC_TEAM_TASK_LEASE_MS
 * overrides the default; values that are not a positive number fall back to
 * TASK_CLAIM_LEASE_MS, and larger values are capped at 4 h.
 */
export function taskLeaseMs(): number {
  const ms = Number(String(process.env.OMC_TEAM_TASK_LEASE_MS ?? '').trim());
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, TASK_LEASE_CAP_MS) : TASK_CLAIM_LEASE_MS;
}

export interface TaskDependencyFields {
  id?: unknown;
  depends_on?: unknown;
  blocked_by?: unknown;
}

/**
 * `depends_on` is the canonical dependency field, while `blocked_by` is kept
 * for compatibility with older task producers. Once both fields are present
 * they must describe the same ordered set; otherwise a reader could claim a
 * task using one field while a monitor or writer reasons about the other.
 */
export function validateTaskDependencies(
  fields: TaskDependencyFields,
  errorMessage = 'invalid_task_dependencies',
): string[] {
  const taskId = fields.id;
  if (taskId !== undefined
    && (typeof taskId !== 'string'
      || !TASK_ID_SAFE_PATTERN.test(taskId)
      || String(Number(taskId)) !== taskId)) {
    throw new Error(errorMessage);
  }

  const dependsOn = fields.depends_on;
  const blockedBy = fields.blocked_by;
  if (dependsOn !== undefined && !Array.isArray(dependsOn)) {
    throw new Error(errorMessage);
  }
  if (blockedBy !== undefined && !Array.isArray(blockedBy)) {
    throw new Error(errorMessage);
  }
  if (dependsOn !== undefined && blockedBy !== undefined
    && (dependsOn.length !== blockedBy.length
      || dependsOn.some((dependencyId, index) => dependencyId !== blockedBy[index]))) {
    throw new Error(errorMessage);
  }

  const dependencies = (dependsOn ?? blockedBy ?? []) as unknown[];
  const seen = new Set<string>();
  for (const dependencyId of dependencies) {
    const numericId = typeof dependencyId === 'string' ? Number(dependencyId) : Number.NaN;
    if (typeof dependencyId !== 'string'
      || !TASK_ID_SAFE_PATTERN.test(dependencyId)
      || !Number.isSafeInteger(numericId)
      || numericId < 1
      || String(numericId) !== dependencyId
      || dependencyId === taskId
      || seen.has(dependencyId)) {
      throw new Error(errorMessage);
    }
    seen.add(dependencyId);
  }
  return dependencies as string[];
}

function taskDependencyIds(task: TeamTask): string[] {
  return validateTaskDependencies(task, 'invalid_persisted_state');
}

/**
 * Build the canonical persisted representation for a newly-created task.
 *
 * Task files are the source of truth, so every producer must use the same
 * dependency normalization and must not persist null/undefined optional
 * fields that readers treat as absent.
 */
export function createTaskRecord(
  id: string,
  task: Omit<TeamTask, 'id' | 'created_at'>,
): TeamTaskV2 {
  const dependencyIds = validateTaskDependencies({
    id,
    depends_on: task.depends_on,
    blocked_by: task.blocked_by,
  }, 'invalid_task_dependencies');

  const record: TeamTaskV2 = {
    ...task,
    id,
    status: task.status ?? 'pending',
    depends_on: [...dependencyIds],
    version: 1,
    created_at: new Date().toISOString(),
  };

  if (task.blocked_by !== undefined) record.blocked_by = [...dependencyIds];
  else delete record.blocked_by;

  // Optional wire fields historically used null as an empty value. Keep the
  // task shape canonical without mutating the caller's object.
  for (const key of ['owner', 'result', 'error'] as const) {
    if (record[key] === undefined || record[key] === null) delete record[key];
  }
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) Reflect.deleteProperty(record, key);
  }

  return record;
}

export async function computeTaskReadiness(
  teamName: string,
  taskId: string,
  cwd: string,
  deps: TaskReadDeps,
): Promise<TaskReadiness> {
  const task = await deps.readTask(teamName, taskId, cwd);
  if (!task) return { ready: false, reason: 'blocked_dependency', dependencies: [] };

  const depIds = taskDependencyIds(task);
  if (depIds.length === 0) return { ready: true };

  const depTasks = await Promise.all(depIds.map((depId) => deps.readTask(teamName, depId, cwd)));
  for (const depTask of depTasks) {
    if (depTask) taskDependencyIds(depTask);
  }
  const incomplete = depIds.filter((_, idx) => depTasks[idx]?.status !== 'completed');
  if (incomplete.length > 0) return { ready: false, reason: 'blocked_dependency', dependencies: incomplete };

  return { ready: true };
}

interface ClaimTaskDeps extends TaskReadDeps {
  teamName: string;
  cwd: string;
  readTeamConfig: (teamName: string, cwd: string) => Promise<{
    workers: Array<{ name: string }>;
    active_recovery?: { recovery_id: string; worker_name: string };
    task_failure_limit?: number;
  } | null>;
  withTaskClaimLock: <T>(teamName: string, taskId: string, cwd: string, fn: () => Promise<T>) => Promise<{ ok: true; value: T } | { ok: false }>;
  normalizeTask: (task: TeamTask) => TeamTaskV2;
  isTerminalTaskStatus: (status: TeamTaskStatus) => boolean;
  taskFilePath: (teamName: string, taskId: string, cwd: string) => string;
  writeAtomic: (path: string, data: string) => Promise<void>;
  launchAttemptId?: string;
  taskBaseline?: (workerName: string) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  /** Runs under the claim lock before the claim is written; a returned reason withdraws the claim (stack_base_unavailable). */
  prepareWorktree?: (task: TeamTaskV2) => string | undefined;
  isClaimFenced?: () => Promise<boolean>;
  /** Re-checked under the claim lock on the locked task read; false refuses the claim. */
  claimGate?: (task: TeamTaskV2) => Promise<boolean>;
  /** Lease window for claim, renewal and recovery adoption; defaults to taskLeaseMs(). */
  leaseMs?: number;
}

export async function claimTask(
  taskId: string,
  workerName: string,
  expectedVersion: number | null,
  deps: ClaimTaskDeps,
): Promise<ClaimTaskResult> {
  const cfg = await deps.readTeamConfig(deps.teamName, deps.cwd);
  if (!cfg || !cfg.workers.some((w) => w.name === workerName)) return { ok: false, error: 'worker_not_found' };

  const existing = await deps.readTask(deps.teamName, taskId, deps.cwd);
  if (!existing) return { ok: false, error: 'task_not_found' };

  const readiness = await computeTaskReadiness(deps.teamName, taskId, deps.cwd, deps);
  if (readiness.ready === false) {
    return { ok: false, error: 'blocked_dependency', dependencies: readiness.dependencies };
  }

  const lock = await deps.withTaskClaimLock(deps.teamName, taskId, deps.cwd, async () => {
    if (deps.isClaimFenced && await deps.isClaimFenced()) {
      return { ok: false as const, error: 'claim_conflict' as const };
    }
    const current = await deps.readTask(deps.teamName, taskId, deps.cwd);
    if (!current) return { ok: false as const, error: 'task_not_found' as const };

    const v = deps.normalizeTask(current);
    if (deps.claimGate && !await deps.claimGate(v)) {
      return { ok: false as const, error: 'blocked_dependency' as const, dependencies: ['approval-required'] };
    }
    if (expectedVersion !== null && v.version !== expectedVersion) return { ok: false as const, error: 'claim_conflict' as const };
    if (v.status === 'in_progress') return { ok: false as const, error: 'claim_conflict' as const };
    if (v.recovery_reservation) return { ok: false as const, error: 'claim_conflict' as const };
    // Only a team that stored its failure limit refuses a claim; a team without the field claims as before.
    if (cfg.task_failure_limit !== undefined) {
      const limit = resolveTaskFailureLimit(cfg.task_failure_limit);
      if (isTaskBlockedAfterFailures(v, limit)) {
        return {
          ok: false as const,
          error: 'task_blocked_after_failures' as const,
          reason: `Task ${taskId} failed ${readTaskFailureRecord(v).count} times; the leader decides with omc team retry --override.`,
        };
      }
    }

    if (v.status === 'pending' || v.status === 'blocked') {
      if (v.claim) return { ok: false as const, error: 'claim_conflict' as const };
      if (v.owner && v.owner !== workerName) return { ok: false as const, error: 'claim_conflict' as const };
    }

    const withdrawn = deps.prepareWorktree?.(v);
    if (withdrawn !== undefined) {
      return { ok: false as const, error: 'stack_base_unavailable' as const, reason: withdrawn };
    }

    const claimToken = randomUUID();
    const baselineMetadata = await deps.taskBaseline?.(workerName);
    const nextMetadata = baselineMetadata ? { ...(v.metadata ?? {}), ...baselineMetadata } : v.metadata;
    const updated: TeamTaskV2 = {
      ...v,
      status: 'in_progress',
      owner: workerName,
      ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
      // An ordinary claim supersedes historical recovery-adoption metadata:
      // the new lease is a plain claim, not a recovery adoption, so stale
      // adoption records must not govern it (e.g. renewal after reclaim).
      recovery_adoption: undefined,
      claim: {
        owner: workerName,
        token: claimToken,
        leased_until: new Date(Date.now() + (deps.leaseMs ?? taskLeaseMs())).toISOString(),
        ...(deps.launchAttemptId ? { launch_attempt_id: deps.launchAttemptId } : {}),
      },
      version: v.version + 1,
    };

    await deps.writeAtomic(deps.taskFilePath(deps.teamName, taskId, deps.cwd), JSON.stringify(updated, null, 2));
    return { ok: true as const, task: updated, claimToken };
  });

  if (!lock.ok) return { ok: false, error: 'claim_conflict' };
  return lock.value;
}

function extractDelegationComplianceEvidence(
  task: TeamTaskV2,
  terminalData: { result?: string; error?: string } | undefined,
): TeamTaskDelegationComplianceEvidence | null {
  const plan = task.delegation;
  if (!plan || plan.mode === 'none') return null;
  if (plan.mode === 'optional' && plan.required_parallel_probe !== true) return null;

  const result = typeof terminalData?.result === 'string' ? terminalData.result : '';
  const spawnMatch = result.match(/^\s*Subagent spawn evidence:\s*(.+)$/im);
  if (spawnMatch?.[1]?.trim()) {
    const detail = spawnMatch[1].trim();
    if (!/^none\b|^0\b/i.test(detail)) {
      return { status: 'spawned', source: 'terminal_result', detail, recorded_at: new Date().toISOString() };
    }
  }

  const skipMatch = result.match(/^\s*Subagent skip reason:\s*(.+)$/im);
  if (skipMatch?.[1]?.trim()) {
    return { status: 'skipped', source: 'terminal_result', detail: skipMatch[1].trim(), recorded_at: new Date().toISOString() };
  }

  return null;
}

export function requiresDelegationComplianceEvidence(task: Pick<TeamTaskV2, 'delegation'>): boolean {
  const plan = task.delegation;
  return !!plan && (plan.mode === 'auto' || plan.mode === 'required' || plan.required_parallel_probe === true);
}

/**
 * An `ESCALATE: <lane>` marker counts only on the first non-empty line of the
 * terminal text; a later marker line does not escalate the task.
 */
function extractEscalationLane(text: string | undefined): TeamTaskEscalation | null {
  if (typeof text !== 'string') return null;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const match = /^\s*ESCALATE:\s*(.+)$/.exec(line);
    return match && match[1].trim()
      ? { lane: match[1].trim(), source: 'terminal_result', recorded_at: new Date().toISOString() }
      : null;
  }
  return null;
}

interface TransitionDeps extends ClaimTaskDeps {
  canTransitionTaskStatus: (from: TeamTaskStatus, to: TeamTaskStatus) => boolean;
  appendTeamEvent: (
    teamName: string,
    event: {
      type: 'task_completed' | 'task_failed';
      worker: string;
      task_id?: string;
      message_id?: string | null;
      reason?: string;
    },
    cwd: string,
  ) => Promise<unknown>;
  markTaskCompleted: (teamName: string, taskId: string, cwd: string) => Promise<void>;
  /** Records a terminal outcome for the task owner; failures are logged, never block the transition. */
  recordOutcome: (outcome: { owner: string; outcome: 'completed' | 'failed'; durationMs: number }) => Promise<void>;
  /** Metadata a completion records: the owner's worktree HEAD, which a stacked dependent starts from. */
  completionMetadata?: (ownerName: string) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
}

function hasValidLease(claim: TeamTaskV2['claim']): claim is NonNullable<TeamTaskV2['claim']> {
  if (!claim || typeof claim.owner !== 'string' || claim.owner.trim() === ''
    || typeof claim.token !== 'string' || claim.token.trim() === ''
    || typeof claim.leased_until !== 'string' || claim.leased_until.trim() === '') {
    return false;
  }
  return Number.isFinite(Date.parse(claim.leased_until));
}

export async function transitionTaskStatus(
  taskId: string,
  from: TeamTaskStatus,
  to: TeamTaskStatus,
  claimToken: string,
  terminalData: { result?: string; error?: string; metadata?: Record<string, unknown> } | undefined,
  deps: TransitionDeps,
): Promise<TransitionTaskResult> {
  if (!deps.canTransitionTaskStatus(from, to)) return { ok: false, error: 'invalid_transition' };

  const lock = await deps.withTaskClaimLock(deps.teamName, taskId, deps.cwd, async () => {
    const current = await deps.readTask(deps.teamName, taskId, deps.cwd);
    if (!current) return { ok: false as const, error: 'task_not_found' as const };

    const v = deps.normalizeTask(current);
    if (deps.isTerminalTaskStatus(v.status)) return { ok: false as const, error: 'already_terminal' as const };
    if (!deps.canTransitionTaskStatus(v.status, to)) return { ok: false as const, error: 'invalid_transition' as const };
    if (v.status !== from) return { ok: false as const, error: 'invalid_transition' as const };

    if (!v.owner || !hasValidLease(v.claim) || v.claim.owner !== v.owner || v.claim.token !== claimToken) {
      return { ok: false as const, error: 'claim_conflict' as const };
    }
    if (Date.parse(v.claim.leased_until) <= Date.now()) return { ok: false as const, error: 'lease_expired' as const };

    // A completion records the owner's HEAD; it overrides a caller's value under the same key.
    const completion = to === 'completed' && v.owner ? await deps.completionMetadata?.(v.owner) : undefined;
    const normalizedResult = typeof terminalData?.result === 'string' ? terminalData.result : undefined;
    const normalizedError = typeof terminalData?.error === 'string' ? terminalData.error : undefined;
    const delegationCompliance = to === 'completed'
      ? extractDelegationComplianceEvidence(v, terminalData)
      : null;
    if (to === 'completed' && requiresDelegationComplianceEvidence(v) && !delegationCompliance) {
      return { ok: false as const, error: 'missing_delegation_compliance_evidence' as const };
    }
    const escalation = to === 'completed'
      ? extractEscalationLane(terminalData?.result)
      : to === 'failed'
        ? extractEscalationLane(terminalData?.error)
        : undefined;

    const metadata = { ...(v.metadata ?? {}), ...terminalData?.metadata };
    if (to === 'completed' && deps.completionMetadata) {
      // This completion's worktree record is authoritative: a reclaimed task must
      // not keep a stale completion commit or refusal from an earlier completion.
      delete metadata.worktree_completion_commit;
      delete metadata.worktree_completion_refusal;
    }
    if (completion) Object.assign(metadata, completion);
    const writesMetadata = terminalData?.metadata !== undefined || completion !== undefined
      || (to === 'completed' && deps.completionMetadata && v.metadata !== undefined);

    const updated: TeamTaskV2 = {
      ...v,
      status: to,
      completed_at: to === 'completed' ? new Date().toISOString() : v.completed_at,
      result: to === 'completed' ? normalizedResult : undefined,
      error: to === 'failed' ? normalizedError : undefined,
      ...(to === 'failed'
        ? {
            failure_record: recordTaskFailure(v, {
              at: new Date().toISOString(),
              worker: v.owner,
              reason: normalizedError ?? '',
              source: terminalData?.metadata?.verdict_source === 'cli_worker_output_contract' ? 'verdict' : 'worker',
            }),
          }
        : {}),
      delegation_compliance: to === 'completed' ? delegationCompliance ?? v.delegation_compliance : v.delegation_compliance,
      ...(escalation !== undefined ? { escalation: escalation ?? undefined } : {}),
      claim: undefined,
      last_claim_launch_attempt_id: v.claim.launch_attempt_id,
      version: v.version + 1,
      ...(writesMetadata ? { metadata } : {}),
    };
    await deps.writeAtomic(deps.taskFilePath(deps.teamName, taskId, deps.cwd), JSON.stringify(updated, null, 2));

    let eventAppended = true;
    try {
      if (to === 'completed') {
        await deps.appendTeamEvent(
          deps.teamName,
          { type: 'task_completed', worker: updated.owner || 'unknown', task_id: updated.id, message_id: null, reason: undefined },
          deps.cwd,
        );
      } else if (to === 'failed') {
        await deps.appendTeamEvent(
          deps.teamName,
          { type: 'task_failed', worker: updated.owner || 'unknown', task_id: updated.id, message_id: null, reason: updated.error || 'task_failed' },
          deps.cwd,
        );
      }
    } catch (error) {
      eventAppended = false;
      logEventAppendFailure(error);
    }

    return { ok: true as const, task: updated, eventAppended, owner: v.owner };
  });

  if (!lock.ok) return { ok: false, error: 'claim_conflict' };
  if (!lock.value.ok) return lock.value;

  // Outside the claim lock: the optional track record never extends the task transition.
  if (to === 'completed' || to === 'failed') {
    const durationMs = Date.now() - Date.parse(lock.value.task.created_at);
    try {
      await deps.recordOutcome({
        owner: lock.value.owner,
        outcome: to,
        durationMs: Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0,
      });
    } catch (error) {
      logTrackRecordFailure(error);
    }
  }

  if (to === 'completed' && lock.value.eventAppended) {
    try {
      await deps.markTaskCompleted(deps.teamName, lock.value.task.id, deps.cwd);
    } catch (error) {
      logCompletionMarkerFailure(error);
    }
  }

  return { ok: true, task: lock.value.task };
}

type ReleaseDeps = ClaimTaskDeps;

export async function releaseTaskClaim(
  taskId: string,
  claimToken: string,
  workerName: string,
  deps: ReleaseDeps,
): Promise<ReleaseTaskClaimResult> {
  const lock = await deps.withTaskClaimLock(deps.teamName, taskId, deps.cwd, async () => {
    const current = await deps.readTask(deps.teamName, taskId, deps.cwd);
    if (!current) return { ok: false as const, error: 'task_not_found' as const };

    const v = deps.normalizeTask(current);
    if (v.status === 'pending' && !v.claim && !v.owner) return { ok: true as const, task: v };
    if (v.status === 'completed' || v.status === 'failed') return { ok: false as const, error: 'already_terminal' as const };

    if (!v.owner || !hasValidLease(v.claim) || v.claim.owner !== v.owner || v.claim.owner !== workerName || v.claim.token !== claimToken) {
      return { ok: false as const, error: 'claim_conflict' as const };
    }
    if (Date.parse(v.claim.leased_until) <= Date.now()) return { ok: false as const, error: 'lease_expired' as const };

    const updated: TeamTaskV2 = {
      ...v,
      status: 'pending',
      owner: undefined,
      claim: undefined,
      version: v.version + 1,
    };
    await deps.writeAtomic(deps.taskFilePath(deps.teamName, taskId, deps.cwd), JSON.stringify(updated, null, 2));
    return { ok: true as const, task: updated };
  });

  if (!lock.ok) return { ok: false, error: 'claim_conflict' };
  return lock.value;
}

export interface ReopenFailedTaskInput {
  worker: string;
  /** Failures allowed before the task is blocked; 0 turns the limit off. */
  limit: number;
  overrideReason?: string;
  model?: string;
  reasoningEffort?: string;
}

export type ReopenFailedTaskResult =
  | { ok: true; task: TeamTaskV2; replayed: boolean }
  | { ok: false; error: 'task_not_found' | 'task_not_failed' | 'claim_conflict' }
  | { ok: false; error: 'task_blocked_after_failures'; task: TeamTaskV2 };

/**
 * A reopen that already ran: the task is pending for this worker with no claim, and its
 * newest retry is not older than its newest failure. A repeated request then writes nothing.
 */
export function isReplayedReopen(task: TeamTask, worker: string): boolean {
  if (task.status !== 'pending' || task.owner !== worker || task.claim) return false;
  const record = readTaskFailureRecord(task);
  const lastRetry = record.retries[record.retries.length - 1];
  if (!lastRetry) return false;
  const lastFailure = record.failures[record.failures.length - 1];
  return !lastFailure || Date.parse(lastRetry.at) >= Date.parse(lastFailure.at);
}

type ReopenDeps = ClaimTaskDeps;

/**
 * Moves a failed task back to pending for `input.worker`, the only way out of `failed`.
 * Once the failure limit is reached, the task stays failed unless `overrideReason` is given;
 * the override resets the count of failures since the last override and records the reason.
 */
export async function reopenFailedTask(
  taskId: string,
  input: ReopenFailedTaskInput,
  deps: ReopenDeps,
): Promise<ReopenFailedTaskResult> {
  const lock = await deps.withTaskClaimLock(deps.teamName, taskId, deps.cwd, async (): Promise<ReopenFailedTaskResult> => {
    const current = await deps.readTask(deps.teamName, taskId, deps.cwd);
    if (!current) return { ok: false, error: 'task_not_found' };

    const v = deps.normalizeTask(current);
    if (isReplayedReopen(v, input.worker)) return { ok: true, task: v, replayed: true };
    if (v.status !== 'failed') return { ok: false, error: 'task_not_failed' };

    const overridden = isTaskBlockedAfterFailures(v, input.limit);
    if (overridden && !input.overrideReason) return { ok: false, error: 'task_blocked_after_failures', task: v };

    const record = readTaskFailureRecord(v);
    const retry: TeamTaskRetry = {
      at: new Date().toISOString(),
      worker: input.worker,
      after_failures: record.total,
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : {}),
      ...(input.overrideReason ? { override_reason: input.overrideReason } : {}),
    };
    const updated: TeamTaskV2 = {
      ...v,
      status: 'pending',
      owner: input.worker,
      claim: undefined,
      error: undefined,
      completed_at: undefined,
      escalation: undefined,
      recovery_adoption: undefined,
      version: v.version + 1,
      failure_record: {
        ...record,
        count: overridden ? 0 : record.count,
        retries: [...record.retries, retry].slice(-MAX_RECORDED_RETRIES),
      },
    };
    await deps.writeAtomic(deps.taskFilePath(deps.teamName, taskId, deps.cwd), JSON.stringify(updated, null, 2));
    return { ok: true, task: updated, replayed: false };
  });
  if (!lock.ok) return { ok: false, error: 'claim_conflict' };
  return lock.value;
}

type RenewTaskClaimDeps = ClaimTaskDeps;

/**
 * A renewal or question extension never shortens the lease: the later of the
 * current end and now + window wins. Otherwise a routine renewal would cut a
 * 24 h question lease back to 15 minutes.
 */
function extendedLeaseUntil(currentLeasedUntil: string, windowMs: number): string {
  return new Date(Math.max(Date.parse(currentLeasedUntil), Date.now() + windowMs)).toISOString();
}

/**
 * Shared fencing for extending a live claim. When claimToken is given it must
 * match the stored token; when it is undefined the stored claim is trusted as
 * long as its owner is workerName. Refusals leave the task untouched.
 */
async function extendLiveClaim(
  taskId: string,
  workerName: string,
  claimToken: string | undefined,
  windowMs: number,
  deps: RenewTaskClaimDeps,
): Promise<RenewTaskClaimResult> {
  const lock = await deps.withTaskClaimLock(deps.teamName, taskId, deps.cwd, async () => {
    const current = await deps.readTask(deps.teamName, taskId, deps.cwd);
    if (!current) return { ok: false as const, error: 'task_not_found' as const };

    // Dead-worker recovery commits active_recovery before it reserves the task, so a
    // delayed extension from the old attempt must not move the lease the saga will requeue.
    // Read under the claim lock: the reservation write needs the same lock, so an extension
    // either finishes before recovery touches the task or sees the marker.
    const teamConfig = await deps.readTeamConfig(deps.teamName, deps.cwd);
    if (teamConfig?.active_recovery?.worker_name === workerName) {
      return { ok: false as const, error: 'claim_conflict' as const };
    }

    const v = deps.normalizeTask(current);
    if (v.status === 'completed' || v.status === 'failed') return { ok: false as const, error: 'already_terminal' as const };
    if (v.status !== 'in_progress') return { ok: false as const, error: 'invalid_transition' as const };
    if (v.recovery_reservation) return { ok: false as const, error: 'claim_conflict' as const };

    if (!v.owner || !hasValidLease(v.claim) || v.claim.owner !== v.owner || v.claim.owner !== workerName
      || (claimToken !== undefined && v.claim.token !== claimToken)) {
      return { ok: false as const, error: 'claim_conflict' as const };
    }
    if (Date.parse(v.claim.leased_until) <= Date.now()) return { ok: false as const, error: 'lease_expired' as const };

    const updated: TeamTaskV2 = {
      ...v,
      claim: {
        ...v.claim,
        leased_until: extendedLeaseUntil(v.claim.leased_until, windowMs),
      },
    };
    await deps.writeAtomic(deps.taskFilePath(deps.teamName, taskId, deps.cwd), JSON.stringify(updated, null, 2));
    return { ok: true as const, task: updated };
  });

  if (!lock.ok) return { ok: false, error: 'claim_conflict' };
  return lock.value;
}

/**
 * Extends the lease of a live claim so a worker on a long-running task can
 * still complete, release, or checkpoint it after the original 15-minute
 * window. Fencing is preserved: an expired lease is never renewed (dead-worker
 * recovery owns it), the claim token and owner must match, and a task with a
 * recovery reservation is never renewed. An adopted claim is renewed like any
 * other: adoption issues a new token, so the old attempt cannot renew it.
 * The lease never shrinks: a renewal keeps a longer end set by a question.
 */
export async function renewTaskClaim(
  taskId: string,
  claimToken: string,
  workerName: string,
  deps: RenewTaskClaimDeps,
): Promise<RenewTaskClaimResult> {
  return extendLiveClaim(taskId, workerName, claimToken, deps.leaseMs ?? taskLeaseMs(), deps);
}

/**
 * Gives a live claim the question lease while its worker waits for the leader's
 * answer. Same refusals as renewTaskClaim, except the token is not supplied by the
 * caller: the claim read under the lock is the one extended, so an adopted claim
 * qualifies too.
 */
export async function extendClaimForQuestion(
  taskId: string,
  workerName: string,
  deps: RenewTaskClaimDeps,
): Promise<RenewTaskClaimResult> {
  return extendLiveClaim(taskId, workerName, undefined, TEAM_QUESTION_LEASE_MS, deps);
}

export async function listTasks(
  teamName: string,
  cwd: string,
  deps: {
    teamDir: (teamName: string, cwd: string) => string;
    isTeamTask: (value: unknown) => value is TeamTask;
    normalizeTask: (task: TeamTask) => TeamTaskV2;
    stateError?: (path: string, cause: 'json' | 'schema' | 'unreadable') => Error;
  },
): Promise<TeamTask[]> {
  const tasksRoot = join(deps.teamDir(teamName, cwd), 'tasks');
  const invalidState = (path: string, cause: 'json' | 'schema' | 'unreadable'): Error =>
    deps.stateError?.(path, cause) ?? new Error('invalid_persisted_state');
  let entries: Dirent[];
  try {
    entries = await readdir(tasksRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw invalidState(tasksRoot, 'unreadable');
  }

  const candidates = new Map<string, { canonical?: string; legacy?: string }>();
  for (const entry of entries) {
    const canonical = /^task-(\d{1,20})\.json$/.exec(entry.name);
    const legacy = /^(\d{1,20})\.json$/.exec(entry.name);
    const match = canonical ?? legacy;
    if (!match) continue;
    const id = match[1]!;
    const current = candidates.get(id) ?? {};
    if (canonical) current.canonical = entry.name;
    else current.legacy = entry.name;
    candidates.set(id, current);
  }

  const tasks: TeamTaskV2[] = [];
  for (const [id, paths] of candidates) {
    let fileName = paths.canonical ?? paths.legacy;
    if (!fileName) continue;
    let path = join(tasksRoot, fileName);
    let fileStat: Awaited<ReturnType<typeof lstat>>;
    try {
      fileStat = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (fileName === paths.canonical && paths.legacy) {
          fileName = paths.legacy;
          path = join(tasksRoot, fileName);
          try {
            fileStat = await lstat(path);
          } catch (legacyError) {
            if ((legacyError as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw invalidState(path, 'unreadable');
          }
        } else {
          continue;
        }
      } else {
        throw invalidState(path, 'unreadable');
      }
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw invalidState(path, 'unreadable');
    }
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (fileName === paths.canonical && paths.legacy) {
          fileName = paths.legacy;
          path = join(tasksRoot, fileName);
          try {
            const legacyStat = await lstat(path);
            if (legacyStat.isSymbolicLink() || !legacyStat.isFile()) {
              throw invalidState(path, 'unreadable');
            }
            raw = await readFile(path, 'utf8');
          } catch (legacyError) {
            if ((legacyError as NodeJS.ErrnoException).code === 'ENOENT') continue;
            if (legacyError instanceof Error && legacyError.message.startsWith('invalid_persisted_state')) {
              throw legacyError;
            }
            throw invalidState(path, 'unreadable');
          }
        } else {
          continue;
        }
      } else {
        throw invalidState(path, 'unreadable');
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw invalidState(join(tasksRoot, fileName), 'json');
    }
    if (!deps.isTeamTask(parsed)) throw invalidState(path, 'schema');
    const task = deps.normalizeTask(parsed);
    if (task.id !== id) throw invalidState(path, 'schema');
    try {
      taskDependencyIds(task);
    } catch {
      throw invalidState(path, 'schema');
    }
    tasks.push(task);
  }
  tasks.sort((a, b) => Number(a.id) - Number(b.id));
  return tasks;
}

export interface RecoveryTaskTransitionDeps extends ClaimTaskDeps {
  readRecoverySidecar: (teamName: string, recoveryId: string, taskId: string, cwd: string) => Promise<TaskRecoveryRequeueSidecar | null | 'malformed'>;
  writeRecoverySidecar: (teamName: string, recoveryId: string, taskId: string, sidecar: TaskRecoveryRequeueSidecar, cwd: string) => Promise<void>;
  selectRecoveryCheckpoint: (teamName: string, task: TeamTaskV2, cwd: string) => Promise<{ ok: true; checkpoint: TaskRecoveryCheckpoint; path: string } | { ok: false; error: 'missing' | 'malformed' | 'stale' | 'ambiguous' }>;
  readRecoveryCheckpoint: (path: string) => Promise<{ ok: true; checkpoint: TaskRecoveryCheckpoint; path: string } | { ok: false; error: 'missing' | 'malformed' | 'stale' | 'ambiguous' }>;
  verifyAdoptionToken: (token: string, hash: string) => boolean;
}

export interface RequeueRecoveredTaskInput { recoveryId: string; requestId: string; taskId: string; replacementWorker: string; replacementGeneration: number; adoptionTokenHash: string; }

function reservationFromSidecar(sidecar: TaskRecoveryRequeueSidecar): TeamTaskRecoveryReservation {
  return { recovery_id: sidecar.recovery_id, request_id: sidecar.request_id, continuation_sequence: sidecar.continuation_sequence, checkpoint_path: sidecar.checkpoint_path, checkpoint_hash: sidecar.checkpoint_hash, replacement_worker: sidecar.replacement_worker, replacement_generation: sidecar.replacement_generation, adoption_token_hash: sidecar.adoption_token_hash, reserved_at: sidecar.created_at };
}

function checkpointError(error: 'missing' | 'malformed' | 'stale' | 'ambiguous'): 'checkpoint_missing' | 'checkpoint_malformed' | 'checkpoint_stale' | 'checkpoint_ambiguous' { return `checkpoint_${error}` as 'checkpoint_missing' | 'checkpoint_malformed' | 'checkpoint_stale' | 'checkpoint_ambiguous'; }

export async function requeueRecoveredTask(input: RequeueRecoveredTaskInput, deps: RecoveryTaskTransitionDeps): Promise<TaskRecoveryRequeueResult> {
  const lock = await deps.withTaskClaimLock(deps.teamName, input.taskId, deps.cwd, async () => {
    const current = await deps.readTask(deps.teamName, input.taskId, deps.cwd);
    if (!current) return { ok: false as const, error: 'task_not_found' as const };
    const task = deps.normalizeTask(current);
    const sidecar = await deps.readRecoverySidecar(deps.teamName, input.recoveryId, input.taskId, deps.cwd);
    if (sidecar === 'malformed') return { ok: false as const, error: 'task_requeue_failed' as const };
    if (sidecar) {
      const reservation = reservationFromSidecar(sidecar);
      const sameAttempt = sidecar.recovery_id === input.recoveryId && sidecar.request_id === input.requestId && sidecar.task_id === input.taskId && sidecar.replacement_worker === input.replacementWorker && sidecar.replacement_generation === input.replacementGeneration && sidecar.adoption_token_hash === input.adoptionTokenHash;
      if (!sameAttempt) return { ok: false as const, error: 'task_requeue_failed' as const };
      if (task.status === 'pending' && task.version === sidecar.old_task_version + 1 && !task.owner && !task.claim && JSON.stringify(task.recovery_reservation) === JSON.stringify(reservation)) return { ok: true as const, task, reservation, replayed: true };
      if (task.status !== 'in_progress' || task.version !== sidecar.old_task_version || task.owner !== sidecar.old_owner || task.claim?.owner !== sidecar.old_owner || task.claim?.token !== sidecar.old_claim_token || task.claim?.leased_until !== sidecar.old_claim_leased_until) return { ok: false as const, error: 'task_requeue_failed' as const };
      const checkpoint = await deps.readRecoveryCheckpoint(sidecar.checkpoint_path);
      if (!checkpoint.ok || checkpoint.checkpoint.resume_payload_hash !== sidecar.checkpoint_hash || checkpoint.checkpoint.sequence !== sidecar.continuation_sequence) return { ok: false as const, error: 'task_requeue_failed' as const };
      const updated: TeamTaskV2 = { ...task, status: 'pending', owner: undefined, claim: undefined, version: task.version + 1, recovery_reservation: reservation };
      await deps.writeAtomic(deps.taskFilePath(deps.teamName, input.taskId, deps.cwd), JSON.stringify(updated, null, 2));
      return { ok: true as const, task: updated, reservation, replayed: false };
    }
    if (task.status !== 'in_progress' || !task.owner || !task.claim || task.claim.owner !== task.owner || task.recovery_reservation) return { ok: false as const, error: 'task_requeue_failed' as const };
    const selected = await deps.selectRecoveryCheckpoint(deps.teamName, task, deps.cwd);
    if (!selected.ok) return { ok: false as const, error: checkpointError(selected.error) };
    const createdAt = new Date().toISOString();
    // A checkpoint of an earlier claim was selected through the task's adoption; adopting this requeue
    // replaces that adoption record, so the sidecar keeps it, bound to the checkpoint's own claim identity.
    const adoption = task.recovery_adoption;
    const adoptedFrom = adoption && (selected.checkpoint.claim_token !== task.claim.token || selected.checkpoint.task_version !== task.version)
      ? { recovery_id: adoption.recovery_id, continuation_sequence: adoption.continuation_sequence, checkpoint_path: adoption.checkpoint_path, checkpoint_hash: adoption.checkpoint_hash, claim_token_hash: taskRecoveryClaimTokenHash(selected.checkpoint.claim_token), task_version: selected.checkpoint.task_version }
      : undefined;
    const next: TaskRecoveryRequeueSidecar = { schema_version: 1, recovery_id: input.recoveryId, request_id: input.requestId, task_id: task.id, old_task_version: task.version, old_owner: task.owner, old_claim_token: task.claim.token, old_claim_leased_until: task.claim.leased_until, continuation_sequence: selected.checkpoint.sequence, checkpoint_path: selected.path, checkpoint_hash: selected.checkpoint.resume_payload_hash, replacement_worker: input.replacementWorker, replacement_generation: input.replacementGeneration, adoption_token_hash: input.adoptionTokenHash, created_at: createdAt, ...(adoptedFrom ? { adopted_from: adoptedFrom } : {}) };
    await deps.writeRecoverySidecar(deps.teamName, input.recoveryId, input.taskId, next, deps.cwd);
    const reservation = reservationFromSidecar(next);
    const updated: TeamTaskV2 = { ...task, status: 'pending', owner: undefined, claim: undefined, version: task.version + 1, recovery_reservation: reservation };
    await deps.writeAtomic(deps.taskFilePath(deps.teamName, input.taskId, deps.cwd), JSON.stringify(updated, null, 2));
    return { ok: true as const, task: updated, reservation, replayed: false };
  });
  return lock.ok ? lock.value : { ok: false, error: 'claim_conflict' };
}

/**
 * Returns a task this recovery reserved or adopted to the queue: pending, unowned, and no longer reserved or adopted, so
 * claims can take it again. A task without a reservation or adoption is already released and replays as ok; a reservation
 * or adoption of another recovery is not released.
 */
export async function releaseRecoveryReservation(taskId: string, recoveryId: string, deps: RecoveryTaskTransitionDeps, workerName?: string): Promise<TaskRecoveryReleaseResult> {
  const lock = await deps.withTaskClaimLock(deps.teamName, taskId, deps.cwd, async () => {
    const current = await deps.readTask(deps.teamName, taskId, deps.cwd);
    if (!current) return { ok: false as const, error: 'task_not_found' as const };
    const task = deps.normalizeTask(current);
    if (task.status === 'completed' || task.status === 'failed') return { ok: true as const, task };
    const reservation = task.recovery_reservation;
    const adoption = task.recovery_adoption;
    if (!reservation && !adoption) {
      if (workerName && task.status === 'in_progress' && task.owner === workerName) {
        const updated: TeamTaskV2 = { ...task, status: 'pending', owner: undefined, claim: undefined, version: task.version + 1 };
        await deps.writeAtomic(deps.taskFilePath(deps.teamName, taskId, deps.cwd), JSON.stringify(updated, null, 2));
        return { ok: true as const, task: updated };
      }
      return { ok: true as const, task };
    }
    if (reservation && reservation.recovery_id !== recoveryId) return { ok: false as const, error: 'claim_conflict' as const };
    if (!reservation && adoption && adoption.recovery_id !== recoveryId) {
      const config = await deps.readTeamConfig(deps.teamName, deps.cwd);
      const historicalWorkerAdoption = workerName !== undefined &&
        task.status === 'in_progress' &&
        task.owner === workerName &&
        task.claim?.owner === workerName &&
        adoption.replacement_worker === workerName &&
        config?.active_recovery?.recovery_id === recoveryId &&
        config.active_recovery.worker_name === workerName;
      if (!historicalWorkerAdoption) return { ok: false as const, error: 'claim_conflict' as const };
    }
    const updated: TeamTaskV2 = { ...task, status: 'pending', owner: undefined, claim: undefined, version: task.version + 1, recovery_reservation: undefined, recovery_adoption: undefined };
    await deps.writeAtomic(deps.taskFilePath(deps.teamName, taskId, deps.cwd), JSON.stringify(updated, null, 2));
    return { ok: true as const, task: updated };
  });
  return lock.ok ? lock.value : { ok: false, error: 'claim_conflict' };
}

export async function adoptRecoveryReservations(taskIds: string[], workerName: string, proof: TaskRecoveryAdoptionProof, deps: RecoveryTaskTransitionDeps): Promise<TaskRecoveryAdoptionResult[]> {
  const results: TaskRecoveryAdoptionResult[] = [];
  for (const taskId of [...taskIds].sort()) {
    const lock = await deps.withTaskClaimLock(deps.teamName, taskId, deps.cwd, async () => {
      const current = await deps.readTask(deps.teamName, taskId, deps.cwd);
      if (!current) return { ok: false as const, error: 'task_not_found' as const };
      const task = deps.normalizeTask(current); const reservation = task.recovery_reservation;
      if (!reservation) {
        if (task.status === 'in_progress' && task.owner === workerName && task.claim && task.recovery_adoption?.recovery_id === proof.recoveryId && task.recovery_adoption.request_id === proof.requestId && task.recovery_adoption.replacement_generation === proof.replacementGeneration) {
          // The adoption token is checked against the immutable sidecar written before the reservation,
          // so a replay with a wrong token cannot rebind the active claim or disclose its token.
          const sidecar = await deps.readRecoverySidecar(deps.teamName, proof.recoveryId, taskId, deps.cwd);
          if (!sidecar || sidecar === 'malformed' || !deps.verifyAdoptionToken(proof.adoptionToken, sidecar.adoption_token_hash)) return { ok: false as const, error: 'claim_conflict' as const };
          const checkpoint = await deps.readRecoveryCheckpoint(task.recovery_adoption.checkpoint_path);
          if (!checkpoint.ok) return { ok: false as const, error: checkpointError(checkpoint.error) };
          if (checkpoint.checkpoint.resume_payload_hash !== task.recovery_adoption.checkpoint_hash || checkpoint.checkpoint.sequence !== task.recovery_adoption.continuation_sequence) return { ok: false as const, error: checkpointError('stale') };
          if (deps.launchAttemptId && task.claim.launch_attempt_id !== deps.launchAttemptId) {
            const rebound: TeamTaskV2 = {
              ...task,
              claim: { ...task.claim, launch_attempt_id: deps.launchAttemptId },
              version: task.version + 1,
            };
            await deps.writeAtomic(deps.taskFilePath(deps.teamName, taskId, deps.cwd), JSON.stringify(rebound, null, 2));
            return { ok: true as const, task: rebound, claimToken: rebound.claim!.token, checkpoint: checkpoint.checkpoint, replayed: true };
          }
          return { ok: true as const, task, claimToken: task.claim.token, checkpoint: checkpoint.checkpoint, replayed: true };
        }
        return { ok: false as const, error: 'claim_conflict' as const };
      }
      if (task.status !== 'pending' || task.owner || task.claim || reservation.recovery_id !== proof.recoveryId || reservation.request_id !== proof.requestId || reservation.replacement_worker !== workerName || reservation.replacement_generation !== proof.replacementGeneration || !deps.verifyAdoptionToken(proof.adoptionToken, reservation.adoption_token_hash)) return { ok: false as const, error: 'claim_conflict' as const };
      const checkpoint = await deps.readRecoveryCheckpoint(reservation.checkpoint_path);
      if (!checkpoint.ok || checkpoint.checkpoint.resume_payload_hash !== reservation.checkpoint_hash || checkpoint.checkpoint.sequence !== reservation.continuation_sequence) return { ok: false as const, error: checkpointError(checkpoint.ok ? 'stale' : checkpoint.error) };
      const claimToken = randomUUID(); const adoptedAt = new Date().toISOString();
      const updated: TeamTaskV2 = { ...task, status: 'in_progress', owner: workerName, claim: {
        owner: workerName,
        token: claimToken,
        leased_until: new Date(Date.now() + (deps.leaseMs ?? taskLeaseMs())).toISOString(),
        ...(deps.launchAttemptId ? { launch_attempt_id: deps.launchAttemptId } : {}),
      }, version: task.version + 1, recovery_reservation: undefined, recovery_adoption: { recovery_id: reservation.recovery_id, request_id: reservation.request_id, continuation_sequence: reservation.continuation_sequence, checkpoint_path: reservation.checkpoint_path, checkpoint_hash: reservation.checkpoint_hash, replacement_worker: workerName, replacement_generation: reservation.replacement_generation, adopted_at: adoptedAt } };
      await deps.writeAtomic(deps.taskFilePath(deps.teamName, taskId, deps.cwd), JSON.stringify(updated, null, 2));
      return { ok: true as const, task: updated, claimToken, checkpoint: checkpoint.checkpoint, replayed: false };
    });
    const result: TaskRecoveryAdoptionResult = lock.ok ? lock.value : { ok: false, error: 'claim_conflict' };
    results.push(result); if (!result.ok) break;
  }
  return results;
}

export interface ReturnTasksOfReleasedWorkerDeps extends ClaimTaskDeps {
  listTasks: (teamName: string, cwd: string) => Promise<TeamTask[]>;
}

const RELEASED_WORKER_TASK_STATUSES: ReadonlySet<TeamTaskStatus> = new Set<TeamTaskStatus>(['in_progress', 'pending', 'blocked']);

/**
 * Hands the tasks of a released worker back to the queue. Each owned task that is
 * in_progress, pending or blocked is re-read under its claim lock before it changes:
 * owner, claim and recovery fields are cleared and the version is bumped. in_progress and
 * pending become pending; blocked stays blocked. Failed, completed and other workers' tasks
 * are not touched, and no failure is recorded. Returns the changed task ids in ascending order.
 * A task whose lock cannot be taken throws an error with `taskId` and the ids already returned.
 */
export async function returnTasksOfReleasedWorker(workerName: string, deps: ReturnTasksOfReleasedWorkerDeps): Promise<string[]> {
  const candidates = (await deps.listTasks(deps.teamName, deps.cwd))
    .map((task) => deps.normalizeTask(task))
    .filter((task) => task.owner === workerName && RELEASED_WORKER_TASK_STATUSES.has(task.status))
    .map((task) => task.id)
    .sort((a, b) => Number(a) - Number(b));

  const returned: string[] = [];
  for (const taskId of candidates) {
    const lock = await deps.withTaskClaimLock(deps.teamName, taskId, deps.cwd, async () => {
      const current = await deps.readTask(deps.teamName, taskId, deps.cwd);
      if (!current) return false;

      const task = deps.normalizeTask(current);
      if (task.owner !== workerName || !RELEASED_WORKER_TASK_STATUSES.has(task.status)) return false;

      const updated: TeamTaskV2 = {
        ...task,
        status: task.status === 'blocked' ? 'blocked' : 'pending',
        owner: undefined,
        claim: undefined,
        recovery_reservation: undefined,
        recovery_adoption: undefined,
        version: task.version + 1,
      };
      await deps.writeAtomic(deps.taskFilePath(deps.teamName, taskId, deps.cwd), JSON.stringify(updated, null, 2));
      return true;
    });
    if (!lock.ok) {
      throw Object.assign(new Error(`task_release_lock_failed:${taskId}`), { taskId, returnedTaskIds: [...returned] });
    }
    if (lock.value) returned.push(taskId);
  }
  return returned;
}
