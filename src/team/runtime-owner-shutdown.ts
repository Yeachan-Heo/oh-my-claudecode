import { TEAM_CLOSED_BY } from './team-history.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { atomicWriteJson } from './fs-utils.js';
import {
  inspectScaleUpDescendants, RESIDENT_RUNTIME_INSTANCE_ENV_KEY, startIdentityProvesReboot, type ScaleOperationKind,
} from './scale-up-descendants.js';
import { inspectServiceOwnerGroup, ownerTeamTreePaths, terminateServiceOwnerProcessGroup } from './runtime-owner-process-tree.js';
import type { ShutdownOptionsV2, ShutdownTeamV2Result } from './runtime-v2.js';
import { assertTeamStatePathSafeSync, canonicalTeamStatePath, teamOmcRoot, TeamPaths } from './state-paths.js';
import { assertTeamInstanceUnderLock, createTeamInstanceBinding, isTeamInstanceDisposalRecorded, withTeamInstanceLifecycleLock } from './team-instance.js';
import { checkOwnerFence, currentProcessStartIdentity, isProcessIdentityDead, isValidStrictProcessStartIdentity, observeProcessIdentity, requireOwnerProcessIdentity } from './team-owner-epoch.js';
import { isValidTeamInstanceId, type TeamConfig, type TeamInstanceBinding, type TeamInstanceId, type TeamRuntimeOwnerEpoch } from './types.js';
import { readRevisionedTeamConfig } from './monitor.js';

const MIN_RECOVERY_TIMEOUT_MS = 180_000;
const MAX_RECOVERY_TIMEOUT_MS = 300_000;

function timeoutBudget(timeoutMs: number | undefined, minimum = MIN_RECOVERY_TIMEOUT_MS, maximum = MAX_RECOVERY_TIMEOUT_MS): number {
  if (!Number.isFinite(timeoutMs)) return minimum;
  return Math.max(minimum, Math.min(maximum, Math.floor(timeoutMs!)));
}

/** How long an owner has to answer a forced request before it is ended. */
const FORCE_AFTER_MS = 5_000;
/** How long ending a silent owner can take, with the wait for the lifecycle lock. */
const RETIREMENT_MS = 15_000;

/** How long an owner that began to shut down may go on without an answer. */
function drainAllowance(timeoutMs: number | undefined): number {
  return 30_000 + (Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs!) : 15_000);
}

function normalizeRecoveryInstanceId(value: unknown): TeamInstanceId {
  if (!isValidTeamInstanceId(value)) throw new Error('invalid_recovery_instance_id');
  return value.toLowerCase();
}

// The reply must survive disposal of the team's state directory. Keep one
// mailbox per instance and owner, alongside the external reservation.
function shutdownMailbox(binding: TeamInstanceBinding, owner: TeamRuntimeOwnerEpoch): string {
  const root = TeamPaths.teamInstanceAuthorityRoot(binding.workspace_hash, binding.team_name);
  const key = createHash('sha256').update(JSON.stringify([binding.instance_id, owner.epoch, owner.nonce])).digest('hex');
  return canonicalTeamStatePath(binding.cwd, join(root, `shutdown-${key}.json`));
}

interface ShutdownMessage {
  id: string;
  deadline: number;
  options?: ShutdownOptionsV2;
  result?: ShutdownTeamV2Result;
  error?: string;
}

function readShutdownMessage(cwd: string, path: string): ShutdownMessage | null {
  if (!existsSync(path)) return null;
  assertTeamStatePathSafeSync(cwd, path);
  return JSON.parse(readFileSync(path, 'utf8')) as ShutdownMessage;
}

export interface DeadOwnerActiveFenceDecisions {
  /** Fences the dead owner or its finished helper processes still name; safe to clear. */
  release: { active_recovery: boolean; active_scale_down: boolean; active_scale_up: boolean };
  /** Fences still owned by live work that must keep blocking shutdown. */
  block: { active_recovery: boolean; active_scale_down: boolean; active_scale_up: boolean };
  /** Why a blocked fence still blocks (used for clear shutdown errors). */
  detail?: { active_scale_up?: string; active_scale_down?: string };
}

