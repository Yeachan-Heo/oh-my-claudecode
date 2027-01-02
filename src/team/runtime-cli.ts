/**
 * CLI entry point for team runtime.
 * Reads JSON config from stdin, runs the instance-bound v2 runtime, and
 * writes structured JSON result to stdout.
 *
 * Bundled as CJS via esbuild (scripts/build-runtime-cli.mjs).
 */

import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, statSync } from 'fs';
import { rename, unlink, writeFile } from 'fs/promises';
import { basename, join } from 'path';
import type { TeamConfig as PersistedTeamConfig } from './types.js';
import { appendTeamEvent } from './events.js';
import { buildTeamLeaderGuidanceInput, deriveTeamLeaderGuidance } from './leader-nudge-guidance.js';
import { deriveWorkerAttention, formatWorkerAttention } from './worker-attention.js';
import { waitForSentinelReadiness } from './sentinel-gate.js';
import { sentinelLogPath } from '../hooks/factcheck/sentinel.js';
import { isRuntimeV2Enabled, startTeamV2, monitorTeamV2, shutdownTeamV2, executeRecoverDeadWorkerV2Owner, hasUnpersistedRecoveryPanes, prepareRecoveryOwnerBootstrap, reconcileCommittedTeamServices, runAutoMergeServiceLoop, stopTeamCadenceForHandOff, resumeTeamCadenceAfterHandOff, type AutoMergeServiceInput } from './runtime-v2.js';
import type { TeamSnapshotV2 } from './runtime-v2.js';
import { createSwallowedErrorLogger } from '../lib/swallowed-error.js';
import { parseRecoveryIntent, setRuntimeOwnerDispatch, type RecoveryCallerEnvironment, type RecoveryIntentRecord, type RecoveryRaiserIdentity, type RecoverDeadWorkerOwnerInput } from './runtime-owner-client.js';
import {
  isValidTeamInstanceId,
  isValidTmuxServerIdentity,
  type RecoverDeadWorkerV2Result,
  type TeamInstanceId,
  type TmuxServerIdentity,
} from './types.js';
import { absPath, TeamPaths, teamStateRoot } from './state-paths.js';
import { canonicalRecoveryPayloadHash, isSafeRecoveryRequestId, readRecoveryFinalState, readRecoveryOutcome, readRecoveryRequestReservation } from './recovery-request-store.js';
import { runWorkerActivationGate, type RecoveryActivationGate } from './worker-activation-gate.js';
import { readAndConsumeWorkerLaunchDescriptor, runWorkerLaunchBootstrap } from './worker-launch-ack.js';
import { readRevisionedTeamConfig, readTeamConfig, saveTeamConfigAtRevision } from './monitor.js';
import { resolveTaskFailureLimit } from './state/task-failures.js';
import { checkOwnerFence, currentProcessStartIdentity, isProcessIdentityDead, isValidProcessStartIdentity, processStartIdentitiesMayMatch, requireOwnerProcessIdentity, type OwnerFence } from './team-owner-epoch.js';
import { scaleFenceBlocksTeamMutations } from './scaling.js';
import { assertTeamInstanceUnderLock, createTeamInstanceBinding, withTeamInstanceLifecycleLock } from './team-instance.js';
import { runTmuxServerIdentityGuard } from './tmux-session.js';
import { quiesceMergeOrchestrators, resumeMergeOrchestrators } from './merge-orchestrator.js';
import { appendToLeaderInbox } from './leader-inbox.js';
export { runTmuxServerIdentityGuard } from './tmux-session.js';
import { ACP_WORKER_PROVIDERS, runAcpWorker, type AcpWorkerProvider } from './acp-worker.js';
import { refreshPaneRules } from './pane-rules-update.js';
import { refreshInstalledHookScript } from './provider-hooks-file.js';

hardenWindowsExeSearch();

export interface RuntimeWorkerPaneRefresh {
  authoritativePaneIds: string[];
  allWorkerPaneIdsKnown: boolean;
}

function normalizeRuntimeInstanceId(value: unknown): TeamInstanceId | null {
  return isValidTeamInstanceId(value) ? value.toLowerCase() : null;
}

function runtimeInstanceBinding(teamName: string, cwd: string, instanceId: string): ReturnType<typeof createTeamInstanceBinding> {
  const normalized = normalizeRuntimeInstanceId(instanceId);
  if (!normalized) throw new Error('team_instance_identity_missing');
  return createTeamInstanceBinding({ teamName, cwd, instanceId: normalized });
}

/** Preflight an instance binding without retaining the lifecycle lock. */
async function assertRuntimeInstance(
  teamName: string,
  cwd: string,
  instanceId: string | undefined,
): Promise<boolean> {
  const normalized = normalizeRuntimeInstanceId(instanceId);
  if (!normalized) return false;
  const binding = runtimeInstanceBinding(teamName, cwd, normalized);
  try {
    await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, () =>
      assertTeamInstanceUnderLock(binding),
    );
    return true;
  } catch {
    return false;
  }
}

/** Runtime handle for the v2 CLI path; holds only the fields this file reads or writes. */
interface RuntimeCliHandle {
  teamName: string;
  sessionName: string;
  leaderPaneId: string;
  ownsWindow?: boolean;
  workerPaneIds: string[];
  cwd: string;
}

/**
 * Retain startup panes for explicit cleanup, but include committed recovery
 * replacements from the revisioned config before publishing cleanup evidence.
 */
export async function refreshRuntimeWorkerPaneIds(
  runtime: { workerPaneIds: string[] },
  teamName: string,
  cwd: string,
  instanceId: string,
): Promise<RuntimeWorkerPaneRefresh | null> {
  const normalized = normalizeRuntimeInstanceId(instanceId);
  if (!normalized) throw new Error('team_instance_identity_missing');
  const binding = runtimeInstanceBinding(teamName, cwd, normalized);
  return withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
    await assertTeamInstanceUnderLock(binding);
    const current = await readRevisionedTeamConfig(teamName, cwd);
    if (!current) return null;
    if (!current.config.instance_id || current.config.instance_id.toLowerCase() !== normalized) {
      throw new Error('team_instance_identity_mismatch');
    }
    const authoritativePaneIds = current.config.workers
      .map(worker => worker.pane_id)
      .filter((paneId): paneId is string => typeof paneId === 'string' && paneId.length > 0);
    runtime.workerPaneIds = [...new Set([...runtime.workerPaneIds, ...authoritativePaneIds])];
    return {
      authoritativePaneIds,
      allWorkerPaneIdsKnown: authoritativePaneIds.length === current.config.workers.length,
    };
  });
}

export type AllDeadRecoveryEvidence = 'all_dead' | 'alive' | 'unknown' | 'clear';

export function classifyAllDeadRecoveryEvidence(
  refresh: RuntimeWorkerPaneRefresh,
  workers: TeamSnapshotV2['workers'],
  hasOutstanding: boolean,
): AllDeadRecoveryEvidence {
  if (!hasOutstanding) return 'clear';
  // A worker stopped on purpose by a sleep or a parked record has no provider by design: it does not vote.
  // A team where every worker is stopped on purpose is not all-dead either, so any grace is released before the pane checks.
  if (workers.length > 0 && workers.every(worker => worker.stoppedOnPurpose)) return 'clear';
  if (!refresh.allWorkerPaneIdsKnown || refresh.authoritativePaneIds.length === 0
    || workers.length !== refresh.authoritativePaneIds.length) return 'unknown';
  const voting = workers.filter(worker => !worker.stoppedOnPurpose);
  // The pane is an interactive shell that outlives its provider, so a known
  // provider state outranks pane liveness; unknown falls back to the pane.
  const liveness = voting.map(worker =>
    worker.providerLiveness === 'alive' || worker.providerLiveness === 'dead'
      ? worker.providerLiveness
      : worker.liveness);
  if (liveness.includes('alive')) return 'alive';
  if (liveness.includes('unknown')) return 'unknown';
  return 'all_dead';
}

function validateCanonicalRecoveryIntent(teamName: string, cwd: string, pathRecoveryId: string, path: string) {
  const intent = parseRecoveryIntent(readFileSync(path, 'utf8'));
  if (intent.team_name !== teamName || intent.recovery_id !== pathRecoveryId) throw new Error('invalid_persisted_state');
  const reservation = readRecoveryRequestReservation(cwd, intent.request_id);
  const workspaceHash = createHash('sha256').update(cwd).digest('hex');
  const expectedPayloadHash = canonicalRecoveryPayloadHash({ operation: 'recover-worker', workspaceHash,
    teamName: intent.team_name, workerName: intent.worker_name, instanceId: intent.instance_id });
  if (!reservation || reservation.kind !== 'reservation' || reservation.operation !== intent.operation
    || reservation.request_id !== intent.request_id || reservation.recovery_id !== intent.recovery_id
    || reservation.team_name !== intent.team_name || reservation.worker_name !== intent.worker_name
    || reservation.instance_id.toLowerCase() !== intent.instance_id.toLowerCase()
    || reservation.workspace_hash !== workspaceHash || intent.workspace_hash !== workspaceHash
    || reservation.payload_hash !== expectedPayloadHash || intent.payload_hash !== expectedPayloadHash) {
    throw new Error('invalid_persisted_state');
  }
  return intent;
}

/** Private owner dispatch entry point used by durable recovery admission. */
export async function handleRecoverDeadWorkerV2Owner(
  input: RecoverDeadWorkerOwnerInput,
  execute: (ownerInput: RecoverDeadWorkerOwnerInput) => Promise<RecoverDeadWorkerV2Result> = executeRecoverDeadWorkerV2Owner,
): Promise<RecoverDeadWorkerV2Result> {
  const normalizedInstanceId = normalizeRuntimeInstanceId(input.instanceId);
  if (!normalizedInstanceId) throw new Error('invalid_persisted_state');
  const reservation = readRecoveryRequestReservation(input.cwd, input.requestId);
  if (!reservation || reservation.kind !== 'reservation') throw new Error('invalid_persisted_state');
  const path = absPath(input.cwd, TeamPaths.recoveryIntent(input.teamName, reservation.recovery_id));
  const intent = validateCanonicalRecoveryIntent(input.teamName, input.cwd, reservation.recovery_id, path);
  if (intent.request_id !== input.requestId || intent.worker_name !== input.workerName
    || reservation.instance_id.toLowerCase() !== normalizedInstanceId
    || intent.instance_id.toLowerCase() !== normalizedInstanceId) throw new Error('invalid_persisted_state');
  if (!await assertRuntimeInstance(input.teamName, input.cwd, normalizedInstanceId)) {
    throw new Error('invalid_persisted_state');
  }
  // Only the verified intent decides the conversation mode; the caller's flag is never trusted.
  const ownerInput: RecoverDeadWorkerOwnerInput = { ...input };
  delete ownerInput.resumeConversation;
  if (intent.resume_conversation === true) ownerInput.resumeConversation = true;
  return execute(ownerInput);
}

