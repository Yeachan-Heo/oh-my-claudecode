import { readFile, rm } from 'node:fs/promises';

import { tmuxExecAsync } from '../cli/tmux-utils.js';
import { hostBootNow, isTeamFromEarlierBoot } from './host-boot.js';
import { readTeamConfig, realignManifestHost, validateLegacyTeamConfig, validateRevisionedTeamConfig } from './monitor.js';
import { resolveRuntimeCliPath } from './runtime-owner-client.js';
import { observeTeamLeader } from './team-leader.js';
import { withTeamInstanceLifecycleLock } from './team-instance.js';
import { isProcessIdentityDead } from './team-owner-epoch.js';
import { commitRevisioned, currentOwner, sameOwner, type Planned, type Refusal } from './team-config-commit.js';
import { conversationRecord } from './team-sleep.js';
import { teamListTasks } from './team-ops.js';
import { absPath, TeamPaths } from './state-paths.js';
import {
  captureTmuxServerIdentity,
  createTeamSession,
  killTeamSession,
  observeTmuxServerIdentity,
  shellQuote,
  workerPaneBelongsToOwnedProviderTarget,
  type TeamSession,
} from './tmux-session.js';
import { getWorkerProviderLiveness, type WorkerProviderLiveness } from './worker-provider-liveness.js';
import { resolveWorkerConversation } from './worker-conversation.js';
import { canonicalizeTeamConfigWorkers } from './worker-canonicalization.js';
import {
  endWorkerLaunchOfEarlierBoot,
  isWorkerLaunchAttemptAccepted,
  loadPendingWorkerLaunchAttempt,
  loadWorkerLaunchAttempt,
  observeWorkerLaunchProvider,
  retireAndCleanupCurrentWorkerLaunchAttempt,
  type WorkerLaunchAttempt,
} from './worker-launch-ack.js';
import type {
  TeamConfig,
  TeamInstanceId,
  TeamSleepState,
  TmuxServerIdentity,
  WorkerInfo,
  WorkerParked,
} from './types.js';

export type RelocationCause = 'earlier_boot' | 'server_dead' | 'cleanup_pending' | 'no_leader_pane';

/** A pane of an existing tmux window that the team moves into. `socketPath` names its server; without it the ambient server is used. */
export interface RelocationHost {
  paneId: string;
  socketPath?: string;
}

export type RelocationResult =
  | { ok: true; config: TeamConfig; previous: TeamSleepState; attach: string | null }
  | { ok: false; reason: string; message: string }
  | { ok: false; reason: 'wake_in_progress'; message: string };

export interface RelocateTeamInput {
  teamName: string;
  cwd: string;
  instanceId: TeamInstanceId;
  cause: RelocationCause;
  host?: RelocationHost;
}

type Failure = Extract<RelocationResult, { ok: false }>;

/** Which helpers a park judges: every helper, or only those whose cleanup is pending while the team's window stays in place. */
type ParkScope = 'all' | 'cleanup_pending';

/** A tmux window the team runs in after the move, with the session this move created when it created one. */
interface Placement {
  identity: TmuxServerIdentity;
  tmuxSession: string;
  leaderPaneId: string;
  windowOwned: boolean;
  created: TeamSession | null;
}

interface HostTarget {
  identity: TmuxServerIdentity;
  window: string;
}

/** What the park write needs to know about one helper that is running in a pane. */
interface RunningSnapshot {
  pane: string;
  interrupted: boolean;
  conversation: WorkerParked['conversation'];
}

const OWNER_IDENTITY_ERROR = 'relocation_owner_identity_unavailable';
const UNSUPPORTED_TARGET_PREFIXES = ['cmux:', 'herdr:'];