function isFenceProcessStopped(record: { pid: number; process_started_at: string }): boolean {
  if (startIdentityProvesReboot(record.process_started_at)) return true;
  if (process.platform === 'linux' && isValidStrictProcessStartIdentity(record.process_started_at, 'linux')) {
    return observeProcessIdentity(record) === 'dead';
  }
  return isProcessIdentityDead(record);
}

type ScaleFenceRecord = Pick<NonNullable<TeamConfig['active_scale_up']>, 'process_started_at' | 'pid' | 'descendant_marker' | 'process_groups' | 'operation_roots'>
  & Pick<NonNullable<TeamConfig['active_scale_down']>, 'first_process_started_at' | 'operation_roots'>;

/** Roots this operation's Git hooks can run in: recorded roots plus the team workspace. */
function scaleOperationRoots(
  record: ScaleFenceRecord,
  config?: Pick<TeamConfig, 'leader_cwd' | 'team_state_root'>,
): string[] {
  const roots = new Set<string>(record.operation_roots ?? []);
  if (config?.leader_cwd) {
    roots.add(config.leader_cwd);
    try {
      roots.add(teamOmcRoot(config.leader_cwd));
    } catch {
      // Without a derived anchor the recorded roots and leader directory still apply.
    }
  }
  if (config?.team_state_root) roots.add(config.team_state_root);
  return Array.from(roots);
}

/** The earliest process start a child of this operation can follow. Children of an attempt before a reboot are gone. */
function scaleOperationStart(record: ScaleFenceRecord): string {
  const first = record.first_process_started_at;
  if (!first || startIdentityProvesReboot(first)) return record.process_started_at;
  const ticks = (identity: string): number => Number(/:(\d+)$/.exec(identity)?.[1] ?? Number.NaN);
  // Without a boot id, a later start than the resuming process can only come from an earlier boot.
  return ticks(first) > ticks(record.process_started_at) ? record.process_started_at : first;
}

/** The one descendant check shared by the dead-owner and owner-group shutdown paths. */
function inspectScaleFenceDescendants(
  record: ScaleFenceRecord,
  kind: ScaleOperationKind,
  config?: Pick<TeamConfig, 'leader_cwd' | 'team_state_root'>,
): ReturnType<typeof inspectScaleUpDescendants> {
  if (!record.descendant_marker) {
    // Records from versions without the marker cannot show whether a Git or hook child survived.
    if (startIdentityProvesReboot(record.process_started_at)) return { status: 'stopped' };
    return { status: 'unknown', reason: `${kind}_descendant_marker_missing` };
  }
  return inspectScaleUpDescendants(
    record.descendant_marker,
    scaleOperationStart(record),
    record.pid,
    kind,
    record.process_groups,
    scaleOperationRoots(record, config),
  );
}

function scaleFenceDescendantDetail(
  kind: ScaleOperationKind,
  descendants: ReturnType<typeof inspectScaleUpDescendants>,
): string | undefined {
  if (descendants.status === 'alive') return `${kind}_descendants_alive:${descendants.pids.join(',')}`;
  if (descendants.status === 'unknown') return `${kind}_descendants_unverified:${descendants.reason}`;
  return undefined;
}

interface ScaleFenceDecision {
  release: boolean;
  block: boolean;
  detail?: string;
}

function decideUnfinishedScaleFence(
  record: ScaleFenceRecord,
  processGone: boolean,
  force: boolean,
  kind: ScaleOperationKind,
  config?: Pick<TeamConfig, 'leader_cwd' | 'team_state_root'>,
): ScaleFenceDecision {
  const descendants = inspectScaleFenceDescendants(record, kind, config);
  const detail = scaleFenceDescendantDetail(kind, descendants);
  if (!processGone) {
    return { release: false, block: true, ...(detail ? { detail } : {}) };
  }
  if (descendants.status === 'stopped') return { release: true, block: false };
  if (descendants.status === 'alive') return { release: false, block: true, detail };
  // Descendants cannot be verified. Only an explicit forced shutdown releases this fence.
  if (force) return { release: true, block: false };
  return {
    release: false,
    block: true,
    detail: `${detail}:force_shutdown_releases_fence`,
  };
}