export async function processPendingRecoveryIntents(
  teamName: string,
  cwd: string,
  execute: (input: RecoverDeadWorkerOwnerInput) => Promise<RecoverDeadWorkerV2Result> = handleRecoverDeadWorkerV2Owner,
  expectedInstanceId: string,
  skip?: (intent: RecoveryIntentRecord) => boolean,
): Promise<void> {
  const normalizedExpectedInstanceId = normalizeRuntimeInstanceId(expectedInstanceId);
  // A persistent caller must provide the immutable binding it owns.  Without
  // that proof, retain every intent rather than reconstructing authority from
  // the mutable same-name config.
  if (!normalizedExpectedInstanceId) return;
  const root = absPath(cwd, TeamPaths.recoveryIntents(teamName));
  let names: string[];
  try { names = readdirSync(root).filter(name => name.endsWith('.json')).sort(); } catch { return; }
  for (const name of names) {
    const path = join(root, name);
    try {
      const pathRecoveryId = basename(name, '.json');
      const intent = validateCanonicalRecoveryIntent(teamName, cwd, pathRecoveryId, path);
      if (intent.instance_id.toLowerCase() !== normalizedExpectedInstanceId) continue;
      if (skip?.(intent)) continue;
      if (!await assertRuntimeInstance(teamName, cwd, normalizedExpectedInstanceId)) continue;
      const ownerInput: RecoverDeadWorkerOwnerInput = {
        teamName,
        cwd,
        workerName: intent.worker_name,
        requestId: intent.request_id,
        instanceId: intent.instance_id,
        ...(intent.resume_conversation === true ? { resumeConversation: true } : {}),
      };
      const finalState = readRecoveryFinalState(cwd, intent.request_id);
      if (finalState.kind === 'invalid') throw new Error('invalid_persisted_state');
      let outcome = readRecoveryOutcome(cwd, intent.request_id);
      if (!outcome || outcome.kind !== 'final') {
        await execute(ownerInput);
        outcome = readRecoveryOutcome(cwd, intent.request_id);
      }
      if (outcome?.kind === 'final' && outcome.request_id === intent.request_id
        && outcome.recovery_id === intent.recovery_id && outcome.team_name === intent.team_name
        && outcome.worker_name === intent.worker_name
        && readRecoveryRequestReservation(cwd, intent.request_id)?.instance_id.toLowerCase() === normalizedExpectedInstanceId) {
        const binding = runtimeInstanceBinding(teamName, cwd, normalizedExpectedInstanceId);
        await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
          await assertTeamInstanceUnderLock(binding);
          await unlink(path).catch(() => undefined);
        });
      }
    } catch (error) {
      process.stderr.write(`[runtime-cli/v2] recovery intent ${name} failed: ${error}\n`);
    }
  }
}


async function updateAllDeadRecoveryGraceUnderLock(
  teamName: string,
  cwd: string,
  evidence: AllDeadRecoveryEvidence,
  nowMs = Date.now(),
): Promise<{ deadlineAt: number | null; expired: boolean }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await readRevisionedTeamConfig(teamName, cwd);
    if (!current) return { deadlineAt: null, expired: false };
    const existingDeadline = Date.parse(current.config.all_dead_recovery?.deadline_at ?? '');
    if (evidence === 'unknown') {
      return { deadlineAt: Number.isFinite(existingDeadline) ? existingDeadline : null, expired: false };
    }
    if (evidence === 'all_dead' && Number.isFinite(existingDeadline)) {
      return { deadlineAt: existingDeadline, expired: nowMs >= existingDeadline };
    }
    if ((evidence === 'alive' || evidence === 'clear') && !current.config.all_dead_recovery) return { deadlineAt: null, expired: false };
    const nextRevision = current.stateRevision + 1;
    const deadlineAt = nowMs + 300_000;
    const nextConfig = { ...current.config, state_revision: nextRevision,
      all_dead_recovery: evidence === 'all_dead'
        ? { detected_at: new Date(nowMs).toISOString(), deadline_at: new Date(deadlineAt).toISOString(), state_revision: nextRevision }
        : undefined };
    if (await saveTeamConfigAtRevision(nextConfig, current.stateRevision, cwd, undefined, {
      ...(current.config.all_dead_recovery && evidence !== 'all_dead'
        ? { release: { all_dead_recovery: true as const } }
        : {}),
      ...(current.config.all_dead_recovery && evidence === 'all_dead'
        && current.config.all_dead_recovery.deadline_at !== nextConfig.all_dead_recovery?.deadline_at
        ? { reclaim: { all_dead_recovery: true as const } }
        : {}),
    })) {
      return { deadlineAt: evidence === 'all_dead' ? deadlineAt : null, expired: false };
    }
  }
  throw new Error('stale_state_revision');
}

export async function updateAllDeadRecoveryGrace(
  teamName: string,
  cwd: string,
  evidence: AllDeadRecoveryEvidence,
  nowMs = Date.now(),
  instanceId: string,
): Promise<{ deadlineAt: number | null; expired: boolean }> {
  const normalized = normalizeRuntimeInstanceId(instanceId);
  if (!normalized) return { deadlineAt: null, expired: false };
  const binding = runtimeInstanceBinding(teamName, cwd, normalized);
  return withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
    await assertTeamInstanceUnderLock(binding);
    return updateAllDeadRecoveryGraceUnderLock(teamName, cwd, evidence, nowMs);
  });
}

function canonicalRecoveryIntentEntryId(name: string, path: string): string | null {
  if (!name.endsWith('.json')) return null;
  const recoveryId = basename(name, '.json');
  if (name !== `${recoveryId}.json` || !isSafeRecoveryRequestId(recoveryId)) return null;
  try {
    return lstatSync(path).isFile() ? recoveryId : null;
  } catch {
    return null;
  }
}

function hasVerifiedTerminalRepairForMalformedIntent(
  teamName: string,
  cwd: string,
  recoveryId: string,
  path: string,
): boolean {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (raw.team_name !== teamName || raw.recovery_id !== recoveryId
      || typeof raw.request_id !== 'string' || !isSafeRecoveryRequestId(raw.request_id)
      || typeof raw.worker_name !== 'string' || raw.worker_name.length === 0) return false;
    const final = readRecoveryFinalState(cwd, raw.request_id);
    return final.kind === 'valid' && final.final.recovery_id === recoveryId
      && final.final.team_name === teamName && final.final.worker_name === raw.worker_name;
  } catch {
    return false;
  }
}

function malformedIntentMayPredateDeadline(path: string, deadlineAt: number): boolean {
  try {
    const metadata = lstatSync(path);
    // mtime can establish that a record is old, but cannot prove that an
    // otherwise unverifiable record was created after the deadline.
    if (Number.isFinite(metadata.mtimeMs) && metadata.mtimeMs <= deadlineAt) return true;
    // Only a filesystem creation timestamp can make a malformed record
    // clearly new; any unavailable or ambiguous timestamp fails closed.
    if (Number.isFinite(metadata.birthtimeMs) && metadata.birthtimeMs > 0) {
      return metadata.birthtimeMs <= deadlineAt;
    }
    return true;
  } catch {
    return true;
  }
}

function canonicalRecoveryAdmissionEntryId(name: string, path: string): string | null {
  if (!name.endsWith('.pending.json')) return null;
  const requestId = name.slice(0, -'.pending.json'.length);
  if (name !== `${requestId}.pending.json` || !isSafeRecoveryRequestId(requestId)) return null;
  try {
    return lstatSync(path).isFile() ? requestId : null;
  } catch {
    return null;
  }
}

function malformedAdmissionMayPredateDeadline(path: string, deadlineAt: number): boolean {
  try {
    const metadata = lstatSync(path);
    if (!metadata.isFile()) return true;
    // An old mtime proves the admission predated the deadline. A later mtime
    // may be a repair or corruption touch, so only a trustworthy birthtime
    // strictly after the deadline can prove it is new.
    if (Number.isFinite(metadata.mtimeMs) && metadata.mtimeMs <= deadlineAt) return true;
    if (Number.isFinite(metadata.birthtimeMs) && metadata.birthtimeMs > 0) {
      return metadata.birthtimeMs <= deadlineAt;
    }
    return true;
  } catch {
    return true;
  }
}

export function hasPendingRecoveryIntentBeforeDeadline(
  teamName: string,
  cwd: string,
  deadlineAt: number,
  expectedInstanceId: TeamInstanceId,
): boolean {
  const normalizedExpectedInstanceId = normalizeRuntimeInstanceId(expectedInstanceId);
  if (!normalizedExpectedInstanceId) return true;
  const root = absPath(cwd, TeamPaths.recoveryIntents(teamName));
  let names: string[];
  try { names = readdirSync(root).filter(name => name.endsWith('.json')); } catch { return false; }
  for (const name of names) {
    const path = join(root, name);
    const recoveryId = canonicalRecoveryIntentEntryId(name, path);
    if (!recoveryId) continue;
    try {
      const intent = validateCanonicalRecoveryIntent(teamName, cwd, recoveryId, path);
      // A fully validated intent for another immutable incarnation belongs to
      // that incarnation's recovery lifecycle. It must not veto this
      // instance's expiry, even if the old request remains pending forever.
      if (intent.instance_id.toLowerCase() !== normalizedExpectedInstanceId) continue;
      const createdAt = Date.parse(intent.created_at);
      const outcome = readRecoveryOutcome(cwd, intent.request_id);
      if (createdAt <= deadlineAt && (!outcome || outcome.kind !== 'final')) return true;
    } catch {
      if (malformedIntentMayPredateDeadline(path, deadlineAt)
        && !hasVerifiedTerminalRepairForMalformedIntent(teamName, cwd, recoveryId, path)) return true;
    }
  }
  return false;
}