function failure(reason: string, message: string): Failure {
  return { ok: false, reason, message };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function providerOf(worker: WorkerInfo) {
  return worker.launch_descriptor?.provider ?? worker.worker_cli;
}

async function leaderPaneAlive(config: TeamConfig, identity: TmuxServerIdentity): Promise<boolean> {
  return config.leader_pane_id !== null && (await workerPaneBelongsToOwnedProviderTarget({
    provider: 'tmux',
    providerTarget: config.tmux_session,
    paneId: config.leader_pane_id,
    tmuxServerIdentity: identity,
  }));
}

/** Whether the team's tmux server is the one it names and its leader pane is still in the team window. */
async function sameServerWithLeader(config: TeamConfig): Promise<boolean> {
  const identity = config.tmux_server_identity;
  if (!identity) return false;
  return (await observeTmuxServerIdentity(identity)) === 'matching' && (await leaderPaneAlive(config, identity));
}

/**
 * Why a team has to move, or the refusal that stops the check: a team whose host or tmux server cannot be judged is refused. Null when the
 * team needs no move.
 */
export async function relocationCause(config: TeamConfig): Promise<RelocationCause | Refusal | null> {
  if (isTeamFromEarlierBoot(config)) return 'earlier_boot';
  const identity = config.tmux_server_identity;
  const server = identity ? await observeTmuxServerIdentity(identity) : null;
  if (server === 'unknown') {
    return { reason: 'tmux_state_unknown', message: `The tmux server of team "${config.name}" cannot be checked.` };
  }
  if (config.workers.some((worker) => worker.parked?.cleanup_pending)) return 'cleanup_pending';
  if (!identity) return null;
  if (server === 'dead') return 'server_dead';
  if (await leaderPaneAlive(config, identity)) return null;
  if (!config.workers.some((worker) => worker.pane_id)) return 'no_leader_pane';
  return {
    reason: 'leader_pane_gone',
    message: `The leader pane of team "${config.name}" is gone. Run omc team takeover ${config.name} first.`,
  };
}

/** Refuses a team whose config is not the instance asked for, that is not active, or that another live owner is changing. */
function gate(config: TeamConfig, instanceId: TeamInstanceId, owner: TeamSleepState['owner']): Failure | null {
  if (config.instance_id !== instanceId) {
    return failure('instance_mismatch', `Team "${config.name}" was replaced, so it is not moved.`);
  }
  if ((config.lifecycle_state ?? 'active') !== 'active') {
    return failure('team_not_active', `Team "${config.name}" is not active.`);
  }
  const sleep = config.sleep;
  if (sleep && !sameOwner(sleep.owner, owner) && !isProcessIdentityDead(sleep.owner)) {
    if (sleep.phase === 'waking') return { ok: false, reason: 'wake_in_progress', message: `Team "${config.name}" is still waking.` };
    if (sleep.phase === 'stopping') return failure('sleep_in_progress', `Team "${config.name}" is going to sleep.`);
  }
  return null;
}

/**
 * The team's config as it is on disk, validated as the readers validate it but without comparing it with the manifest. A manifest that an
 * interrupted host rebind left on the old server fails that comparison, and it is repaired only after the helpers are proven dead.
 */
async function readConfigUnchecked(teamName: string, cwd: string): Promise<TeamConfig | null> {
  let text: string;
  try {
    text = await readFile(absPath(cwd, TeamPaths.config(teamName)), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('invalid_persisted_state');
  }
  const revisioned = typeof value === 'object' && value !== null && Object.hasOwn(value, 'state_revision');
  const config = revisioned ? validateRevisionedTeamConfig(value, teamName) : validateLegacyTeamConfig(value, teamName);
  if (!config) throw new Error('invalid_persisted_state');
  return canonicalizeTeamConfigWorkers(config);
}

/**
 * Re-projects the manifest when an interrupted host rebind left it on another tmux server than the config. The read that reports the mismatch
 * is the one that triggers it; the repair itself changes nothing unless the config's server is dead.
 */
export async function realignManifestOnMismatch(teamName: string, cwd: string): Promise<void> {
  try {
    await readTeamConfig(teamName, cwd);
  } catch (error) {
    if (errorText(error) !== 'tmux_server_identity_mismatch') throw error;
    await realignManifestHost(teamName, cwd);
  }
}

async function launchAttemptOf(
  cwd: string,
  teamName: string,
  instanceId: TeamInstanceId,
  worker: WorkerInfo,
  pane: string,
): Promise<WorkerLaunchAttempt | null> {
  const provider = providerOf(worker);
  if (!provider || !worker.launch_attempt_id) return null;
  return loadWorkerLaunchAttempt({
    cwd,
    teamName,
    workerName: worker.name,
    instanceId,
    paneId: pane,
    provider,
    attemptId: worker.launch_attempt_id,
    runtimeCliPath: resolveRuntimeCliPath(),
  });
}

/**
 * Ends the launch records a helper left in an earlier boot: its pending pointer first, then its launch from the config when that is another
 * start. Returns false when a record cannot be ended, and then nothing is written for that record.
 */
async function endEarlierLaunch(
  cwd: string,
  teamName: string,
  instanceId: TeamInstanceId,
  worker: WorkerInfo,
  pending: WorkerLaunchAttempt | 'absent' | undefined,
): Promise<boolean> {
  const provider = providerOf(worker);
  if (!provider) return worker.launch_attempt_id === undefined;
  if (pending !== undefined && pending !== 'absent') {
    if (!(await endWorkerLaunchOfEarlierBoot(pending).catch(() => false))) return false;
  }
  // A parked helper without a cleanup pending keeps the attempt of its earlier start, which was already retired: only its pending start is ended.
  const pane = worker.pane_id ?? (worker.parked?.cleanup_pending === true ? worker.parked.pane_id : undefined);
  if (pane === undefined || worker.launch_attempt_id === undefined) return true;
  if (pending !== undefined && pending !== 'absent' && pending.attempt_id === worker.launch_attempt_id) return true;
  const attempt = await loadWorkerLaunchAttempt({
    cwd,
    teamName,
    workerName: worker.name,
    instanceId,
    paneId: pane,
    provider,
    attemptId: worker.launch_attempt_id,
    runtimeCliPath: resolveRuntimeCliPath(),
  }).catch(() => null);
  return attempt !== null && (await endWorkerLaunchOfEarlierBoot(attempt).catch(() => false));
}

/** The parked record of one helper after the park write; a helper whose cleanup could not end keeps `cleanup_pending`. */
function parkWorker(
  worker: WorkerInfo,
  snapshot: RunningSnapshot | undefined,
  closedOk: boolean | undefined,
  now: string,
): WorkerInfo {
  if (worker.pane_id === undefined && closedOk === undefined) return worker;
  const moved: WorkerInfo = { ...worker };
  if (worker.pane_id !== undefined) {
    if (!snapshot || snapshot.pane !== worker.pane_id) return worker;
    moved.parked = {
      pane_id: worker.pane_id,
      reason: 'restart',
      interrupted: worker.parked?.interrupted ?? snapshot.interrupted,
      parked_at: worker.parked?.parked_at ?? now,
      conversation: worker.parked?.conversation ?? snapshot.conversation,
    };
    delete moved.pane_id;
  }
  if (closedOk !== undefined && moved.parked) {
    const parked: WorkerParked = { ...moved.parked };
    if (closedOk) delete parked.cleanup_pending;
    else parked.cleanup_pending = true;
    moved.parked = parked;
  }
  return moved;
}

/**
 * Parks the helpers of the scope that are running, after proving each one's launch is over: a team of an earlier boot must not have a live
 * helper, and otherwise each running helper must be proven dead. A helper without a pane whose start is pending is closed the same way: its
 * pending start ends on an earlier boot; within this boot a start that was never accepted is revoked and ended, and an accepted one ends only
 * once its process is proven dead. A helper whose pending pointer cannot be read keeps cleanup_pending and does not block the others. Nothing
 * is written until every helper has been judged, and the manifest is repaired only after that. Writes the parked records and the sleep phase
 * in one config write.
 */
async function parkUnderLock(
  teamName: string,
  cwd: string,
  instanceId: TeamInstanceId,
  phase: 'waking' | 'asleep',
  scope: ParkScope,
): Promise<RelocationResult> {
  const before = await readConfigUnchecked(teamName, cwd);
  if (!before) return failure('team_not_active', `Team "${teamName}" is not active.`);
  const owner = currentOwner(OWNER_IDENTITY_ERROR);
  const blocked = gate(before, instanceId, owner);
  if (blocked) return blocked;

  const now = new Date().toISOString();
  const previous: TeamSleepState = before.sleep ?? { phase: 'asleep', reason: 'restart', owner, requested_at: now, updated_at: now };
  const earlier = isTeamFromEarlierBoot(before);
  const judged = (worker: WorkerInfo) => scope === 'all' || worker.parked?.cleanup_pending === true;
  // A team of an earlier boot ends the pending start of every judged helper, with or without a pane: a restart can interrupt a helper before its pane is recorded.
  const closing = before.workers.filter((worker) =>
    judged(worker) && (earlier || worker.parked?.cleanup_pending === true));
  // Within this boot, a helper without a pane may have a start left pending by a window that died; an accepted start ends only once its process is proven dead.
  const parkedStarts = before.workers.filter((worker) =>
    judged(worker) && !earlier && worker.pane_id === undefined && worker.parked?.cleanup_pending !== true);
  const running = before.workers.filter((worker) => judged(worker) && worker.pane_id !== undefined);

  // Read-only judgement of every helper first, so a refusal writes nothing. An unreadable pointer judges only its own helper.
  const pending = new Map<string, WorkerLaunchAttempt | 'absent'>();
  const unreadable = new Set<string>();
  for (const worker of [...closing, ...parkedStarts]) {
    const provider = providerOf(worker);
    if (!provider) continue;
    const found = await loadPendingWorkerLaunchAttempt({ cwd, teamName, workerName: worker.name, instanceId, provider });
    if (found === 'invalid') {
      unreadable.add(worker.name);
      continue;
    }
    pending.set(worker.name, found);
  }

  const verdicts = new Map<string, WorkerProviderLiveness>();
  for (const worker of running) verdicts.set(worker.name, await getWorkerProviderLiveness(teamName, cwd, instanceId, worker));
  if (earlier) {
    const alive = running.filter((worker) => verdicts.get(worker.name) === 'alive').map((worker) => worker.name);
    if (alive.length > 0) {
      return failure('worker_process_alive', `Workers ${alive.join(', ')} of team "${teamName}" still run after a restart, so the team is not moved.`);
    }
  } else {
    const unprovenStarts: string[] = [];
    // A start that was never accepted never spawned a provider, so it is revoked and ended below instead of being proven dead.
    const unaccepted = new Set<string>();
    for (const worker of parkedStarts) {
      const found = pending.get(worker.name);
      if (found === undefined || found === 'absent') continue;
      if (await observeWorkerLaunchProvider(found) === 'dead') continue;
      if (await isWorkerLaunchAttemptAccepted(found)) unprovenStarts.push(worker.name);
      else unaccepted.add(worker.name);
    }
    const unproven = [...running.filter((worker) => verdicts.get(worker.name) !== 'dead').map((worker) => worker.name), ...unprovenStarts];
    if (unproven.length > 0) {
      return failure('worker_process_not_proven_dead', `Workers ${unproven.join(', ')} of team "${teamName}" are not proven dead, so the team is not moved.`);
    }
    for (const worker of running) {
      const pane = worker.pane_id;
      const attempt = pane === undefined ? null : await launchAttemptOf(cwd, teamName, instanceId, worker, pane);
      const retired = attempt !== null
        && (await retireAndCleanupCurrentWorkerLaunchAttempt(attempt, 'restart', async () => true).catch(() => false));
      if (!retired) {
        return failure('worker_process_not_proven_dead', `Worker ${worker.name} of team "${teamName}" could not be closed, so the team is not moved.`);
      }
    }
    for (const worker of parkedStarts) {
      const found = pending.get(worker.name);
      if (found === undefined || found === 'absent') continue;
      // endWorkerLaunchOfEarlierBoot revokes the unaccepted start, then retires it; it refuses any provider record of this boot.
      const retired = unaccepted.has(worker.name)
        ? await endWorkerLaunchOfEarlierBoot(found).catch(() => false)
        : await retireAndCleanupCurrentWorkerLaunchAttempt(found, 'restart', async () => true).catch(() => false);
      if (!retired) {
        return failure('worker_process_not_proven_dead', `Worker ${worker.name} of team "${teamName}" could not be closed, so the team is not moved.`);
      }
    }
  }

  await realignManifestOnMismatch(teamName, cwd);

  const closed = new Map<string, boolean>();
  for (const worker of closing) {
    if (unreadable.has(worker.name)) continue;
    closed.set(worker.name, await endEarlierLaunch(cwd, teamName, instanceId, worker, pending.get(worker.name)));
  }
  for (const name of unreadable) closed.set(name, false);
  if (earlier && before.active_recovery) {
    await rm(absPath(cwd, TeamPaths.recoveryPaneSplits(teamName, before.active_recovery.recovery_id)), { recursive: true, force: true });
  }

  const tasks = await teamListTasks(teamName, cwd);
  const snapshots = new Map<string, RunningSnapshot>();
  for (const worker of running) {
    const pane = worker.pane_id;
    if (pane === undefined) continue;
    const conversation = worker.parked?.conversation
      ?? conversationRecord(await resolveWorkerConversation(before, worker, cwd).catch(() => null));
    snapshots.set(worker.name, {
      pane,
      interrupted: worker.parked?.interrupted ?? tasks.some((task) => task.owner === worker.name && task.status === 'in_progress'),
      conversation,
    });
  }

  const committed = await commitRevisioned(teamName, cwd, (current): Planned<null> => ({
    config: {
      ...current,
      workers: current.workers.map((worker) => parkWorker(worker, snapshots.get(worker.name), closed.get(worker.name), now)),
      sleep: { phase, reason: previous.reason, owner, requested_at: previous.requested_at, updated_at: now },
    },
    info: null,
  }));
  if ('refused' in committed) return failure(committed.refused.reason, committed.refused.message);
  if (!('config' in committed)) return failure('state_changed', `Team "${teamName}" changed while it was parked.`);
  return { ok: true, config: committed.config, previous, attach: null };
}

/** `#S:#I` of the window of a host pane, or null when the pane is not there. tmux answers an unknown pane with empty fields, so the pane echoed back must be the one asked for. */
async function paneWindowOf(pane: string, socketPath: string): Promise<string | null> {
  try {
    const { stdout } = await tmuxExecAsync(
      ['-S', socketPath, 'display-message', '-p', '-t', pane, '#{pane_id}\t#S:#I'],
      { stripTmux: true, timeout: 2_000 },
    );
    const [id = '', window = ''] = (stdout.split('\n')[0] ?? '').split('\t');
    return id === pane && window !== '' ? window : null;
  } catch {
    return null;
  }
}

async function hostTarget(host: RelocationHost): Promise<HostTarget | null> {
  const identity = await captureTmuxServerIdentity(host.socketPath);
  if (!identity) return null;
  const window = await paneWindowOf(host.paneId, identity.socket_path);
  return window === null ? null : { identity, window };
}

/** Closes the session this move created, when it created one; a failed close is not reported over the refusal that asked for it. */
async function closeCreated(created: TeamSession | null): Promise<void> {
  if (!created) return;
  await killTeamSession(created.sessionName, created.workerPaneIds, created.leaderPaneId, {
    sessionMode: created.sessionMode,
    tmuxServerIdentity: created.tmuxServerIdentity,
  }).catch(() => false);
}

/** The `Attach with` line naming the tmux window of the team, or null when the team has no tmux server identity. */
export function attachWithLine(config: TeamConfig): string | null {
  const identity = config.tmux_server_identity;
  if (!identity) return null;
  return `Attach with: tmux -S ${shellQuote(identity.socket_path)} attach -t ${shellQuote(config.tmux_session)}`;
}

/** The attach lines of the report: the window this move created, and the leader's resume command when the leader is not running. */
function attachOf(config: TeamConfig, created: TeamSession | null): string | null {
  const lines: string[] = [];
  const attachLine = created ? attachWithLine(config) : null;
  if (attachLine !== null) lines.push(attachLine);
  if (config.leader_session_id && observeTeamLeader(config) !== 'alive') {
    lines.push(`The leader is not running. In that window run: claude --resume ${config.leader_session_id}`);
  }
  return lines.length > 0 ? lines.join('\n') : null;
}

/** The window the team moves into: the host pane, or a session this move creates. A failure here writes nothing. */
async function openPlacement(
  teamName: string,
  cwd: string,
  config: TeamConfig,
  host: RelocationHost | undefined,
  target: HostTarget | null,
): Promise<Placement | Failure> {
  if (host && target) {
    return { identity: target.identity, tmuxSession: target.window, leaderPaneId: host.paneId, windowOwned: false, created: null };
  }
  let session: TeamSession;
  try {
    session = await createTeamSession(teamName, 0, config.leader_cwd ?? cwd, { multiplexer: 'tmux' });
  } catch (error) {
    return failure('team_session_failed', `Team "${teamName}" has no window to move into: ${errorText(error)}`);
  }
  if (!session.tmuxServerIdentity) {
    await closeCreated(session);
    return failure('tmux_server_identity_unavailable', `The tmux server of team "${teamName}" cannot be identified.`);
  }
  return {
    identity: session.tmuxServerIdentity,
    tmuxSession: session.sessionName,
    leaderPaneId: session.leaderPaneId,
    windowOwned: session.sessionMode !== 'split-pane',
    created: session,
  };
}

async function relocateUnderLock(input: RelocateTeamInput): Promise<RelocationResult> {
  const { teamName, cwd, instanceId, cause, host } = input;
  const before = await readConfigUnchecked(teamName, cwd);
  if (!before) return failure('team_not_active', `Team "${teamName}" is not active.`);
  const owner = currentOwner(OWNER_IDENTITY_ERROR);
  const blocked = gate(before, instanceId, owner);
  if (blocked) return blocked;

  // Everything that can refuse the placement is decided before the first write.
  const keepsWindow = cause === 'cleanup_pending' && (await sameServerWithLeader(before));
  const from = before.tmux_server_identity;
  let target: HostTarget | null = null;
  if (!keepsWindow) {
    if (UNSUPPORTED_TARGET_PREFIXES.some((prefix) => before.tmux_session.startsWith(prefix))) {
      return failure('unsupported_multiplexer', `Team "${teamName}" runs in ${before.tmux_session}, which cannot be moved to tmux.`);
    }
    if (!from) return failure('tmux_server_identity_missing', `Team "${teamName}" has no tmux server identity, so it cannot be moved.`);
    if (host) {
      if (UNSUPPORTED_TARGET_PREFIXES.some((prefix) => host.paneId.startsWith(prefix))) {
        return failure('unsupported_multiplexer', `Team "${teamName}" cannot move into ${host.paneId}.`);
      }
      target = await hostTarget(host);
      if (!target) return failure('host_pane_unavailable', `Pane ${host.paneId} cannot be read, so the team is not moved.`);
    }
  }

  const parked = await parkUnderLock(teamName, cwd, instanceId, 'waking', keepsWindow ? 'cleanup_pending' : 'all');
  if (!parked.ok) return parked;
  if (keepsWindow) return { ...parked, attach: attachOf(parked.config, null) };
  if (!from) return failure('tmux_server_identity_missing', `Team "${teamName}" has no tmux server identity, so it cannot be moved.`);

  const placement = await openPlacement(teamName, cwd, parked.config, host, target);
  if (!('identity' in placement)) return placement;
  const { identity, tmuxSession, leaderPaneId, windowOwned, created } = placement;

  let config: TeamConfig;
  try {
    const rebound = await commitRevisioned(teamName, cwd, (current): Planned<null> => ({
      config: {
        ...current,
        tmux_server_identity: identity,
        tmux_session: tmuxSession,
        leader_pane_id: leaderPaneId,
        tmux_window_owned: windowOwned,
        host_boot: hostBootNow(),
      },
      info: null,
    }), { hostRebind: { from } });
    if ('refused' in rebound) {
      await closeCreated(created);
      return failure(rebound.refused.reason, rebound.refused.message);
    }
    if (!('config' in rebound)) {
      await closeCreated(created);
      return failure('state_changed', `Team "${teamName}" changed while it was moved.`);
    }
    config = rebound.config;
  } catch (error) {
    await closeCreated(created);
    return failure('relocation_failed', errorText(error));
  }
  return { ok: true, config, previous: parked.previous, attach: attachOf(config, created) };
}

async function guarded(run: () => Promise<RelocationResult>): Promise<RelocationResult> {
  try {
    return await run();
  } catch (error) {
    return failure('relocation_failed', errorText(error));
  }
}

/**
 * Parks the helpers of a team that a restart left without a live process, under the lifecycle lock. `phase` is the sleep phase the team is
 * left in: `waking` while a wake returns it, `asleep` otherwise. Refuses with nothing written when a helper is alive or a helper's process is
 * not proven dead on the same boot. A helper whose launch record cannot be read is parked with cleanup_pending and the others are parked.
 */
export async function parkTeamAfterRestart(
  teamName: string,
  cwd: string,
  instanceId: TeamInstanceId,
  phase: 'waking' | 'asleep',
): Promise<RelocationResult> {
  return guarded(() => withTeamInstanceLifecycleLock(cwd, teamName, () => parkUnderLock(teamName, cwd, instanceId, phase, 'all')));
}

/**
 * Moves a team whose tmux server or leader window is gone into a window: the pane of `host` when given, otherwise a session this move creates.
 * The helpers are parked and the window is recorded in one locked sequence; a refusal before the first write changes nothing. The created
 * session is closed when its record cannot be written.
 */
export async function relocateTeam(input: RelocateTeamInput): Promise<RelocationResult> {
  return guarded(() => withTeamInstanceLifecycleLock(input.cwd, input.teamName, () => relocateUnderLock(input)));
}