function decideScaleUpFence(
  scaleUp: TeamConfig['active_scale_up'],
  processGone: boolean,
  force: boolean,
  config?: Pick<TeamConfig, 'leader_cwd' | 'team_state_root'>,
): ScaleFenceDecision {
  if (!scaleUp) return { release: false, block: false };
  // A committed scale-up finished its Git and hook work: never block and never inspect descendants.
  if (scaleUp.phase === 'committed') return { release: processGone, block: false };
  return decideUnfinishedScaleFence(scaleUp, processGone, force, 'scale_up', config);
}

function decideScaleDownFence(
  scaleDown: TeamConfig['active_scale_down'],
  processGone: boolean,
  force: boolean,
  config?: Pick<TeamConfig, 'leader_cwd' | 'team_state_root'>,
): ScaleFenceDecision {
  if (!scaleDown) return { release: false, block: false };
  // A first attempt that is still draining has started no Git or hook child. A failed attempt may have
  // left one, and so may a draining attempt that resumed it (which keeps created_at).
  if (scaleDown.phase === 'draining' && scaleDown.created_at === scaleDown.updated_at) return { release: processGone, block: !processGone };
  return decideUnfinishedScaleFence(scaleDown, processGone, force, 'scale_down', config);
}

/**
 * Decide whether a scale-down record blocks a shutdown while the team owner lives. A failed one and one whose process is gone
 * have stopped, but either may have left a Git or hook child.
 */
export function decideStoppedScaleDownFence(
  config: Pick<TeamConfig, 'active_scale_down'> & Partial<Pick<TeamConfig, 'leader_cwd' | 'team_state_root'>>,
  force = false,
): ScaleFenceDecision {
  const record = config.active_scale_down;
  const stopped = record !== undefined && (record.phase === 'failed' || isFenceProcessStopped(record));
  return decideScaleDownFence(record, stopped, force, config);
}

/** The same decision for a scale-up record. A failed one of a live process still blocks, because that process can go on with it. */
export function decideStoppedScaleUpFence(
  config: Pick<TeamConfig, 'active_scale_up'> & Partial<Pick<TeamConfig, 'leader_cwd' | 'team_state_root'>>,
  force = false,
): ScaleFenceDecision {
  const record = config.active_scale_up;
  const stopped = record !== undefined && isFenceProcessStopped(record);
  return decideScaleUpFence(record, stopped, force, config);
}

/**
 * Decide which active fences survive a confirmed-dead owner. A scale record is
 * releasable only when the process it names is confirmed gone (or is the dead
 * owner itself); a recovery record only when it belongs to the dead owner's
 * epoch and nonce. Anything else keeps blocking shutdown.
 */
export function decideDeadOwnerActiveFences(
  config: Pick<TeamConfig, 'active_recovery' | 'active_scale_down' | 'active_scale_up'>
    & Partial<Pick<TeamConfig, 'leader_cwd' | 'team_state_root'>>,
  deadOwner: Pick<TeamRuntimeOwnerEpoch, 'epoch' | 'nonce' | 'pid' | 'process_started_at'>,
  force = false,
): DeadOwnerActiveFenceDecisions {
  const release = { active_recovery: false, active_scale_down: false, active_scale_up: false };
  const block = { active_recovery: false, active_scale_down: false, active_scale_up: false };
  const detail: { active_scale_up?: string; active_scale_down?: string } = {};
  const recovery = config.active_recovery;
  if (recovery) {
    if (recovery.owner_epoch === deadOwner.epoch && recovery.owner_nonce === deadOwner.nonce) {
      release.active_recovery = true;
    } else {
      block.active_recovery = true;
    }
  }
  const processGone = (record: { pid: number; process_started_at: string }): boolean =>
    (record.pid === deadOwner.pid && record.process_started_at === deadOwner.process_started_at)
    || isFenceProcessStopped(record);
  if (config.active_scale_down) {
    // A killed scale-down can leave its Git/reference-transaction hook behind; only the
    // descendants' stopped state, or force when it is unknown, releases a fence that may have one.
    const decision = decideScaleDownFence(config.active_scale_down, processGone(config.active_scale_down), force, config);
    release.active_scale_down = decision.release;
    block.active_scale_down = decision.block;
    if (decision.block && decision.detail) detail.active_scale_down = decision.detail;
  }
  const scaleUp = config.active_scale_up;
  if (scaleUp) {
    // A killed scaling process can leave reparented Git or hook children behind. Only the
    // descendants' stopped state can release a fence when this operation recorded a marker.
    const decision = decideScaleUpFence(scaleUp, processGone(scaleUp), force, config);
    release.active_scale_up = decision.release;
    block.active_scale_up = decision.block;
    if (decision.block && decision.detail) detail.active_scale_up = decision.detail;
  }
  const returnedDetail = {
    ...(detail.active_scale_up ? { active_scale_up: detail.active_scale_up } : {}),
    ...(detail.active_scale_down ? { active_scale_down: detail.active_scale_down } : {}),
  };
  return { release, block, ...(Object.keys(returnedDetail).length > 0 ? { detail: returnedDetail } : {}) };
}