export function hasPendingRecoveryAdmissionBeforeDeadline(
  teamName: string,
  cwd: string,
  deadlineAt: number,
  expectedInstanceId: TeamInstanceId,
): boolean {
  const normalizedExpectedInstanceId = normalizeRuntimeInstanceId(expectedInstanceId);
  if (!normalizedExpectedInstanceId) return true;
  const workspaceHash = createHash('sha256').update(cwd).digest('hex');
  const root = absPath(cwd, TeamPaths.recoveryRequestsRoot());
  let names: string[];
  try { names = readdirSync(root).filter(name => name.endsWith('.pending.json')); } catch { return false; }
  for (const name of names) {
    const path = join(root, name);
    const requestId = canonicalRecoveryAdmissionEntryId(name, path);
    if (!requestId) continue;
    try {
      const reservation = readRecoveryRequestReservation(cwd, requestId);
      if (!reservation) throw new Error('invalid_persisted_state');
      if (reservation.team_name !== teamName || reservation.workspace_hash !== workspaceHash
        || Date.parse(reservation.created_at) > deadlineAt) continue;
      // This is a complete, hash- and path-validated reservation for a
      // different team incarnation. Preserve it, but do not let it block the
      // current instance's expiry.
      if (reservation.instance_id.toLowerCase() !== normalizedExpectedInstanceId) continue;
      const outcome = readRecoveryOutcome(cwd, requestId);
      if (!outcome || outcome.kind !== 'final') return true;
    } catch {
      // Only a fully validated reservation can establish that this canonical
      // entry belongs to another team or workspace. An invalid tuple/hash is
      // indistinguishable from a corrupted predeadline local admission.
      if (malformedAdmissionMayPredateDeadline(path, deadlineAt)) return true;
    }
  }
  return false;
}

export async function fenceAllDeadRecoveryExpiry(teamName: string, cwd: string, deadlineAt: number, instanceId: string): Promise<boolean> {
  const normalized = normalizeRuntimeInstanceId(instanceId);
  if (!normalized) return false;
  const binding = runtimeInstanceBinding(teamName, cwd, normalized);
  return withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
    try {
      await assertTeamInstanceUnderLock(binding);
    } catch {
      return false;
    }
    const current = await readRevisionedTeamConfig(teamName, cwd);
    if (!current || Date.parse(current.config.all_dead_recovery?.deadline_at ?? '') !== deadlineAt
      || Date.now() < deadlineAt || current.config.lifecycle_state === 'shutting_down' || current.config.lifecycle_state === 'stopped') return false;
    // The team may have started sleeping after the monitor read its evidence; its stopped workers are parked on purpose, not dead.
    if (current.config.sleep !== undefined) return false;
    if (hasPendingRecoveryAdmissionBeforeDeadline(teamName, cwd, deadlineAt, normalized)
      || hasPendingRecoveryIntentBeforeDeadline(teamName, cwd, deadlineAt, normalized)) return false;
    const nextRevision = current.stateRevision + 1;
    const processStartedAt = currentProcessStartIdentity();
    if (!processStartedAt) return false;
    const expiryNonce = `all-dead-expiry:${deadlineAt}`;
    const shutdownAttempt = {
      nonce: expiryNonce,
      instance_id: normalized,
      pid: process.pid,
      process_started_at: processStartedAt,
      state_revision: nextRevision,
      created_at: new Date().toISOString(),
    } as NonNullable<PersistedTeamConfig['shutdown_attempt']> & { instance_id?: string };
    return saveTeamConfigAtRevision({ ...current.config, lifecycle_state: 'shutting_down', all_dead_recovery: undefined,
      shutdown_attempt: shutdownAttempt,
      state_revision: nextRevision },
      current.stateRevision, cwd, undefined, {
        release: { all_dead_recovery: true },
        ...(current.config.shutdown_attempt ? { reclaim: { shutdown_attempt: true as const } } : {}),
      });
  });
}

export interface PersistentRecoveryOwnerLoopOptions {
  expectedEpoch?: number;
  /** The process that raised this owner, when the raise came from a recovery request. */
  raiser?: RecoveryRaiserIdentity | null;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  execute?: (input: RecoverDeadWorkerOwnerInput) => Promise<RecoverDeadWorkerV2Result>;
  processIntents?: (teamName: string, cwd: string, expectedInstanceId: string, skip: (intent: RecoveryIntentRecord) => boolean) => Promise<void>;
  reconcileServices?: (config: PersistedTeamConfig, cwd: string) => Promise<'synced' | 'repair_required'>;
  monitor?: (teamName: string, cwd: string, expectedInstanceId: string) => Promise<TeamSnapshotV2 | null>;
  verifyFence?: (input: RecoverDeadWorkerOwnerInput, fence: OwnerFence, expectedEpoch?: number) => boolean;
  shouldContinue?: (iteration: number) => boolean;
  shutdown?: (teamName: string, cwd: string, options: { force: boolean; instanceId: string; onlyIfShuttingDown: true; closedBy: 'runtime-exit' }) => Promise<void>;
  /** The cleanup a yielding owner runs before it exits. Resolves true when the merges were quiesced within its bound. */
  settleBeforeYield?: (teamName: string) => Promise<boolean>;
}

function ownsPersistentRecoveryFence(input: RecoverDeadWorkerOwnerInput, fence: OwnerFence, expectedEpoch?: number): boolean {
  if (expectedEpoch !== undefined && fence.epoch !== expectedEpoch) return false;
  const owner = checkOwnerFence(input.cwd, input.teamName, fence);
  if (!owner.ok || owner.record.pid !== process.pid || owner.record.process_started_at !== currentProcessStartIdentity()) return false;
  try { requireOwnerProcessIdentity(owner.record); } catch { return false; }
  return true;
}

/** A recovery intent only asks for a caller's environment while it is younger than this. */
const OWNER_YIELD_INTENT_MAX_AGE_MS = 120_000;

function isCallerProcessLive(caller: RecoveryCallerEnvironment): boolean {
  try {
    process.kill(caller.pid, 0);
  } catch {
    return false;
  }
  const observed = currentProcessStartIdentity(caller.pid);
  return observed !== null && processStartIdentitiesMayMatch(caller.process_started_at, observed);
}

/**
 * The owner keeps ownership of the request it was raised for until that request has a final result, while its raiser lives
 * and the intent is younger than the limit. Each of the three ends the hold: the final result, the raiser's death, or the age.
 */
function ownRequestHoldsOwner(cwd: string, intent: RecoveryIntentRecord, raiser: RecoveryRaiserIdentity | null): boolean {
  if (!raiser || isProcessIdentityDead({ pid: raiser.pid, process_started_at: raiser.processStartedAt })) return false;
  if (Date.now() - Date.parse(intent.created_at) >= OWNER_YIELD_INTENT_MAX_AGE_MS) return false;
  return readRecoveryOutcome(cwd, intent.request_id)?.kind !== 'final';
}

/**
 * Whether a live caller that lacks a missing launch variable should receive this owner's ownership. The caller is not served
 * when it lacks a name this worker needs and offers no name this owner lacks: this owner already holds what the caller would
 * add.
 */
function callerYieldsOwnership(
  intent: RecoveryIntentRecord,
  cwd: string,
  config: PersistedTeamConfig,
  raiser: RecoveryRaiserIdentity | null,
): boolean {
  const caller = intent.caller_env;
  if (!caller) return false;
  if (Date.now() - Date.parse(intent.created_at) >= OWNER_YIELD_INTENT_MAX_AGE_MS) return false;
  if (readRecoveryOutcome(cwd, intent.request_id)?.kind === 'final') return false;
  if (!isCallerProcessLive(caller)) return false;
  if (raiser && caller.pid === raiser.pid && processStartIdentitiesMayMatch(caller.process_started_at, raiser.processStartedAt)) return false;
  const needed = config.workers?.find(worker => worker.name === intent.worker_name)?.launch_env_missing_names ?? [];
  const callerLacksNeeded = needed.some(name => !caller.names.includes(name));
  const ownerHoldsAllOfCaller = caller.names.every(name => Boolean(process.env[name]));
  return !(callerLacksNeeded && ownerHoldsAllOfCaller);
}

/**
 * Whether this owner hands its ownership to a live caller whose environment it lacks. The owner keeps ownership while a
 * recovery is active, while scaling or shutdown is in progress, while it holds an unpersisted recovery pane, and while it
 * still owes its own raised request a final result (see ownRequestHoldsOwner). A caller that holds any requested name wins
 * even when this owner holds the same name, since the caller's value may be newer, unless callerYieldsOwnership keeps it.
 */
function recoveryOwnerYieldsToCaller(
  teamName: string,
  cwd: string,
  expectedInstanceId: TeamInstanceId,
  config: PersistedTeamConfig,
  own: { requestId: string; raiser: RecoveryRaiserIdentity | null },
): boolean {
  if (config.active_recovery || scaleFenceBlocksTeamMutations(config) || config.lifecycle_state === 'shutting_down'
    || config.shutdown_attempt !== undefined || hasUnpersistedRecoveryPanes()) return false;
  const root = absPath(cwd, TeamPaths.recoveryIntents(teamName));
  let names: string[];
  try { names = readdirSync(root).filter(name => name.endsWith('.json')); } catch { return false; }
  const intents: RecoveryIntentRecord[] = [];
  for (const name of names) {
    const path = join(root, name);
    const recoveryId = canonicalRecoveryIntentEntryId(name, path);
    if (!recoveryId) continue;
    let intent: RecoveryIntentRecord;
    try { intent = validateCanonicalRecoveryIntent(teamName, cwd, recoveryId, path); } catch { continue; }
    if (intent.instance_id.toLowerCase() === expectedInstanceId) intents.push(intent);
  }
  const ownIntent = intents.find(intent => intent.request_id === own.requestId);
  if (ownIntent && ownRequestHoldsOwner(cwd, ownIntent, own.raiser)) return false;
  return intents.some(intent => callerYieldsOwnership(intent, cwd, config, own.raiser));
}

/**
 * Keep a detached successor alive as a normal v2 owner. It never starts a
 * team: it drains durable recovery intent, reconciles durable services, and
 * maintains persisted all-dead grace while its exact epoch is authoritative.
 * Resolves to 'yielded' when it hands ownership to a caller that holds a missing launch variable, after its exit cleanup; the intent stays pending for the next owner.
 * A caller that dies during the cleanup, or whose state cannot be read, does not hand over: the owner keeps serving.
 * A cleanup that does not finish still yields, but first leaves a note in the leader inbox to retry the wake or recover-worker.
 */
export async function runPersistentRecoveryOwnerLoop(
  input: RecoverDeadWorkerOwnerInput,
  options: PersistentRecoveryOwnerLoopOptions = {},
): Promise<'yielded' | void> {
  const execute = options.execute ?? handleRecoverDeadWorkerV2Owner;
  const expectedInstanceId = normalizeRuntimeInstanceId(input.instanceId);
  if (!expectedInstanceId) return;
  const processIntents = options.processIntents
    ?? ((teamName: string, cwd: string, instanceId: string, skip: (intent: RecoveryIntentRecord) => boolean) =>
      processPendingRecoveryIntents(teamName, cwd, options.execute, instanceId, skip));
  const reconcileServices = options.reconcileServices ?? reconcileCommittedTeamServices;
  const monitor = options.monitor ?? monitorTeamV2;
  const sleep = options.sleep ?? (async ms => { await new Promise(resolve => setTimeout(resolve, ms)); });
  const shutdown = options.shutdown ?? shutdownTeamV2;
  const settleBeforeYield = options.settleBeforeYield ?? settleRecoveryOwnerBeforeExit;
  let iteration = 0;
  let bootstrapBindingRequired = Boolean(input.bootstrap);
  let bootstrapPending = true;
  // Set when a hand-off lifted the commit cadence but the merge resume threw; the next pass that keeps serving retries it.
  let mergeResumePending = false;
  while (options.shouldContinue?.(iteration) ?? true) {
    let current: Awaited<ReturnType<typeof readRevisionedTeamConfig>>;
    try { current = await readRevisionedTeamConfig(input.teamName, input.cwd); } catch (error) {
      process.stderr.write(`[runtime-cli/v2] recovery owner config maintenance failed: ${error}\n`);
      await sleep(options.pollIntervalMs ?? 250);
      continue;
    }
    if (!current || !current.config.instance_id
      || current.config.instance_id.toLowerCase() !== expectedInstanceId
      || current.config.lifecycle_state === 'stopped') return;
    const configured = current.config.runtime_owner_epoch;
    if (!configured || (options.expectedEpoch !== undefined && configured.epoch !== options.expectedEpoch)
      || (input.bootstrap && (configured.pid !== input.bootstrap.pid || configured.process_started_at !== input.bootstrap.processStartedAt
        || configured.nonce !== input.bootstrap.nonce))) return;
    const activeRecovery = current.config.active_recovery;
    if (bootstrapBindingRequired && input.bootstrap && (configured.epoch !== input.bootstrap.expectedEpoch || configured.nonce !== input.bootstrap.nonce
      || configured.pid !== input.bootstrap.pid || configured.process_started_at !== input.bootstrap.processStartedAt
      || activeRecovery?.request_id !== input.requestId || activeRecovery?.recovery_id !== input.bootstrap.recoveryId
      || activeRecovery?.worker_name !== input.workerName || activeRecovery?.owner_epoch !== configured.epoch
      || activeRecovery?.owner_nonce !== configured.nonce)) return;
    const fence = { epoch: configured.epoch, nonce: configured.nonce };
    const fenceOwned = options.verifyFence?.(input, fence, options.expectedEpoch)
      ?? ownsPersistentRecoveryFence(input, fence, options.expectedEpoch);
    if (!fenceOwned) return;
    if (current.config.lifecycle_state === 'shutting_down') {
      try {
        await shutdown(input.teamName, input.cwd, {
          force: true,
          instanceId: expectedInstanceId,
          onlyIfShuttingDown: true,
          closedBy: 'runtime-exit',
        });
      } catch (error) {
        process.stderr.write(`[runtime-cli/v2] recovery owner terminal cleanup failed: ${error}\n`);
      }
      iteration += 1;
      if (!(options.shouldContinue?.(iteration) ?? true)) return;
      await sleep(options.pollIntervalMs ?? 250);
      continue;
    }
    if (bootstrapPending) {
      bootstrapPending = false;
      try {
        if (!await assertRuntimeInstance(input.teamName, input.cwd, expectedInstanceId)) return;
        await execute(input);
        const afterBootstrap = await readRevisionedTeamConfig(input.teamName, input.cwd);
        const afterActive = afterBootstrap?.config.active_recovery;
        if (afterBootstrap?.config.runtime_owner_epoch?.epoch === fence.epoch
          && afterBootstrap.config.runtime_owner_epoch.nonce === fence.nonce
          && (!afterActive || afterActive.request_id !== input.requestId || afterActive.recovery_id !== input.bootstrap?.recoveryId)) {
          bootstrapBindingRequired = false;
        }
      } catch (error) {
        process.stderr.write(`[runtime-cli/v2] recovery owner bootstrap intent failed: ${error}\n`);
      }
    }

    try {
      const binding = runtimeInstanceBinding(input.teamName, input.cwd, expectedInstanceId);
      const yieldsToCaller = (config: PersistedTeamConfig): boolean => recoveryOwnerYieldsToCaller(input.teamName, input.cwd,
        expectedInstanceId, config, { requestId: input.requestId, raiser: options.raiser ?? null });
      const callerStillYields = async (): Promise<boolean> => {
        try {
          return await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
            await assertTeamInstanceUnderLock(binding);
            const latest = await readRevisionedTeamConfig(input.teamName, input.cwd);
            return Boolean(latest && yieldsToCaller(latest.config));
          });
        } catch (error) {
          // An unreadable caller state is not a hand-over: the owner keeps serving.
          process.stderr.write(`[runtime-cli/v2] recovery owner could not confirm the caller takes ownership: ${error}\n`);
          return false;
        }
      };
      // The owner runs the intent it was raised for (execute above) before it may yield to another caller.
      const yielded = await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
        await assertTeamInstanceUnderLock(binding);
        // Re-read under the lock: execute() above may have committed a new config.
        const latest = await readRevisionedTeamConfig(input.teamName, input.cwd);
        if (latest && yieldsToCaller(latest.config)) return true;
        // This owner keeps serving, so a merge resume that failed on a hand-off is retried now.
        if (mergeResumePending) mergeResumePending = !resumeMergesAfterHandOff();
        await reconcileServices(latest?.config ?? current.config, input.cwd);
        return false;
      });
      if (yielded) {
        // The cleanup runs first. A caller that died during it, or whose state cannot be read, leaves nobody to hand to: this
        // owner keeps serving its intents, and the services it stopped for the hand-over are resumed. A caller still alive gets
        // the ownership, as before. An unfinished cleanup hands over too, but the leader is asked to retry the wake first.
        if (!await settleBeforeYield(input.teamName)) {
          await noteUnsettledHandOff(input.teamName, input.cwd, input.workerName);
          return 'yielded';
        }
        if (await callerStillYields()) return 'yielded';
        if (!resumeMergesAfterHandOff()) mergeResumePending = true;
        resumeTeamCadenceAfterHandOff(input.teamName);
        continue;
      }
    } catch (error) {
      process.stderr.write(`[runtime-cli/v2] recovery owner service maintenance failed: ${error}\n`);
    }
    try {
      if (!await assertRuntimeInstance(input.teamName, input.cwd, expectedInstanceId)) return;
      // This owner serves its own request and the intents that need no caller environment. An intent of a caller that
      // takes ownership stays pending, for the owner it is handed to.
      const intentConfig = (await readRevisionedTeamConfig(input.teamName, input.cwd))?.config ?? current.config;
      await processIntents(input.teamName, input.cwd, expectedInstanceId,
        intent => intent.request_id !== input.requestId
          && callerYieldsOwnership(intent, input.cwd, intentConfig, options.raiser ?? null));
    } catch (error) {
      process.stderr.write(`[runtime-cli/v2] recovery owner intent maintenance failed: ${error}\n`);
    }

    let afterIntents: Awaited<ReturnType<typeof readRevisionedTeamConfig>>;
    try { afterIntents = await readRevisionedTeamConfig(input.teamName, input.cwd); } catch (error) {
      process.stderr.write(`[runtime-cli/v2] recovery owner config maintenance failed: ${error}\n`);
      await sleep(options.pollIntervalMs ?? 250);
      continue;
    }
    if (!afterIntents || !afterIntents.config.instance_id
      || afterIntents.config.instance_id.toLowerCase() !== expectedInstanceId
      || afterIntents.config.lifecycle_state === 'stopped') return;
    const afterOwner = afterIntents.config.runtime_owner_epoch;
    const afterActive = afterIntents.config.active_recovery;
    if (bootstrapBindingRequired && input.bootstrap && afterOwner?.epoch === fence.epoch
      && afterOwner.nonce === fence.nonce && afterOwner.pid === input.bootstrap.pid
      && afterOwner.process_started_at === input.bootstrap.processStartedAt
      && (!afterActive || afterActive.request_id !== input.requestId || afterActive.recovery_id !== input.bootstrap.recoveryId)) {
      bootstrapBindingRequired = false;
    }
    if (afterOwner?.epoch !== fence.epoch || afterOwner?.nonce !== fence.nonce
      || (input.bootstrap && (afterOwner?.pid !== input.bootstrap.pid || afterOwner?.process_started_at !== input.bootstrap.processStartedAt
        || afterOwner?.nonce !== input.bootstrap.nonce))
      || (bootstrapBindingRequired && input.bootstrap && (afterActive?.request_id !== input.requestId || afterActive?.recovery_id !== input.bootstrap.recoveryId
        || afterActive?.owner_epoch !== afterOwner?.epoch || afterActive?.owner_nonce !== afterOwner?.nonce))
      || !(options.verifyFence?.(input, fence, options.expectedEpoch)
        ?? ownsPersistentRecoveryFence(input, fence, options.expectedEpoch))) return;
    if (afterIntents.config.lifecycle_state === 'shutting_down') {
      try {
        await shutdown(input.teamName, input.cwd, {
          force: true,
          instanceId: expectedInstanceId,
          onlyIfShuttingDown: true,
          closedBy: 'runtime-exit',
        });
      } catch (error) {
        process.stderr.write(`[runtime-cli/v2] recovery owner terminal cleanup failed: ${error}\n`);
      }
      iteration += 1;
      if (!(options.shouldContinue?.(iteration) ?? true)) return;
      await sleep(options.pollIntervalMs ?? 250);
      continue;
    }

    const panes = afterIntents.config.workers.map(worker => worker.pane_id).filter((pane): pane is string => Boolean(pane));
    const refresh = { authoritativePaneIds: panes, allWorkerPaneIdsKnown: panes.length === afterIntents.config.workers.length };
    let snapshot: TeamSnapshotV2 | null = null;
    try {
      if (!await assertRuntimeInstance(input.teamName, input.cwd, expectedInstanceId)) return;
      snapshot = await monitor(input.teamName, input.cwd, expectedInstanceId);
    } catch (error) {
      process.stderr.write(`[runtime-cli/v2] recovery owner monitor maintenance failed: ${error}\n`);
    }
    if (snapshot) {
      const outstanding = snapshot.tasks.pending + snapshot.tasks.blocked + snapshot.tasks.in_progress > 0;
      const evidence = classifyAllDeadRecoveryEvidence(refresh, snapshot.workers, outstanding);
      try {
        const grace = await updateAllDeadRecoveryGrace(input.teamName, input.cwd, evidence, Date.now(), expectedInstanceId);
        if (evidence === 'all_dead' && grace.expired && grace.deadlineAt !== null) {
          await fenceAllDeadRecoveryExpiry(input.teamName, input.cwd, grace.deadlineAt, expectedInstanceId);
        }
      } catch (error) {
        process.stderr.write(`[runtime-cli/v2] recovery owner all-dead maintenance failed: ${error}\n`);
      }
    }
    iteration += 1;
    if (!(options.shouldContinue?.(iteration) ?? true)) return;
    await sleep(options.pollIntervalMs ?? 250);
  }
}