/**
 * A detached owner is launched either as the initial service owner (mode in
 * argv) or as a recovery successor (only the runtime path in argv, mode in
 * OMC_RECOVERY_OWNER_INPUT). A runtime that the MCP server started can become
 * the owner during recovery; it has only the runtime path in argv and its
 * instance in OMC_TEAM_RUNTIME_INSTANCE_ID. Bind each launch form to this instance.
 */
function ownedServiceOwnerLaunchMatches(pid: number, instanceId: string): boolean {
  let argv: string[];
  try {
    argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  } catch {
    return false;
  }
  if (argv[argv.length - 1] === '') argv.pop();
  if (argv.length === 4 && argv[2] === '--service-owner' && argv[3] === instanceId) return true;
  if (argv.length !== 2) return false;
  let environ: string;
  try {
    environ = readFileSync(`/proc/${pid}/environ`, 'utf8');
  } catch {
    return false;
  }
  const entries = environ.split('\0');
  // A successor started by an MCP runtime inherits that runtime's instance, so its own input decides.
  for (const entry of entries) {
    if (!entry.startsWith('OMC_RECOVERY_OWNER_INPUT=')) continue;
    try {
      const input = JSON.parse(entry.slice('OMC_RECOVERY_OWNER_INPUT='.length)) as { instanceId?: unknown };
      return typeof input.instanceId === 'string'
        && normalizeRecoveryInstanceId(input.instanceId) === instanceId;
    } catch {
      return false;
    }
  }
  return entries.includes(`${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${instanceId}`);
}