interface CliInput {
  teamName: string;
  instanceId: string;
  workerCount?: number;
  agentTypes: string[];
  tasks: Array<{ subject: string; description: string }>;
  cwd: string;
  newWindow?: boolean;
  pollIntervalMs?: number;
  sentinelGateTimeoutMs?: number;
  sentinelGatePollIntervalMs?: number;
  /** v2-only: when true, start the merge orchestrator (auto-merge + fan-out rebase). */
  autoMerge?: boolean;
}

interface TaskResult {
  taskId: string;
  status: string;
  summary: string;
}

interface CliOutput {
  status: 'completed' | 'failed';
  teamName: string;
  instanceId: string;
  taskResults: TaskResult[];
  duration: number;
  workerCount: number;
}

export type TerminalPhaseResult = 'complete' | 'failed' | 'cancelled';

export interface TerminalCliResult {
  output: CliOutput;
  exitCode: number;
  notice: string;
}

export async function writeResultArtifact(
  output: CliOutput,
  finishedAt: string,
  jobId: string | undefined = process.env.OMC_JOB_ID,
  omcJobsDir: string | undefined = process.env.OMC_JOBS_DIR,
): Promise<void> {
  if (!jobId || !omcJobsDir) return;
  if (!output.instanceId || !isValidTeamInstanceId(output.instanceId)) {
    throw new Error('result_artifact_instance_identity_missing');
  }
  const resultPath = join(omcJobsDir, `${jobId}-result.json`);
  const tmpPath = `${resultPath}.tmp`;
  await writeFile(
    tmpPath,
    JSON.stringify({ ...output, finishedAt }),
    'utf-8',
  );
  await rename(tmpPath, resultPath);
}

export function buildCliOutput(
  stateRoot: string,
  teamName: string,
  status: 'completed' | 'failed',
  workerCount: number,
  startTimeMs: number,
  instanceId: string,
): CliOutput {
  const normalizedInstanceId = normalizeRuntimeInstanceId(instanceId);
  if (!normalizedInstanceId) throw new Error('result_instance_identity_missing');
  const taskResults = collectTaskResults(stateRoot);
  const duration = (Date.now() - startTimeMs) / 1000;
  return {
    status,
    teamName,
    instanceId: normalizedInstanceId,
    taskResults,
    duration,
    workerCount,
  };
}

export function buildTerminalCliResult(
  stateRoot: string,
  teamName: string,
  phase: TerminalPhaseResult,
  workerCount: number,
  startTimeMs: number,
  instanceId: string,
): TerminalCliResult {
  const status = phase === 'complete' ? 'completed' : 'failed';
  return {
    output: buildCliOutput(stateRoot, teamName, status, workerCount, startTimeMs, instanceId),
    exitCode: status === 'completed' ? 0 : 1,
    notice: `[runtime-cli] phase=${phase} reached terminal state; preserving team state for inspection. Run "omc team shutdown ${teamName}" when explicit cleanup is desired.\n`,
  };
}

/**
 * Capture terminal output while the original instance lifecycle lock is held.
 * The returned object contains only copied task values, so it remains an
 * immutable snapshot after shutdown or a same-name replacement.
 */
export async function captureTerminalCliResult(
  cwd: string,
  stateRoot: string,
  teamName: string,
  phase: TerminalPhaseResult,
  workerCount: number,
  startTimeMs: number,
  instanceId: string,
): Promise<TerminalCliResult> {
  const binding = runtimeInstanceBinding(teamName, cwd, instanceId);
  return withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
    await assertTeamInstanceUnderLock(binding);
    const result = buildTerminalCliResult(stateRoot, teamName, phase, workerCount, startTimeMs, binding.instance_id);
    return {
      ...result,
      output: {
        ...result.output,
        taskResults: result.output.taskResults.map(task => ({ ...task })),
      },
    };
  });
}

async function writePanesFile(
  jobId: string | undefined,
  instanceId: string,
  teamName: string,
  cwd: string,
  paneIds: string[],
  leaderPaneId: string,
  sessionName: string,
  ownsWindow: boolean,
): Promise<void> {
  const omcJobsDir = process.env.OMC_JOBS_DIR;
  if (!jobId || !omcJobsDir) return;
  const normalized = normalizeRuntimeInstanceId(instanceId);
  if (!normalized) throw new Error('pane_artifact_instance_mismatch');
  const binding = runtimeInstanceBinding(teamName, cwd, normalized);
  await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
    await assertTeamInstanceUnderLock(binding);
    const current = await readRevisionedTeamConfig(teamName, cwd);
    if (!current || !current.config.instance_id || current.config.instance_id.toLowerCase() !== normalized) {
      throw new Error('pane_artifact_instance_mismatch');
    }
    const workers = current.config.workers
      .filter(worker => typeof worker.pane_id === 'string' && worker.pane_id.trim().length > 0)
      .map(worker => {
        if (!worker.launch_attempt_id || worker.launch_attempt_id.trim().length === 0) {
          throw new Error(`pane_artifact_launch_attempt_missing:${worker.name}`);
        }
        return {
          workerName: worker.name,
          paneId: worker.pane_id!,
          launchAttemptId: worker.launch_attempt_id,
        };
      });
    const authoritativePaneIds = workers.map(worker => worker.paneId);
    if (new Set(authoritativePaneIds).size !== authoritativePaneIds.length) {
      throw new Error('pane_artifact_duplicate_pane');
    }
    if (authoritativePaneIds.some(paneId => !paneIds.includes(paneId))) {
      throw new Error('pane_artifact_missing_runtime_pane');
    }

    const panesPath = join(omcJobsDir, `${jobId}-panes.json`);
    await writeFile(
      panesPath + '.tmp',
      JSON.stringify({
        instanceId: normalized,
        paneIds: authoritativePaneIds,
        leaderPaneId,
        sessionName,
        ownsWindow,
        workers,
      }),
    );
    await rename(panesPath + '.tmp', panesPath);
  });
}

const MAX_FALLBACK_SUMMARY_CHARS = 2000;

/**
 * A task "final" is terse when it carries no substantive content: empty/
 * whitespace, or a bare acknowledgement like "Done." / "Ready." / "OK".
 * Such finals hide the real work that lives in the task's `.output` file,
 * so they are candidates for substitution. Anything else is treated as a
 * substantive final and preserved as-is.
 */
export function isTerseFinalSummary(summary: string): boolean {
  const trimmed = summary.trim();
  if (trimmed.length === 0) return true;
  const normalized = trimmed.toLowerCase().replace(/[\s.!]+$/g, '');
  const TERSE_ACKS = new Set([
    'done',
    'ready',
    'ok',
    'okay',
    'complete',
    'completed',
    'finished',
    'success',
    'all done',
    'task complete',
    'task completed',
  ]);
  return TERSE_ACKS.has(normalized);
}

/**
 * Locate the newest `.output` file recorded for a task under the team's
 * outputs directory and return its (bounded) content. Returns null when no
 * non-empty output file exists. Best-effort: never throws.
 */
export function readTaskOutputFallback(
  outputsDir: string,
  teamName: string,
  taskId: string,
): string | null {
  let entries: string[];
  try {
    entries = readdirSync(outputsDir);
  } catch {
    return null;
  }
  const prefix = `team-${teamName}-task-${taskId}-`;
  const candidates = entries.filter(f => f.startsWith(prefix) && f.endsWith('.md'));
  if (candidates.length === 0) return null;

  let newest: { path: string; mtime: number } | null = null;
  for (const name of candidates) {
    const full = join(outputsDir, name);
    try {
      const mtime = statSync(full).mtimeMs;
      if (!newest || mtime > newest.mtime) newest = { path: full, mtime };
    } catch {
      // skip unreadable entry
    }
  }
  if (!newest) return null;

  try {
    const content = readFileSync(newest.path, 'utf-8').trim();
    if (content.length === 0) return null;
    return content.length > MAX_FALLBACK_SUMMARY_CHARS
      ? content.slice(0, MAX_FALLBACK_SUMMARY_CHARS) + '\n... (truncated)'
      : content;
  } catch {
    return null;
  }
}

function collectTaskResults(stateRoot: string): TaskResult[] {
  const tasksDir = join(stateRoot, 'tasks');
  const teamName = basename(stateRoot);
  // stateRoot is `<omcRoot>/state/team/<teamName>`; outputs live at `<omcRoot>/outputs`.
  const outputsDir = join(stateRoot, '..', '..', '..', 'outputs');
  try {
    const files = readdirSync(tasksDir).filter(f => f.endsWith('.json'));
    return files.map(f => {
      try {
        const raw = readFileSync(join(tasksDir, f), 'utf-8');
        const task = JSON.parse(raw) as { id?: string; status?: string; result?: string; summary?: string };
        const taskId = task.id ?? f.replace('.json', '');
        let summary = (task.result ?? task.summary) ?? '';
        if (isTerseFinalSummary(summary)) {
          const fallback = readTaskOutputFallback(outputsDir, teamName, taskId);
          if (fallback) summary = fallback;
        }
        return {
          taskId,
          status: task.status ?? 'unknown',
          summary,
        };
      } catch {
        return { taskId: f.replace('.json', ''), status: 'unknown', summary: '' };
      }
    });
  } catch {
    return [];
  }
}

/**
 * Capture a terminal snapshot under the original instance binding, then tear
 * down the team and publish that immutable snapshot.
 */
export async function finalizeRuntimeShutdown<T>(
  collectOutput: () => Promise<T>,
  shutdown: () => Promise<void>,
  publishOutput: (output: T) => Promise<void>,
  instance: { teamName: string; cwd: string; instanceId: string },
): Promise<T> {
  const binding = runtimeInstanceBinding(instance.teamName, instance.cwd, instance.instanceId);
  const output = await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
    await assertTeamInstanceUnderLock(binding);
    return collectOutput();
  });
  await shutdown();
  await publishOutput(output);
  return output;
}

export interface RuntimeStartupShutdownBarrier {
  requestShutdown(): void;
  settleStartup(): void;
  waitForStartup(): Promise<void>;
  isShutdownRequested(): boolean;
}