/** Caller must hold the team instance lifecycle lock. */
export async function retireServiceOwnerGroupUnderLock(
  binding: TeamInstanceBinding, owner: TeamRuntimeOwnerEpoch, allowDrain: boolean, force = false,
): Promise<boolean | 'recovering'> {
  const { cwd, team_name: teamName } = binding;
  await assertTeamInstanceUnderLock(binding);
  const config = (await readRevisionedTeamConfig(teamName, cwd))?.config;
  const teamPaths = ownerTeamTreePaths(cwd, config);
  const current = config?.runtime_owner_epoch;
  const fence = checkOwnerFence(cwd, teamName, owner);
  if (!config?.service_descriptor?.auto_merge_enabled || config.instance_id !== binding.instance_id
    || !current || current.epoch !== owner.epoch || current.nonce !== owner.nonce
    || current.pid !== owner.pid || current.process_started_at !== owner.process_started_at
    || !fence.ok
    || owner.pid <= 1 || owner.pid === process.pid
    || config.lifecycle_state === 'stopped') {
    throw new Error('shutdown_request_timeout');
  }
  const group = inspectServiceOwnerGroup(
    owner.pid, owner.process_started_at, fence.record.service_owner_started_at, teamPaths, binding.instance_id,
  );
  if (group.status === 'unknown') {
    if (group.pids && group.pids.length > 0) {
      throw new Error(`runtime_owner_group_unverified:pids=${group.pids.join(',')}`);
    }
    throw new Error('runtime_owner_fence_lost');
  }
  // The owner and its group are confirmed gone (or its PID now names another
  // boot/process): stale crash fences do not block cleanup, and no signal is sent.
  if (group.status === 'stopped') return true;
  if (group.leaderAlive) {
    if (config.active_recovery) return 'recovering';
    // The same decisions as in a shutdown that the owner answers: an operation that has stopped does not keep a silent owner.
    for (const [key, decision] of [
      ['active_scale_up', decideStoppedScaleUpFence(config, force)],
      ['active_scale_down', decideStoppedScaleDownFence(config, force)],
    ] as const) {
      if (!decision.block) continue;
      throw new Error(decision.detail ? `shutdown_blocked:${key}:${config[key]?.operation_id ?? 'unknown'}:${decision.detail}` : 'shutdown_request_timeout');
    }
  } else {
    // A dead leader cannot finish its recovery or scale operation; only live
    // separate processes and foreign recovery attempts still block the group.
    const fences = decideDeadOwnerActiveFences(config, owner, force);
    if (fences.block.active_recovery) return 'recovering';
    if (fences.block.active_scale_up && fences.detail?.active_scale_up) {
      throw new Error(`shutdown_blocked:active_scale_up:${config.active_scale_up?.operation_id ?? 'unknown'}:${fences.detail.active_scale_up}`);
    }
    if (fences.block.active_scale_down && fences.detail?.active_scale_down) {
      throw new Error(`shutdown_blocked:active_scale_down:${config.active_scale_down?.operation_id ?? 'unknown'}:${fences.detail.active_scale_down}`);
    }
    if (fences.block.active_scale_down || fences.block.active_scale_up) {
      throw new Error('shutdown_request_timeout');
    }
  }
  if (allowDrain && config.lifecycle_state === 'shutting_down') return false;
  if (group.leaderAlive) {
    requireOwnerProcessIdentity(fence.record, owner.pid, owner.process_started_at);
    if (process.platform === 'linux' && !ownedServiceOwnerLaunchMatches(owner.pid, binding.instance_id)) {
      throw new Error('runtime_owner_fence_lost');
    }
  }
  const result = await terminateServiceOwnerProcessGroup(
    owner.pid, owner.process_started_at, fence.record.service_owner_started_at, undefined, teamPaths, binding.instance_id,
  );
  if (result !== 'terminated' && result !== 'already-dead') {
    throw new Error(result === 'deadline-exceeded' ? 'runtime_owner_unavailable' : 'runtime_owner_fence_lost');
  }
  return true;
}

async function retireStalledServiceOwner(
  binding: TeamInstanceBinding, owner: TeamRuntimeOwnerEpoch, path: string, id: string, allowDrain: boolean,
): Promise<boolean | 'recovering' | 'locked'> {
  const { cwd, team_name: teamName } = binding;
  let entered = false;
  return withTeamInstanceLifecycleLock(cwd, teamName, async () => {
    entered = true;
    const message = readShutdownMessage(cwd, path);
    if (message?.id !== id || !message.options) return false;
    // The owner disposed the team and replies soon. If it ended before that, the local shutdown finishes the disposal.
    if (await isTeamInstanceDisposalRecorded(binding)) return isProcessIdentityDead(owner);
    return retireServiceOwnerGroupUnderLock(binding, owner, allowDrain, message.options.force === true);
  }, 1_000).catch((error: unknown) => {
    // A healthy owner holds the lock while it cleans up, and replies after that.
    if (!entered && error instanceof Error && error.message === 'process_identity_lock_timeout') return 'locked' as const;
    throw error;
  });
}

/** Publish under the lifecycle lock, then wait only after releasing it. */
export function requestOwnerShutdown(
  binding: TeamInstanceBinding, owner: TeamRuntimeOwnerEpoch, options: ShutdownOptionsV2,
  retryLocally?: () => Promise<ShutdownTeamV2Result>,
) {
  const path = shutdownMailbox(binding, owner);
  assertTeamStatePathSafeSync(binding.cwd, path);
  const prior = readShutdownMessage(binding.cwd, path);
  if (prior?.options && prior.deadline > Date.now()) throw new Error('shutdown_in_progress');
  const budget = timeoutBudget(options.timeoutMs);
  // A forced request lasts until the owner has had its time to drain and was ended after that.
  let deadline = Date.now() + (options.force ? Math.max(budget, FORCE_AFTER_MS + drainAllowance(options.timeoutMs) + RETIREMENT_MS) : budget);
  const id = randomUUID();
  atomicWriteJson(path, { id, deadline, options });
  return async (): Promise<ShutdownTeamV2Result> => {
    let forceAt = Date.now() + FORCE_AFTER_MS;
    let allowDrain = true;
    try {
      while (Date.now() < deadline) {
        // Read after the liveness probe: a clean owner exits immediately after publishing.
        const dead = isProcessIdentityDead(owner);
        const reply = readShutdownMessage(binding.cwd, path);
        if (reply?.id !== id) throw new Error('shutdown_request_lost');
        if (!reply.options) {
          if (reply.result) return reply.result;
          throw new Error(reply.error ?? 'shutdown_request_failed');
        }
        if (options.force && retryLocally) {
          if (dead || Date.now() >= forceAt) {
            // A dead owner still has its detached process group: Git and hooks inherit it.
            const retired = await retireStalledServiceOwner(binding, owner, path, id, dead ? false : allowDrain);
            if (retired === true) return await retryLocally();
            if (retired === 'recovering') {
              // Keep the request alive without consuming the owner's drain allowance.
              forceAt = Date.now() + FORCE_AFTER_MS;
            } else if (!dead && retired !== 'locked') {
              allowDrain = false;
              forceAt = Date.now() + drainAllowance(options.timeoutMs);
              // A recovery can have used up most of the time before the owner began to drain.
              deadline = Math.max(deadline, forceAt + RETIREMENT_MS);
            }
          }
        } else if (dead) throw new Error('runtime_owner_unavailable');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('shutdown_request_timeout');
    } finally {
      await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
        if (readShutdownMessage(binding.cwd, path)?.id === id) await unlink(path);
      }).catch(error => process.stderr.write(`[runtime-owner] shutdown mailbox cleanup failed: ${error}\n`));
    }
  };
}

/** Called by the fenced owner loop. Only completed disposal ends the loop. */
export async function processOwnerShutdown(
  teamName: string, cwd: string, instanceId: string,
  shutdown: (team: string, cwd: string, options: ShutdownOptionsV2) => Promise<ShutdownTeamV2Result>,
  owner: TeamRuntimeOwnerEpoch,
): Promise<boolean> {
  const path = shutdownMailbox(createTeamInstanceBinding({ teamName, cwd, instanceId }), owner);
  let request: ShutdownMessage | null;
  try { request = readShutdownMessage(cwd, path); } catch (error) {
    process.stderr.write(`[runtime-owner] shutdown request unreadable: ${error}\n`);
    return false;
  }
  if (!request?.options || !Number.isFinite(request.deadline) || request.deadline <= Date.now()) return false;
  if (owner.pid !== process.pid || owner.process_started_at !== currentProcessStartIdentity()
    || !checkOwnerFence(cwd, teamName, owner).ok) return false;
  const { id, deadline, options } = request;
  let reply: ShutdownMessage;
  try {
    const result = await shutdown(teamName, cwd, {
      instanceId, force: options.force === true, ralph: options.ralph === true,
      timeoutMs: Number.isFinite(options.timeoutMs) ? options.timeoutMs : undefined,
      closedBy: TEAM_CLOSED_BY.find((reason) => reason === options.closedBy),
    });
    reply = { id, deadline, result };
  } catch (error) {
    reply = { id, deadline, error: error instanceof Error ? error.message : String(error) };
  }
  let replyPublished = false;
  for (;;) {
    try {
      if (readShutdownMessage(cwd, path)?.id === id) atomicWriteJson(path, reply);
      replyPublished = true;
      break;
    } catch (error) {
      process.stderr.write(`[runtime-owner] shutdown reply failed: ${error}\n`);
      if (Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  if (!replyPublished) {
    process.stderr.write('[runtime-owner] shutdown reply could not be persisted before deadline\n');
    return false;
  }
  return reply.result?.outcome === 'cleaned';
}