export function createRuntimeStartupShutdownBarrier(): RuntimeStartupShutdownBarrier {
  let settled = false;
  let requested = false;
  let resolveCompletion!: () => void;
  const completion = new Promise<void>(resolve => { resolveCompletion = resolve; });
  return {
    requestShutdown: () => { requested = true; },
    settleStartup: () => {
      if (settled) return;
      settled = true;
      resolveCompletion();
    },
    waitForStartup: async () => {
      if (!settled) await completion;
    },
    isShutdownRequested: () => requested,
  };
}

export async function main(): Promise<void> {
  const startTime = Date.now();
  const logLeaderNudgeEventFailure = createSwallowedErrorLogger(
    'team.runtime-cli main appendTeamEvent failed',
  );

  // Read stdin
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  const rawInput = Buffer.concat(chunks).toString('utf-8').trim();

  let input: CliInput;
  try {
    input = JSON.parse(rawInput) as CliInput;
  } catch (err) {
    process.stderr.write(`[runtime-cli] Failed to parse stdin JSON: ${err}\n`);
    process.exit(1);
    return;
  }

  // Validate required fields
  const missing: string[] = [];
  if (!input.teamName) missing.push('teamName');
  if (!input.agentTypes || !Array.isArray(input.agentTypes) || input.agentTypes.length === 0) missing.push('agentTypes');
  if (!input.tasks || !Array.isArray(input.tasks) || input.tasks.length === 0) missing.push('tasks');
  if (typeof input.cwd !== 'string' || input.cwd.trim().length === 0) missing.push('cwd');
  if (!input.instanceId) missing.push('instanceId');
  if (missing.length > 0) {
    process.stderr.write(`[runtime-cli] Missing required fields: ${missing.join(', ')}\n`);
    process.exit(1);
    return;
  }
  if (!isValidTeamInstanceId(input.instanceId)) {
    process.stderr.write('[runtime-cli] Invalid instanceId: expected UUID\n');
    process.exit(1);
    return;
  }
  const instanceId = input.instanceId.toLowerCase();

  const {
    teamName,
    agentTypes,
    tasks,
    cwd,
    newWindow = false,
    pollIntervalMs = 5000,
    sentinelGateTimeoutMs = 30_000,
    sentinelGatePollIntervalMs = 250,
    autoMerge = false,
  } = input;

  const workerCount = input.workerCount ?? agentTypes.length;
  const stateRoot = teamStateRoot(cwd, teamName);

  if (!isRuntimeV2Enabled()) {
    process.stderr.write(
      '[runtime-cli] team_start_unsafe_runtime_v1: instance-bound provider cleanup requires runtime v2; set OMC_RUNTIME_V2=1\n',
    );
    process.exit(1);
    return;
  }
  let runtime: RuntimeCliHandle | null = null;
  let finalStatus: 'completed' | 'failed' = 'failed';
  let pollActive = true;
  const startupShutdown = createRuntimeStartupShutdownBarrier();
  let shutdownInFlight: Promise<void> | null = null;

  async function performShutdown(status: 'completed' | 'failed'): Promise<void> {
    await startupShutdown.waitForStartup();
    pollActive = false;
    finalStatus = status;


    const output = await finalizeRuntimeShutdown(
      async () => buildCliOutput(stateRoot, teamName, finalStatus, workerCount, startTime, instanceId),
      async () => {
        if (!runtime) return;
        try {
          const shutdown = await shutdownTeamV2(runtime.teamName, runtime.cwd, {
            instanceId,
            force: true,
            timeoutMs: 2_000,
            closedBy: 'runtime-exit',
          });
          if (shutdown.outcome !== 'cleaned') {
            throw new Error(`team_shutdown_${shutdown.outcome}:${shutdown.reason}`);
          }
        } catch (err) {
          process.stderr.write(`[runtime-cli] shutdown error: ${err}\n`);
          throw err;
        }
      },
      async publishedOutput => {
        const finishedAt = new Date().toISOString();
        try {
          await writeResultArtifact(publishedOutput, finishedAt);
        } catch (err) {
          process.stderr.write(`[runtime-cli] Failed to persist result artifact: ${err}\n`);
        }
      },
      { teamName, cwd, instanceId },
    );

    // 3. Write result to stdout
    process.stdout.write(JSON.stringify(output) + '\n');

    // 4. Exit
    process.exit(status === 'completed' ? 0 : 1);
  }
  function doShutdown(status: 'completed' | 'failed'): Promise<void> {
    if (!shutdownInFlight) shutdownInFlight = performShutdown(status);
    return shutdownInFlight;
  }

  async function exitWithoutShutdown(phase: TerminalPhaseResult): Promise<void> {
    pollActive = false;
    finalStatus = phase === 'complete' ? 'completed' : 'failed';
    const result = await captureTerminalCliResult(cwd, stateRoot, teamName, phase, workerCount, startTime, instanceId);
    process.stderr.write(result.notice);
    try {
      await writeResultArtifact(result.output, new Date().toISOString());
    } catch (err) {
      process.stderr.write(`[runtime-cli] Failed to persist result artifact: ${err}\n`);
    }
    process.stdout.write(JSON.stringify(result.output) + '\n');
    process.exit(result.exitCode);
  }

  // Register signal handlers before poll loop
  process.on('SIGINT', () => {
    startupShutdown.requestShutdown();
    process.stderr.write('[runtime-cli] Received SIGINT, shutting down...\n');
    doShutdown('failed').catch(() => process.exit(1));
  });
  process.on('SIGTERM', () => {
    startupShutdown.requestShutdown();
    process.stderr.write('[runtime-cli] Received SIGTERM, shutting down...\n');
    doShutdown('failed').catch(() => process.exit(1));
  });

  // Start the team — v2 uses direct tmux spawn with CLI API inbox (no done.json, no watchdog)
  // Published pane rules are fetched only for a team with a non-Claude agent. The fetch ends within 3 seconds and never fails the start.
  const fetchesPaneRules = agentTypes.some((agentType) => agentType !== 'claude');
  // A Codex or Cursor team refreshes an installed hook script as the terminal start does. It never changes a hooks file.
  const refreshesHookScript = agentTypes.some((agentType) => agentType === 'codex' || agentType === 'cursor');
  try {
    if (fetchesPaneRules) await refreshPaneRules();
    if (refreshesHookScript) refreshInstalledHookScript();
    const v2Runtime = await startTeamV2({
      teamName,
      instanceId,
      workerCount,
      agentTypes,
      tasks,
      cwd,
      newWindow,
      autoMerge,
    });
    if (v2Runtime.instanceId !== instanceId) {
      throw new Error('team_instance_identity_mismatch');
    }
    const v2PaneIds = v2Runtime.config.workers
      .map(w => w.pane_id)
      .filter((p): p is string => typeof p === 'string');
    runtime = {
      teamName: v2Runtime.teamName,
      sessionName: v2Runtime.sessionName,
      leaderPaneId: v2Runtime.config.leader_pane_id || '',
      ownsWindow: v2Runtime.ownsWindow,
      workerPaneIds: v2PaneIds,
      cwd,
    };
    setRuntimeOwnerDispatch(handleRecoverDeadWorkerV2Owner);
  } catch (err) {
    process.stderr.write(`[runtime-cli] startTeamV2 failed: ${err}\n`);
    if (!startupShutdown.isShutdownRequested()) process.exit(1);
    return;
  } finally {
    startupShutdown.settleStartup();
  }
  if (startupShutdown.isShutdownRequested()) return;

  // Persist pane IDs so MCP server can clean up explicitly via omc_run_team_cleanup.
  const jobId = process.env.OMC_JOB_ID;
  const expectedTaskCount = tasks.length;
  let mismatchStreak = 0;
  try {
    await writePanesFile(jobId, instanceId, teamName, cwd, runtime.workerPaneIds, runtime.leaderPaneId, runtime.sessionName, Boolean(runtime.ownsWindow));
  } catch (err) {
    process.stderr.write(`[runtime-cli] Failed to persist pane IDs: ${err}\n`);
  }

  // ── V2 event-driven poll loop (no watchdog) ────────────────────────────
  process.stderr.write('[runtime-cli] Using runtime v2 (event-driven, no watchdog)\n');
  let lastLeaderNudgeReason = '';
  // Recovery grace is persisted in revisioned config and survives owner restart.

  while (pollActive) {
      await new Promise(r => setTimeout(r, pollIntervalMs));
      if (!pollActive) break;
      // Checked again here, without waiting for the result; the stored last attempt keeps this to one request per interval.
      if (fetchesPaneRules) void refreshPaneRules();

    await processPendingRecoveryIntents(teamName, cwd, undefined, instanceId);
    let paneRefresh: RuntimeWorkerPaneRefresh | null;
    try {
      paneRefresh = await refreshRuntimeWorkerPaneIds(runtime, teamName, cwd, instanceId);
    } catch (err) {
      process.stderr.write(`[runtime-cli/v2] Failed to read authoritative pane evidence: ${err}\n`);
      continue;
    }
    if (!paneRefresh) {
      process.stderr.write('[runtime-cli/v2] Authoritative pane evidence missing; preserving team state\n');
      continue;
    }

      let snap: TeamSnapshotV2 | null;
      try {
        snap = await monitorTeamV2(teamName, cwd, instanceId);
      } catch (err) {
        process.stderr.write(`[runtime-cli/v2] monitorTeamV2 error: ${err}\n`);
        continue;
      }

      if (!snap) {
        process.stderr.write('[runtime-cli/v2] monitorTeamV2 returned null (team config missing?)\n');
        await doShutdown('failed');
        return;
      }

      try {
        await writePanesFile(jobId, instanceId, teamName, cwd, runtime.workerPaneIds, runtime.leaderPaneId, runtime.sessionName, Boolean(runtime.ownsWindow));
      } catch { /* best-effort panes file write */ }

      process.stderr.write(
        `[runtime-cli/v2] phase=${snap.phase} pending=${snap.tasks.pending} blocked=${snap.tasks.blocked} in_progress=${snap.tasks.in_progress} completed=${snap.tasks.completed} failed=${snap.tasks.failed} dead=${snap.deadWorkers.length} totalMs=${snap.performance.total_ms}\n`,
      );
      const failureLimit = resolveTaskFailureLimit((await readTeamConfig(teamName, cwd))?.task_failure_limit);
      const leaderGuidance = deriveTeamLeaderGuidance(buildTeamLeaderGuidanceInput(snap, failureLimit));
      process.stderr.write(
        `[runtime-cli/v2] leader_next_action=${leaderGuidance.nextAction} reason=${leaderGuidance.reason}\n`,
      );
      for (const recommendation of snap.recommendations) {
        process.stderr.write(`[runtime-cli/v2] recommendation=${recommendation}\n`);
      }
      for (const entry of deriveWorkerAttention(snap)) {
        process.stderr.write(`[runtime-cli/v2] ${formatWorkerAttention(entry)}\n`);
      }
      if (leaderGuidance.nextAction === 'wait-for-team') {
        lastLeaderNudgeReason = '';
      }
      if (
        leaderGuidance.nextAction !== 'wait-for-team'
        && leaderGuidance.reason !== lastLeaderNudgeReason
      ) {
        const binding = runtimeInstanceBinding(teamName, cwd, instanceId);
        try {
          await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
            await assertTeamInstanceUnderLock(binding);
            await appendTeamEvent(teamName, {
              type: 'team_leader_nudge',
              worker: 'leader-fixed',
              reason: leaderGuidance.reason,
              next_action: leaderGuidance.nextAction,
              message: leaderGuidance.message,
            }, cwd).catch(logLeaderNudgeEventFailure);
          });
        } catch {
          continue;
        }
        lastLeaderNudgeReason = leaderGuidance.reason;
      }

      // Terminal check via task counts
      const v2Observed = snap.tasks.pending + snap.tasks.blocked + snap.tasks.in_progress + snap.tasks.completed + snap.tasks.failed;
      if (v2Observed !== expectedTaskCount) {
        mismatchStreak += 1;
        process.stderr.write(
          `[runtime-cli/v2] Task-count mismatch observed=${v2Observed} expected=${expectedTaskCount} streak=${mismatchStreak}\n`,
        );
        if (mismatchStreak >= 2) {
          process.stderr.write('[runtime-cli/v2] Persistent task-count mismatch — failing fast\n');
          await doShutdown('failed');
          return;
        }
        continue;
      }
      mismatchStreak = 0;

      if (snap.phase === 'failed') {
        await exitWithoutShutdown('failed');
        return;
      }

      if (snap.allTasksTerminal) {
        const hasFailures = snap.tasks.failed > 0;
        if (!hasFailures) {
          // Sentinel gate before declaring success
          const gateResult = await waitForSentinelReadiness({
            workspace: cwd,
            logPath: sentinelLogPath(cwd),
            timeoutMs: sentinelGateTimeoutMs,
            pollIntervalMs: sentinelGatePollIntervalMs,
          });
          if (!gateResult.ready) {
            process.stderr.write(
              `[runtime-cli/v2] Sentinel gate blocked: ${gateResult.blockers.join('; ')}\n`,
            );
            await exitWithoutShutdown('failed');
            return;
          }
          await exitWithoutShutdown('complete');
        } else {
          process.stderr.write('[runtime-cli/v2] Terminal failure detected from task counts\n');
          await exitWithoutShutdown('failed');
        }
        return;
      }

      // An all-dead team can be resumed by a replacement owner. Keep the durable
      // state intact for the full recovery grace interval before terminal cleanup.
      const hasOutstanding = (snap.tasks.pending + snap.tasks.blocked + snap.tasks.in_progress) > 0;
      const evidence = classifyAllDeadRecoveryEvidence(paneRefresh, snap.workers, hasOutstanding);
      const grace = await updateAllDeadRecoveryGrace(teamName, cwd, evidence, Date.now(), instanceId);
      if (evidence === 'all_dead' && grace.expired && grace.deadlineAt !== null
        && await fenceAllDeadRecoveryExpiry(teamName, cwd, grace.deadlineAt, instanceId)) {
        process.stderr.write('[runtime-cli/v2] All-worker recovery grace expired\n');
        await doShutdown('failed');
        return;
      }
  }

}

async function runRecoveryGateFromEnvironment(): Promise<void> {
  const raw = process.env.OMC_RECOVERY_GATE_SPEC
    ?? (process.env.OMC_RECOVERY_GATE_SPEC_B64
      ? Buffer.from(process.env.OMC_RECOVERY_GATE_SPEC_B64, 'base64').toString('utf8')
      : undefined);
  if (!raw) throw new Error('OMC_RECOVERY_GATE_SPEC is required');
  const gate = JSON.parse(raw) as RecoveryActivationGate;
  const result = await runWorkerActivationGate(gate);
  if (result.outcome !== 'ran') throw new Error(
    result.outcome === 'binary_attestation_failed' ? result.error : `recovery_gate_${result.outcome}`
  );
  if (result.signal) process.kill(process.pid, result.signal);
  process.exit(result.exitCode ?? 0);
}

export async function runWorkerLaunchFromEnvironment(): Promise<void> {
  const descriptorPath = process.env.OMC_WORKER_LAUNCH_SPEC_FILE;
  const raw = process.env.OMC_WORKER_LAUNCH_SPEC
    ?? (process.env.OMC_WORKER_LAUNCH_SPEC_B64
      ? Buffer.from(process.env.OMC_WORKER_LAUNCH_SPEC_B64, 'base64').toString('utf8')
      : undefined);
  if (descriptorPath && raw) throw new Error('worker_launch_spec_source_conflict');
  if (!descriptorPath) {
    if (!raw) throw new Error('OMC_WORKER_LAUNCH_SPEC is required');
    try { JSON.parse(raw); } catch { throw new Error('worker_launch_invalid_spec_json'); }
    throw new Error('worker_launch_descriptor_required');
  }
  const spec = await readAndConsumeWorkerLaunchDescriptor(descriptorPath);
  // The descriptor file sits in the team state root; the digest after --worker-launch comes from the host that wrote it.
  const flag = process.argv.indexOf('--worker-launch');
  const expectedDigest = flag < 0 ? undefined : process.argv[flag + 1];
  if (expectedDigest && (spec as { authority_digest?: unknown }).authority_digest !== expectedDigest) {
    throw new Error('worker_launch_descriptor_replaced');
  }
  const result = await runWorkerLaunchBootstrap(spec);
  if (result.outcome === 'binary_attestation_failed') throw new Error(result.error);
  if (result.outcome !== 'ran') throw new Error(`worker_launch_${result.outcome}`);
  if (result.signal) process.kill(process.pid, result.signal);
  process.exit(result.exitCode ?? 0);
}

export interface AcpWorkerArgs {
  provider: AcpWorkerProvider;
  origin: 'default' | 'user';
  model?: string;
  command: string;
  args: string[];
}

function isAcpWorkerProvider(value: string | undefined): value is AcpWorkerProvider {
  return (ACP_WORKER_PROVIDERS as readonly string[]).includes(value ?? '');
}

/** `--acp-worker --provider <name> --origin default|user [--model <id>] -- <command> <args...>`. Throws with the reason on a bad line. */
export function parseAcpWorkerArgs(argv: readonly string[]): AcpWorkerArgs {
  const mode = argv.indexOf('--acp-worker');
  const separator = argv.indexOf('--', mode + 1);
  if (mode < 0 || separator < 0 || separator + 1 >= argv.length) {
    throw new Error('acp-worker: the agent command goes after --');
  }
  const options = argv.slice(mode + 1, separator);
  const value = (flag: string): string | undefined => {
    const at = options.indexOf(flag);
    if (at < 0) return undefined;
    const next = options[at + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`acp-worker: ${flag} needs a value`);
    return next;
  };
  const provider = value('--provider');
  if (!isAcpWorkerProvider(provider)) {
    throw new Error(`Invalid --provider: use ${ACP_WORKER_PROVIDERS.join(', ')}`);
  }
  const origin = value('--origin');
  if (origin !== 'default' && origin !== 'user') throw new Error('Invalid --origin: use default or user');
  const model = value('--model');
  const [command, ...args] = argv.slice(separator + 1);
  return {
    provider,
    origin,
    ...(model !== undefined ? { model } : {}),
    command: command as string,
    args,
  };
}

/** The team worker's ACP pane: the arguments, then the team leader's directory from the environment of the team launch. */
export async function runAcpWorkerFromEnvironment(argv: readonly string[] = process.argv, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let parsed: AcpWorkerArgs;
  try {
    parsed = parseAcpWorkerArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const recordCwd = env.OMC_TEAM_LEADER_CWD;
  if (!recordCwd) {
    process.stderr.write('acp-worker: OMC_TEAM_LEADER_CWD is required\n');
    return 1;
  }
  return runAcpWorker({
    provider: parsed.provider,
    spec: { command: parsed.command, args: parsed.args, envAllow: [], origin: parsed.origin },
    ...(parsed.model !== undefined ? { model: parsed.model } : {}),
    cwd: process.cwd(),
    recordCwd,
    env,
    input: process.stdin,
    output: process.stdout,
  });
}

/**
 * A yielding recovery owner gives its exit cleanup this long in total, then exits anyway. It must outlast the fallback poller's
 * wait for running commits (STOP_COMMIT_WAIT_MS, 10 s, in worker-commit-cadence.ts), which starts inside the cleanup, after this
 * bound has started; an equal bound would always end first and cut that wait short.
 */
const RECOVERY_OWNER_EXIT_CLEANUP_TIMEOUT_MS = 15_000;

export interface RecoveryOwnerExitCleanup {
  stopCadence: (teamName: string) => Promise<void>;
  quiesce: (timeoutMs: number) => Promise<boolean>;
}

/**
 * Cleanup before a yielding recovery owner exits: stops the team's commit cadence and waits for the merges in flight.
 * Both start at once, the cadence first, and share one bound. A slow cadence stop does not delay the merge quiesce, and the
 * reverse. A failure or a hang is reported on stderr and never keeps the process alive. Resolves true only when the merges
 * were quiesced within the bound and the cleanup did not time out; the owner may then resume instead of exiting.
 */
export async function settleRecoveryOwnerBeforeExit(
  teamName: string,
  timeoutMs = RECOVERY_OWNER_EXIT_CLEANUP_TIMEOUT_MS,
  cleanup: RecoveryOwnerExitCleanup = { stopCadence: stopTeamCadenceForHandOff, quiesce: quiesceMergeOrchestrators },
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const report = (message: string): void => {
    process.stderr.write(`[runtime-cli/v2] ${message}\n`);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => resolve('timed-out'), timeoutMs);
  });
  let mergesQuiesced = false;
  // The cadence stop leaves state on disk (the worker's hook), so it is started first. Both calls are made before either is awaited.
  const cadence = (async (): Promise<void> => {
    try {
      await cleanup.stopCadence(teamName);
    } catch (err) {
      report(`commit cadence was not stopped: ${err instanceof Error ? err.message : String(err)}`);
    }
  })();
  const merges = (async (): Promise<void> => {
    try {
      mergesQuiesced = await cleanup.quiesce(Math.max(0, deadline - Date.now()));
      if (!mergesQuiesced) report('recovery owner exits while a merge is still running');
    } catch (err) {
      report(`merge quiesce failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  })();
  const work = Promise.all([cadence, merges]).then((): 'done' => 'done');
  try {
    if (await Promise.race([work, bound]) === 'timed-out') {
      report('recovery owner exits before its cleanup finished');
      return false;
    }
    return mergesQuiesced;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lets the merges that a hand-off quiesced run again. Returns false when the resume threw, so the caller retries it later.
 */
function resumeMergesAfterHandOff(): boolean {
  try {
    resumeMergeOrchestrators();
    return true;
  } catch (error) {
    process.stderr.write(`[runtime-cli/v2] merge resume failed, retried on the next pass: ${error}\n`);
    return false;
  }
}

/**
 * Tells the leader that a recovery owner left before its exit cleanup finished, so the commit cadence or the merges may still be
 * stopped. A failed write is reported and does not keep the owner from exiting.
 */
async function noteUnsettledHandOff(teamName: string, cwd: string, workerName: string): Promise<void> {
  const message = [
    '## Recovery owner exited before its cleanup finished',
    '',
    `The recovery owner for ${workerName} left before its exit cleanup finished, so the commit cadence or the merges may still be stopped.`,
    `Retry the wake, or run recover-worker for ${workerName}, to resume them.`,
  ].join('\n');
  try {
    await appendToLeaderInbox(teamName, message, cwd);
  } catch (error) {
    process.stderr.write(`[runtime-cli/v2] leader inbox note failed: ${error}\n`);
  }
}

/** Detached durable recovery-owner entry point. It remains the persistent v2 owner until its fence or team lifecycle is lost. */
export async function runRecoveryOwnerFromEnvironment(): Promise<void> {
  const raw = process.env.OMC_RECOVERY_OWNER_INPUT;
  if (!raw) throw new Error('OMC_RECOVERY_OWNER_INPUT is required');
  const input = JSON.parse(raw) as Partial<RecoverDeadWorkerOwnerInput>;
  if (typeof input.teamName !== 'string' || typeof input.cwd !== 'string' || typeof input.workerName !== 'string'
    || typeof input.requestId !== 'string' || !normalizeRuntimeInstanceId(input.instanceId)) {
    throw new Error('invalid_recovery_owner_input');
  }
  const expectedEpoch = Number(process.env.OMC_RECOVERY_OWNER_EXPECTED_EPOCH);
  const predecessorEpoch = Number(process.env.OMC_RECOVERY_OWNER_PREDECESSOR_EPOCH);
  const predecessorNonce = process.env.OMC_RECOVERY_OWNER_PREDECESSOR_NONCE;
  const bootstrapNonce = process.env.OMC_RECOVERY_OWNER_NONCE;
  const predecessorPid = Number(process.env.OMC_RECOVERY_OWNER_PREDECESSOR_PID);
  const predecessorStartedAt = process.env.OMC_RECOVERY_OWNER_PREDECESSOR_STARTED_AT;
  const recoveryId = process.env.OMC_RECOVERY_OWNER_RECOVERY_ID;
  const processStartedAt = currentProcessStartIdentity();
  if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1 || !Number.isSafeInteger(predecessorEpoch)
    || predecessorEpoch < 0 || expectedEpoch !== predecessorEpoch + 1 || typeof bootstrapNonce !== 'string' || bootstrapNonce.length === 0
    || typeof recoveryId !== 'string' || recoveryId.length === 0 || !processStartedAt
    || (predecessorEpoch === 0 && (predecessorNonce || predecessorPid !== 0 || predecessorStartedAt))
    || (predecessorEpoch > 0 && (typeof predecessorNonce !== 'string' || predecessorNonce.length === 0
      || !Number.isSafeInteger(predecessorPid) || predecessorPid < 1
      || typeof predecessorStartedAt !== 'string' || predecessorStartedAt.length === 0))) {
    throw new Error('invalid_recovery_owner_bootstrap');
  }
  // This contract is process-bound before the executor can publish a successor or run maintenance.
  const bootstrap = { expectedEpoch, predecessorEpoch,
    predecessorNonce: predecessorEpoch === 0 ? null : predecessorNonce!,
    predecessorPid: predecessorEpoch === 0 ? null : predecessorPid,
    predecessorProcessStartedAt: predecessorEpoch === 0 ? null : predecessorStartedAt!,
    pid: process.pid, processStartedAt, nonce: bootstrapNonce, recoveryId };
  await prepareRecoveryOwnerBootstrap({ teamName: input.teamName, cwd: input.cwd, workerName: input.workerName,
    requestId: input.requestId, instanceId: normalizeRuntimeInstanceId(input.instanceId)!, bootstrap });
  const raiserPid = Number(process.env.OMC_RECOVERY_OWNER_RAISER_PID);
  const raiserStartedAt = process.env.OMC_RECOVERY_OWNER_RAISER_STARTED_AT;
  const raiser: RecoveryRaiserIdentity | null = Number.isSafeInteger(raiserPid) && raiserPid >= 1
    && isValidProcessStartIdentity(raiserStartedAt)
    ? { pid: raiserPid, processStartedAt: raiserStartedAt }
    : null;
  setRuntimeOwnerDispatch(handleRecoverDeadWorkerV2Owner);
  const outcome = await runPersistentRecoveryOwnerLoop({
    teamName: input.teamName,
    cwd: input.cwd,
    workerName: input.workerName,
    requestId: input.requestId,
    instanceId: normalizeRuntimeInstanceId(input.instanceId)!,
    bootstrap,
  }, { expectedEpoch, raiser });
  // The loop has run the exit cleanup before it yields.
  if (outcome === 'yielded') process.exit(0);
}

/** Detached auto-merge owner entry point. It never starts a team; it keeps one service generation until the durable state ends it. */
export async function runAutoMergeServiceFromEnvironment(): Promise<void> {
  const raw = process.env.OMC_AUTO_MERGE_SERVICE_INPUT;
  // Read once: the merges and hooks this process starts must not inherit the mode.
  delete process.env.OMC_AUTO_MERGE_SERVICE_INPUT;
  if (!raw) throw new Error('OMC_AUTO_MERGE_SERVICE_INPUT is required');
  await runAutoMergeServiceLoop(JSON.parse(raw) as AutoMergeServiceInput);
  process.exit(0);
}

export type RuntimeCliMode = 'worker-launch' | 'recovery-gate' | 'acp-worker' | 'recovery-owner' | 'auto-merge-service' | 'tmux-server-identity-guard' | 'main';

export interface TmuxServerIdentityGuardInput {
  expected: TmuxServerIdentity;
  actualServerPid: string;
  actualSocket?: string;
}

function decodeCanonicalBase64UrlJson(value: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('tmux_server_identity_guard_encoding_invalid');
  let decoded: string;
  try {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.length === 0 || Buffer.from(bytes).toString('base64url') !== value) {
      throw new Error('tmux_server_identity_guard_encoding_noncanonical');
    }
    decoded = bytes.toString('utf8');
  } catch {
    throw new Error('tmux_server_identity_guard_encoding_invalid');
  }
  try {
    return JSON.parse(decoded) as unknown;
  } catch {
    throw new Error('tmux_server_identity_guard_json_invalid');
  }
}

export function parseTmuxServerIdentityGuardArgs(
  argv: readonly string[] = process.argv,
): TmuxServerIdentityGuardInput {
  const flag = '--tmux-server-identity-guard';
  const indexes = argv
    .map((arg, index) => arg === flag ? index : -1)
    .filter(index => index >= 0);
  if (indexes.length !== 1) throw new Error('tmux_server_identity_guard_argument_conflict');
  const index = indexes[0]!;
  const explicitModeFlags = new Set(['--worker-launch', '--recovery-gate', '--acp-worker', '--recovery-owner', flag]);
  if ([...argv].some((arg, itemIndex) => itemIndex !== index && explicitModeFlags.has(arg))) {
    throw new Error('tmux_server_identity_guard_argument_conflict');
  }
  const encoded = argv[index + 1];
  const actualServerPid = argv[index + 2];
  const actualSocket = argv[index + 3];
  const argumentCount = argv.length - index - 1;
  if (!encoded || !actualServerPid || (actualSocket !== undefined && actualSocket.length === 0)
    || (argumentCount !== 2 && argumentCount !== 3)) {
    throw new Error('tmux_server_identity_guard_arguments_missing');
  }
  const expected = decodeCanonicalBase64UrlJson(encoded);
  if (!isValidTmuxServerIdentity(expected)) {
    throw new Error('tmux_server_identity_guard_identity_invalid');
  }
  return {
    expected,
    actualServerPid,
    ...(actualSocket !== undefined ? { actualSocket } : {}),
  };
}

export function runTmuxServerIdentityGuardFromArgs(
  argv: readonly string[] = process.argv,
): 0 | 1 {
  const input = parseTmuxServerIdentityGuardArgs(argv);
  return runTmuxServerIdentityGuard(input.expected, input.actualServerPid, input.actualSocket);
}

export function selectRuntimeCliMode(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): RuntimeCliMode {
  if (argv.includes('--tmux-server-identity-guard')) {
    // Validate explicit guard syntax before startup or stdin consumption.
    parseTmuxServerIdentityGuardArgs(argv);
    return 'tmux-server-identity-guard';
  }
  if (argv.includes('--worker-launch')) return 'worker-launch';
  if (argv.includes('--recovery-gate')) return 'recovery-gate';
  if (argv.includes('--acp-worker')) return 'acp-worker';
  if (env.OMC_RECOVERY_OWNER_INPUT) return 'recovery-owner';
  if (env.OMC_AUTO_MERGE_SERVICE_INPUT) return 'auto-merge-service';
  return 'main';
}

if (require.main === module) {
  const mode = selectRuntimeCliMode();
  const entry = mode === 'tmux-server-identity-guard'
    ? async () => { process.exit(runTmuxServerIdentityGuardFromArgs()); }
    : mode === 'worker-launch' ? runWorkerLaunchFromEnvironment
    : mode === 'recovery-gate' ? runRecoveryGateFromEnvironment
    : mode === 'acp-worker' ? async () => {
      const code = await runAcpWorkerFromEnvironment();
      // Exits once the output is written: the pane may be gone when the process ends.
      process.stdout.write('', () => process.exit(code));
    }
    : mode === 'recovery-owner' ? runRecoveryOwnerFromEnvironment
    : mode === 'auto-merge-service' ? runAutoMergeServiceFromEnvironment
    : main;
  entry().catch(err => {
    process.stderr.write(`[runtime-cli] Fatal error: ${err}\n`);
    process.exit(1);
  });
}
