import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { atomicWriteJson, safeReadJson } from '../lib/atomic-write.js';
import { createSwallowedErrorLogger } from '../lib/swallowed-error.js';
import { formatOmcCliInvocation } from '../utils/omc-cli-rendering.js';
import { absPath, TeamPaths } from './state-paths.js';
import { isRuntimeV2Enabled } from './runtime-flags.js';
import { sanitizeTeamName } from './team-name.js';
import {
  assertTeamInstanceUnderLock,
  createTeamInstanceBinding,
  withTeamInstanceLifecycleLock,
} from './team-instance.js';
import {
  currentProcessStartIdentity,
  isProcessIdentityDead,
  isValidProcessStartIdentity,
} from './team-owner-epoch.js';
import { shellQuote } from './tmux-session.js';
import {
  DEFAULT_SILENCE_MS,
  STALL_GRACE_MS,
  deriveWorkerAttention,
  isWorkerDead,
  openTasks,
  silenceStartMs,
  workableTaskIds,
  type WorkerAttention,
  type WorkerAttentionKind,
} from './worker-attention.js';
import {
  blockedTaskSubject,
  isTaskBlockedAfterFailures,
  readTaskFailureRecord,
  resolveTaskFailureLimit,
} from './state/task-failures.js';
import type { TeamSnapshotV2 } from './runtime-v2.js';
import type { OpenLeaderQuestion } from './mailbox-unread.js';
import type { TeamConfig, TeamSleepState } from './types.js';

/** Pause between monitor rounds while nothing needs attention. */
export const TEAM_WAIT_POLL_MS = 5_000;
/** A reported condition stays quiet for this long before it may end a wait again. */
export const TEAM_WAIT_REMIND_MS = 2 * 60 * 60_000;
/** A recovery record younger than this hides the dead entry of the worker it replaces. */
export const RECOVERY_QUIET_MS = 5 * 60_000;

const MONITOR_FAILURE_LIMIT = 12;
const WAIT_STATE_SCHEMA_VERSION = 1;
const OPEN_TASK_STATUSES: ReadonlySet<string> = new Set(['pending', 'blocked', 'in_progress']);
/** A tmux pane id as tmux prints it: the only kind of pane a close command names. */
const TMUX_PANE_ID = /^%\d+$/;
/** Longest question text a wait result carries, in characters. */
const QUESTION_TEXT_MAX_CHARS = 500;
/**
 * Attention kinds that a worker with an open question does not end the wait with: it waits for the leader's answer.
 * Their keys are not reported either, so the blockage alarms at once after the answer.
 */
const SILENCED_WHILE_ASKING: ReadonlySet<WorkerAttentionKind> = new Set(['blocked', 'waiting', 'not_reporting', 'silent']);

/** Reasons that end a wait, in the order they are checked. */
export const TEAM_WAIT_REASONS = [
  'superseded',
  'team_closed',
  'team_asleep',
  'sleep_interrupted',
  'all_tasks_finished',
  'task_blocked_after_failures',
  'worker_dead',
  'worker_provider_error',
  'question',
  'worker_blocked',
  'worker_waiting',
  'worker_remote_disconnected',
  'worker_remote_work_held',
  'worker_not_reporting',
  'worker_silent',
  'team_idle',
  'timeout',
] as const;
export type TeamWaitReason = (typeof TEAM_WAIT_REASONS)[number];

/** `state_unreadable`: the team config exists but cannot be read. `wait_failed`: an unexpected error reached the command. */
export type TeamWaitErrorCode =
  | 'runtime_v2_required'
  | 'team_not_found'
  | 'state_unreadable'
  | 'monitor_failed'
  | 'wait_failed';

/** Attention kinds that end a wait, mapped to the reason they end it with. */
const ATTENTION_REASON: Partial<Record<WorkerAttentionKind, TeamWaitReason>> = {
  dead: 'worker_dead',
  waiting: 'worker_waiting',
  provider_error: 'worker_provider_error',
  blocked: 'worker_blocked',
  remote_disconnected: 'worker_remote_disconnected',
  remote_work_held: 'worker_remote_work_held',
  not_reporting: 'worker_not_reporting',
  silent: 'worker_silent',
};

/** Attention reasons in table order; the first new one ends the wait. */
const ATTENTION_REASON_ORDER: readonly TeamWaitReason[] = [
  'worker_dead',
  'worker_provider_error',
  'question',
  'worker_blocked',
  'worker_waiting',
  'worker_remote_disconnected',
  'worker_remote_work_held',
  'worker_not_reporting',
  'worker_silent',
];

type SnapshotWorker = TeamSnapshotV2['workers'][number];
type SnapshotTasks = TeamSnapshotV2['tasks'];
type ReadConfig = (teamName: string, cwd: string) => Promise<TeamConfig | null>;

export interface TeamWaitTasks {
  total: number;
  pending: number;
  blocked: number;
  in_progress: number;
  completed: number;
  failed: number;
}

/** One current attention entry. `new` is false when the same entry was reported within TEAM_WAIT_REMIND_MS. */
export type TeamWaitWorker = WorkerAttention & { new: boolean };

/** An open question of a worker to the leader. `new` is false when the same question was reported within TEAM_WAIT_REMIND_MS. */
export interface TeamWaitQuestion {
  worker: string;
  message_id: string;
  text: string;
  new: boolean;
}

export interface TeamWaitOptions {
  /** Ends the wait with reason `timeout` once this many milliseconds have passed. */
  timeoutMs?: number;
  /** Silence alarm threshold in milliseconds; 0 turns the alarm off. Default: DEFAULT_SILENCE_MS. */
  silenceMs?: number;
  /** Test seams: production uses the runtime monitor, config reader, real sleep and clock. */
  monitor?: (teamName: string, cwd: string, instanceId: string) => Promise<TeamSnapshotV2 | null>;
  readConfig?: ReadConfig;
  readQuestions?: (teamName: string, cwd: string) => Promise<OpenLeaderQuestion[]>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export type TeamWaitResult =
  | {
      ok: true;
      team: string;
      instance_id: string;
      reason: TeamWaitReason;
      at: string;
      waited_ms: number;
      tasks: TeamWaitTasks | null;
      workers: TeamWaitWorker[];
      questions: TeamWaitQuestion[];
      next: string;
    }
  | { ok: false; error: { code: TeamWaitErrorCode; message: string } };

interface TeamWaitWaiter {
  token: string;
  pid: number;
  process_started_at: string | null;
}

/** `wait-state.json`: the current waiter and the time each condition was last reported. */
interface TeamWaitState {
  schema_version: number;
  waiter?: TeamWaitWaiter;
  reported: Record<string, string>;
}

function failure(code: TeamWaitErrorCode, message: string): TeamWaitResult {
  return { ok: false, error: { code, message } };
}

function ownWaiter(token: string): TeamWaitWaiter {
  return { token, pid: process.pid, process_started_at: currentProcessStartIdentity(process.pid) };
}

function isWaiter(value: unknown): value is TeamWaitWaiter {
  if (!value || typeof value !== 'object') return false;
  const waiter = value as Partial<TeamWaitWaiter>;
  return typeof waiter.token === 'string'
    && Number.isSafeInteger(waiter.pid)
    && (waiter.process_started_at === null || typeof waiter.process_started_at === 'string');
}

/** An unreadable or malformed file is an empty state; it does not name a superseding waiter. */
async function readWaitState(cwd: string, team: string): Promise<TeamWaitState> {
  const value = await safeReadJson<Partial<TeamWaitState>>(absPath(cwd, TeamPaths.waitState(team)));
  const waiter = value?.waiter;
  const reported: Record<string, string> = value?.reported && typeof value.reported === 'object' ? value.reported : {};
  return {
    schema_version: WAIT_STATE_SCHEMA_VERSION,
    waiter: isWaiter(waiter) ? waiter : undefined,
    reported,
  };
}

/** A waiter with a missing or dead process holds nothing; an unknown identity counts as dead. */
function isWaiterRunning(waiter: TeamWaitWaiter): boolean {
  return isValidProcessStartIdentity(waiter.process_started_at)
    && !isProcessIdentityDead({ pid: waiter.pid, process_started_at: waiter.process_started_at });
}

/** A live waiter that is neither this wait nor the one read at startup: a newer wait has taken the team. */
function isNewerWaiter(waiter: TeamWaitWaiter | undefined, token: string, startupWaiter: string | undefined): boolean {
  return waiter !== undefined && waiter.token !== token && waiter.token !== startupWaiter && isWaiterRunning(waiter);
}

/** What a write of the wait state does with the waiter that is in the file. */
type WaitStateWrite =
  /** A round's write: refused while a waiter of another token is in the file. */
  | { kind: 'hold'; state: TeamWaitState }
  /** A takeover: replaces a waiter only while the file still holds `from` or a stopped waiter, and keeps the file's reported. */
  | { kind: 'takeover'; from: string | undefined; state: TeamWaitState }
  /**
   * The end of a wait: merges its reported into the file's and keeps a waiter of another token. A key this wait read from the
   * file and then dropped stays out; a key another writer added is kept.
   */
  | { kind: 'release'; reported: Record<string, string>; known: ReadonlySet<string> };

/** The state to write, or null when the write is refused. `latest` is the file as read under the lock. */
function nextWaitState(write: WaitStateWrite, latest: TeamWaitState, token: string): TeamWaitState | null {
  const other = latest.waiter && latest.waiter.token !== token ? latest.waiter : undefined;
  switch (write.kind) {
    case 'hold':
      return other ? null : write.state;
    case 'takeover':
      return other && other.token !== write.from && isWaiterRunning(other) ? null : { ...write.state, reported: latest.reported };
    case 'release': {
      const merged: Record<string, string> = {};
      for (const [key, time] of Object.entries(latest.reported)) {
        if (!Object.prototype.hasOwnProperty.call(write.reported, key) && write.known.has(key)) continue;
        merged[key] = time;
      }
      return { schema_version: WAIT_STATE_SCHEMA_VERSION, waiter: other, reported: { ...merged, ...write.reported } };
    }
  }
}

/**
 * Writes under the lifecycle lock. A team root that is gone is never recreated, and a replaced instance is never written
 * to. The file is read again under the lock, so a takeover is compared with the waiter that is there now. Returns false
 * when nothing was written.
 */
async function saveWaitState(
  cwd: string,
  team: string,
  instanceId: string,
  token: string,
  write: WaitStateWrite,
): Promise<boolean> {
  try {
    return await withTeamInstanceLifecycleLock(cwd, team, async () => {
      if (!existsSync(absPath(cwd, TeamPaths.root(team)))) return false;
      await assertTeamInstanceUnderLock(createTeamInstanceBinding({ teamName: team, cwd, instanceId }));
      const next = nextWaitState(write, await readWaitState(cwd, team), token);
      if (next === null) return false;
      await atomicWriteJson(absPath(cwd, TeamPaths.waitState(team)), next);
      return true;
    });
  } catch {
    // A failed write never ends the wait; the next round tries again.
    return false;
  }
}

/** True while a live process holds the wait of this team. */
export async function isTeamWaitRunning(teamName: string, cwd: string): Promise<boolean> {
  let team: string;
  try {
    team = sanitizeTeamName(teamName);
  } catch {
    return false;
  }
  const waiter = (await readWaitState(cwd, team)).waiter;
  return waiter !== undefined && isWaiterRunning(waiter);
}

const logMailRetryFailure = createSwallowedErrorLogger('team.wait mail retry failed');
const logQuestionReadFailure = createSwallowedErrorLogger('team.wait question read failed');

/** Mail retry runs once per round. A failure is logged and the wait goes on. */
async function redriveMail(team: string, cwd: string): Promise<void> {
  try {
    const { redriveMailboxNotifications } = await import('./mailbox-redrive.js');
    await redriveMailboxNotifications(team, cwd);
  } catch (error: unknown) {
    logMailRetryFailure(error);
  }
}

async function defaultMonitor(team: string, cwd: string, instanceId: string): Promise<TeamSnapshotV2 | null> {
  const { monitorTeamV2 } = await import('./runtime-v2.js');
  return monitorTeamV2(team, cwd, instanceId);
}

async function defaultReadConfig(team: string, cwd: string): Promise<TeamConfig | null> {
  const { readTeamConfig } = await import('./monitor.js');
  return readTeamConfig(team, cwd);
}

async function defaultReadQuestions(team: string, cwd: string): Promise<OpenLeaderQuestion[]> {
  const { listOpenLeaderQuestions } = await import('./mailbox-unread.js');
  return listOpenLeaderQuestions(team, cwd);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readConfigOrUndefined(readConfig: ReadConfig, team: string, cwd: string): Promise<TeamConfig | null | undefined> {
  try {
    return await readConfig(team, cwd);
  } catch {
    return undefined;
  }
}

/** The same team incarnation is still there and is not shutting down. */
function isOpenTeam(config: TeamConfig | null, instanceId: string): config is TeamConfig {
  if (!config?.instance_id || config.instance_id.toLowerCase() !== instanceId.toLowerCase()) return false;
  return config.lifecycle_state !== 'shutting_down' && config.lifecycle_state !== 'stopped';
}

/** The worker a recovery is replacing while its record is still fresh; null otherwise. */
function recoveringWorker(config: TeamConfig, now: number): string | null {
  const recovery = config.active_recovery;
  if (!recovery) return null;
  return now - Date.parse(recovery.updated_at) < RECOVERY_QUIET_MS ? recovery.worker_name : null;
}

/**
 * A stop or a wake whose owner is alive is still taking workers out or bringing them back, so its dead workers and its
 * idle workers do not end the wait. A dead owner is not in progress: sleepInterrupted ends the wait instead.
 */
function sleepInProgress(config: TeamConfig): boolean {
  const sleep = config.sleep;
  return sleep !== undefined && (sleep.phase === 'stopping' || sleep.phase === 'waking') && !isProcessIdentityDead(sleep.owner);
}

/**
 * A stop or a wake whose owner is dead stopped partway: nothing carries it on, so the wait ends and the sleep or the wake is run again.
 */
function sleepInterrupted(config: TeamConfig): boolean {
  const sleep = config.sleep;
  return sleep !== undefined && (sleep.phase === 'stopping' || sleep.phase === 'waking') && isProcessIdentityDead(sleep.owner);
}

/**
 * A free worker is not working on anything now: it is dead, or its pane says so, or its screen has been still.
 * A worker with an open question is waiting for the leader's answer, so it is not free unless it is dead.
 */
function isFreeWorker(
  worker: SnapshotWorker,
  tasks: SnapshotTasks,
  attention: WorkerAttention | undefined,
  now: number,
  asking: boolean,
): boolean {
  if (isWorkerDead(worker)) return true;
  if (asking) return false;
  // A provider error stops the worker, and a waiting one needs an answer: its idle pane does not mean it is free.
  if (attention?.kind === 'provider_error' || attention?.kind === 'waiting') return false;
  // A worker whose remote link is down still works on its host: neither its pane nor its silence frees it.
  if (worker.remoteLink?.state === 'reconnecting') return false;
  // An ended link stops the sync, not necessarily the agent: until the worker is recovered, its open tasks keep it from counting as free.
  if (worker.remoteLink?.state === 'ended' && openTasks(worker, tasks).length > 0) return false;
  // Held work that can start waits for a fix in the leader: the worker is not free, and recovering it would refuse its verdict.
  // The held record decides this, not the attention entry, because a blocked entry of the same worker hides it.
  // Open tasks that cannot start yet leave no held work to wait for, so the worker is judged like any other.
  if (
    worker.remoteLink?.state === 'connected' &&
    worker.remoteLink.held !== undefined &&
    workableTaskIds(worker, tasks).length > 0
  ) {
    return false;
  }
  if (
    attention &&
    attention.kind !== 'silent' &&
    attention.kind !== 'remote_disconnected' &&
    worker.paneState !== 'busy'
  ) {
    return true;
  }
  if (worker.paneState === 'idle' || worker.paneState === 'trust') return true;
  return workableTaskIds(worker, tasks).length === 0 && now - silenceStartMs(worker) >= DEFAULT_SILENCE_MS;
}

function countTasks(tasks: SnapshotTasks): TeamWaitTasks {
  return {
    total: tasks.total,
    pending: tasks.pending,
    blocked: tasks.blocked,
    in_progress: tasks.in_progress,
    completed: tasks.completed,
    failed: tasks.failed,
  };
}

function openTaskIds(tasks: SnapshotTasks): string[] {
  return tasks.items.filter((task) => OPEN_TASK_STATUSES.has(task.status)).map((task) => task.id).sort();
}

/** A remote worker whose link ended: the command that closes its panel, when the panel can be closed from this round, and whether its branch is held. */
interface EndedRemoteWorker {
  worker: string;
  closeCommand: string | undefined;
  held: boolean;
}

/** What the next step says about workers: the ended remote links, and the dead workers split into local and remote by name. `deadHeld` names the dead remote workers whose branch is held. */
interface RemoteNext {
  ended: EndedRemoteWorker[];
  deadLocal: string[];
  deadRemote: string[];
  deadHeld: string[];
}

/** The remote workers of one round: their names, the command that closes the panel of each one that can be closed, and the names of those whose branch is held. */
interface RemoteRound {
  names: ReadonlySet<string>;
  closeCommands: ReadonlyMap<string, string>;
  held: ReadonlySet<string>;
}

/**
 * The remote workers of a round. A close command is kept only for a panel that is a tmux pane, alive in this round, and placed
 * on the team's tmux server; the socket is quoted the way `attachWithLine` quotes it.
 */
function remoteRound(cfg: TeamConfig, snap: TeamSnapshotV2): RemoteRound {
  const names = new Set<string>();
  const closeCommands = new Map<string, string>();
  const held = new Set(snap.workers.filter((worker) => worker.remoteLink?.held).map((worker) => worker.name));
  const alive = new Set(snap.workers.filter((worker) => worker.liveness === 'alive').map((worker) => worker.name));
  const socket = cfg.tmux_server_identity?.socket_path;
  for (const row of cfg.workers) {
    if (row.remote === undefined) continue;
    names.add(row.name);
    if (socket === undefined || row.pane_id === undefined || !TMUX_PANE_ID.test(row.pane_id) || !alive.has(row.name)) continue;
    closeCommands.set(row.name, `tmux -S ${shellQuote(socket)} kill-pane -t ${row.pane_id}`);
  }
  return { names, closeCommands, held };
}

/** The remote part of the next step, from the workers of the round. `endedLinks` maps each worker with an ended link to its held reason. */
function remoteNext(
  workers: TeamWaitWorker[],
  endedLinks: ReadonlyMap<string, string | undefined>,
  remote: RemoteRound,
): RemoteNext {
  const dead = workers.filter((entry) => entry.kind === 'dead').map((entry) => entry.worker);
  return {
    ended: workers
      .filter(
        (entry) =>
          (entry.kind === 'remote_disconnected' || entry.kind === 'remote_work_held') && endedLinks.has(entry.worker),
      )
      .map((entry) => ({
        worker: entry.worker,
        closeCommand: remote.closeCommands.get(entry.worker),
        held: endedLinks.get(entry.worker) !== undefined,
      })),
    deadLocal: dead.filter((name) => !remote.names.has(name)),
    deadRemote: dead.filter((name) => remote.names.has(name)),
    deadHeld: dead.filter((name) => remote.held.has(name)),
  };
}

/**
 * The sentence `omc team wait` prints as `next`; the commands are rendered for the caller's install.
 * The notes about questions go before the step: a step can end with a command, and a sentence after it would read as part of that command.
 */
function nextStep(
  reason: TeamWaitReason,
  team: string,
  blockedIds: string[],
  sleepPhase: TeamSleepState['phase'] | undefined,
  questions: TeamWaitQuestion[],
  workers: TeamWaitWorker[],
  remote: RemoteNext,
): string {
  const step = reasonStep(reason, team, blockedIds, sleepPhase, remote);
  if (reason === 'question') {
    const askers = new Set(questions.map((question) => question.worker));
    return workers.some((entry) => !askers.has(entry.worker))
      ? `Also check the workers listed in this result. ${step}`
      : step;
  }
  if (questions.length > 0 && reason !== 'superseded' && reason !== 'team_closed') {
    return `Also answer the open questions listed in this result. ${step}`;
  }
  return step;
}

/** The steps for workers whose remote link ended: close each panel, then recover the worker. A held branch has its cause removed first. */
function endedSteps(team: string, ended: EndedRemoteWorker[]): string[] {
  return ended.map((entry) => {
    const input = JSON.stringify({ team_name: team, worker: entry.worker, request_id: randomUUID() });
    const cause = entry.held
      ? "Remove the cause given in the worker's reason in this result first, without committing on that branch: the leader's worker branch does not take its commits.\n"
      : '';
    const close = entry.closeCommand === undefined
      ? `Close the panel of ${entry.worker} in your terminal multiplexer.`
      : `Close the panel of ${entry.worker} by running this command:\n${entry.closeCommand}`;
    // The agent may still work on the host. Its panel is closed, never its screen: a key typed there would end the agent.
    return `${cause}${close}\nThis closes only the view: the agent keeps running on the host. Do not type /exit or Ctrl+C into its screen, because that would end the agent. Then run this command:\n${formatOmcCliInvocation(`team api recover-worker --input '${input}'`)}`;
  });
}

/** The step for one reason, without the note about open questions. */
function reasonStep(
  reason: TeamWaitReason,
  team: string,
  blockedIds: string[],
  sleepPhase: TeamSleepState['phase'] | undefined,
  remote: RemoteNext,
): string {
  const waitAgain = (): string => `${formatOmcCliInvocation(`team wait ${team}`)} again in the background`;
  const status = formatOmcCliInvocation(`team status ${team}`);
  switch (reason) {
    case 'superseded':
      return 'A newer wait is running for this team. Nothing to do here.';
    case 'team_closed':
      return 'The team is closed or closing. Nothing to wait for.';
    case 'team_asleep':
      return `The team is asleep. Run ${formatOmcCliInvocation(`team wake ${team}`)}.`;
    case 'sleep_interrupted':
      if (sleepPhase === 'waking') {
        return `The wake of the team stopped before it finished. Run ${formatOmcCliInvocation(`team wake ${team}`)} to finish it.`;
      }
      return `The sleep of the team stopped before it finished. Run ${formatOmcCliInvocation(`team sleep ${team}`)} again, or ${formatOmcCliInvocation(`team wake ${team}`)} to bring the team back.`;
    case 'all_tasks_finished':
      if (blockedIds.length > 0) {
        const many = blockedIds.length > 1;
        return `${blockedTaskSubject(blockedIds)} reached the failure limit. Read ${status}, then retry ${many ? 'them' : 'it'} with --override or drop ${many ? 'them' : 'it'}. Shut down only after that decision.`;
      }
      return `Review the results and any failed tasks, then run: ${formatOmcCliInvocation(`team shutdown ${team}`)}`;
    case 'task_blocked_after_failures':
      return `Decide on ${blockedIds.length > 1 ? 'tasks' : 'task'} ${blockedIds.join(', ')}: read ${status}, then retry ${blockedIds.length > 1 ? 'them' : 'it'} with --override or drop ${blockedIds.length > 1 ? 'them' : 'it'}.`;
    case 'worker_dead': {
      const recover = formatOmcCliInvocation('team api recover-worker');
      // The cause of a held branch comes first: recovering the worker before it is removed would be refused again.
      const cause = remote.deadHeld.length > 0
        ? `Remove the cause given in the worker's reason in this result first, without committing on that branch: the leader's worker branch does not take the commits of ${remote.deadHeld.join(', ')}.\n`
        : '';
      if (remote.deadRemote.length === 0) return `Recover the worker with ${recover} or finish its tasks yourself, then run ${waitAgain()}.`;
      // A dead remote worker's agent may still run on its host, so its tasks are not handed to the leader to finish.
      if (remote.deadLocal.length === 0) return `${cause}Recover the worker with ${recover}, then run ${waitAgain()}.`;
      return `${cause}Recover the worker with ${recover}. You may finish the tasks of ${remote.deadLocal.join(', ')} yourself, but do not finish the tasks of ${remote.deadRemote.join(', ')} by hand, because their agents on the host may still be working. Then run ${waitAgain()}.`;
    }
    case 'worker_provider_error':
      return `Open the worker pane and check its provider limit or login, then run ${waitAgain()}.`;
    case 'question':
      return `Answer the question with ${formatOmcCliInvocation('team api send-message')}, then run ${waitAgain()}.`;
    case 'worker_blocked':
      return `Send the worker an answer with ${formatOmcCliInvocation('team api send-message')}, then run ${waitAgain()}.`;
    case 'worker_waiting':
      return `Open the worker pane and answer the question, then run ${waitAgain()}.`;
    case 'worker_remote_disconnected':
      if (remote.ended.length > 0) {
        return `The remote link of ${remote.ended.map((entry) => entry.worker).join(', ')} ended and the worker's open tasks are still open; its agent on the host may still be working. Do not merge its work by hand while the agent may still change it.\n${endedSteps(team, remote.ended).join('\n')}\nThen run ${waitAgain()}.`;
      }
      return `The worker's remote link is down, and the worker may still be working on its host. Check ${status}, then run ${waitAgain()}.`;
    case 'worker_remote_work_held':
      if (remote.ended.length > 0) {
        // The sync of an ended link is over: nothing fetches the commits again, so the steps of an ended link apply here too.
        return `The leader's worker branch does not take the worker's commits. Do what the worker's reason in this result says. The remote link of ${remote.ended.map((entry) => entry.worker).join(', ')} has ended, so its sync is over and it will not fetch the commits by itself. For ${remote.ended.map((entry) => entry.worker).join(', ')}, do the following.\n${endedSteps(team, remote.ended).join('\n')}\nThen run ${waitAgain()}.`;
      }
      return `The leader's worker branch does not take the worker's commits. Do what the worker's reason in this result says, then run ${waitAgain()}.`;
    case 'worker_not_reporting':
    case 'worker_silent':
      return `Look at the worker pane before you act; nothing was stopped. Then run ${waitAgain()}.`;
    case 'team_idle':
      return 'Open tasks remain but no worker is on them. Assign, unblock or recover them before you wait again.';
    case 'timeout':
      return `Nothing needs you yet. Run ${waitAgain()}.`;
  }
}

/**
 * Blocks (through the injected sleep) until a reason ends the wait. Errors come back as values;
 * nothing is printed while waiting. The waiter is removed on every exit except `superseded`.
 */
export async function waitForTeam(
  teamName: string,
  cwd: string,
  options: TeamWaitOptions = {},
): Promise<TeamWaitResult> {
  if (!isRuntimeV2Enabled()) {
    return failure('runtime_v2_required', 'omc team wait needs runtime v2; OMC_RUNTIME_V2 is turned off');
  }
  const monitor = options.monitor ?? defaultMonitor;
  const readConfig = options.readConfig ?? defaultReadConfig;
  const readQuestions = options.readQuestions ?? defaultReadQuestions;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;

  let team: string;
  try {
    team = sanitizeTeamName(teamName);
  } catch {
    return failure('team_not_found', `No team state found for ${teamName}`);
  }
  let first: TeamConfig | null;
  try {
    first = await readConfig(team, cwd);
  } catch (error: unknown) {
    return failure('state_unreadable', `Team state for ${teamName} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!first?.instance_id) {
    return failure('team_not_found', `No team state found for ${teamName}`);
  }
  const instanceId = first.instance_id;
  const token = randomUUID();
  const waiter = ownWaiter(token);
  const startedAt = now();

  const done = (
    reason: TeamWaitReason,
    at: number,
    tasks: TeamWaitTasks | null,
    workers: TeamWaitWorker[],
    questions: TeamWaitQuestion[],
    blockedIds: string[] = [],
    sleepPhase?: TeamSleepState['phase'],
    endedLinks: ReadonlyMap<string, string | undefined> = new Map<string, string | undefined>(),
    remote: RemoteRound = { names: new Set<string>(), closeCommands: new Map<string, string>(), held: new Set<string>() },
  ): TeamWaitResult => ({
    ok: true,
    team,
    instance_id: instanceId,
    reason,
    at: new Date(at).toISOString(),
    waited_ms: at - startedAt,
    tasks,
    workers,
    questions,
    next: nextStep(reason, team, blockedIds, sleepPhase, questions, workers, remoteNext(workers, endedLinks, remote)),
  });

  // The reported map of the last round; kept when this wait drops its waiter.
  let reported: Record<string, string> = {};
  // The keys of the file as this wait last read it, so that a release can tell a key it dropped from a key another writer added.
  let knownKeys: ReadonlySet<string> = new Set<string>();
  // Drops this wait's waiter. The reported of the file is merged in, and a waiter of another token is left in place.
  const release = async (): Promise<void> => {
    await saveWaitState(cwd, team, instanceId, token, { kind: 'release', reported, known: knownKeys });
  };

  const claimed = await readWaitState(cwd, team);
  reported = claimed.reported;
  knownKeys = new Set(Object.keys(claimed.reported));
  // The waiter read at startup. A failed startup write is retried against it in the loop below.
  const startupWaiter = claimed.waiter?.token;
  let holding = await saveWaitState(cwd, team, instanceId, token, {
    kind: 'takeover',
    from: startupWaiter,
    state: { ...claimed, waiter },
  });

  let failures = 0;
  let lastError = '';
  // Keys and dead keys of the previous successful round; null or empty after a failed round.
  let previousKeys: Set<string> | null = null;
  let previousDeadKeys = new Set<string>();
  let previousAllDead = false;
  let idleSince: number | null = null;
  // The open questions of the last successful read. A failed read keeps them.
  let questions: OpenLeaderQuestion[] = [];

  for (;;) {
    let current = await readWaitState(cwd, team);
    if (current.waiter && current.waiter.token !== token) {
      // Superseded once this wait held the file. Until then, a stopped waiter is taken over, and so is the live waiter
      // seen at startup when the startup write failed and left it in place.
      if (holding) return done('superseded', now(), null, [], []);
      if (!isWaiterRunning(current.waiter) || current.waiter.token === startupWaiter) {
        holding = await saveWaitState(cwd, team, instanceId, token, {
          kind: 'takeover',
          from: current.waiter.token,
          state: { ...current, waiter },
        });
        current = await readWaitState(cwd, team);
      }
      // A refused write that leaves a live waiter other than the startup one: a newer wait has the team.
      if (!holding && isNewerWaiter(current.waiter, token, startupWaiter)) return done('superseded', now(), null, [], []);
    }

    let snapshot: TeamSnapshotV2 | null;
    let config: TeamConfig | null;
    try {
      snapshot = await monitor(team, cwd, instanceId);
      config = await readConfig(team, cwd);
    } catch (error: unknown) {
      const after = await readConfigOrUndefined(readConfig, team, cwd);
      if (after !== undefined && !isOpenTeam(after, instanceId)) {
        await release();
        return done('team_closed', now(), null, [], []);
      }
      failures += 1;
      lastError = error instanceof Error ? error.message : String(error);
      previousKeys = null;
      previousDeadKeys = new Set<string>();
      previousAllDead = false;
      idleSince = null;
      if (failures >= MONITOR_FAILURE_LIMIT) {
        await release();
        return failure('monitor_failed', lastError);
      }
      await sleep(TEAM_WAIT_POLL_MS);
      continue;
    }
    if (!snapshot || !isOpenTeam(config, instanceId)) {
      await release();
      return done('team_closed', now(), null, [], []);
    }
    await redriveMail(team, cwd);
    failures = 0;
    const at = now();
    const snap = snapshot;
    const cfg = config;
    try {
      questions = await readQuestions(team, cwd);
    } catch (error: unknown) {
      logQuestionReadFailure(error);
    }
    const questionEntries = questions.map((question) => ({
      worker: question.fromWorker,
      message_id: question.messageId,
      text: Array.from(question.body).slice(0, QUESTION_TEXT_MAX_CHARS).join(''),
      key: `question:${question.messageId}`,
    }));
    // A worker with an open question waits for the leader's answer, so its blocked, waiting, not reporting and silent entries wait too.
    const asking = new Set(questionEntries.map((question) => question.worker));
    const silenced = (entry: WorkerAttention): boolean => asking.has(entry.worker) && SILENCED_WHILE_ASKING.has(entry.kind);

    const recovering = recoveringWorker(cfg, at);
    const sleeping = sleepInProgress(cfg);
    const attention = deriveWorkerAttention(snap, { now: at, silenceMs: options.silenceMs }).filter(
      (entry) => !(entry.kind === 'dead' && (entry.worker === recovering || sleeping)),
    );
    const attentionByWorker = new Map(attention.map((entry) => [entry.worker, entry] as const));
    const endedLinks = new Map(
      snap.workers
        .filter((worker) => worker.remoteLink?.state === 'ended')
        .map((worker) => [worker.name, worker.remoteLink?.held] as const),
    );
    const remote = remoteRound(cfg, snap);
    const deadKeys = new Set(attention.filter((entry) => entry.kind === 'dead').map((entry) => entry.key));
    // A dead entry counts only when the same key was also seen in the previous successful round.
    const visible = attention.filter((entry) => entry.kind !== 'dead' || previousDeadKeys.has(entry.key));

    const tasks = countTasks(snap.tasks);
    // A failed task at the failure limit is not handed out again. A limit of 0 turns this off.
    const limit = resolveTaskFailureLimit(cfg.task_failure_limit);
    const blocked = snap.tasks.items.filter((task) => task.status === 'failed' && isTaskBlockedAfterFailures(task, limit));
    const blockedIds = blocked.map((task) => task.id);
    const blockedKeys = blocked.map((task) => `task_blocked_after_failures:${task.id}:${readTaskFailureRecord(task).total}`);
    const tasksOpen = !snap.allTasksTerminal;
    const allDead = tasksOpen && recovering === null && !sleeping && snap.workers.length > 0
      && snap.workers.every((worker) => isWorkerDead(worker));
    const allDeadConfirmed = allDead && previousAllDead;
    previousAllDead = allDead;
    previousDeadKeys = deadKeys;

    // Workers with no configured entry count as idle at once; the rest after STALL_GRACE_MS.
    const noWorkers = cfg.workers.length === 0;
    const idleCondition = tasksOpen && recovering === null && !sleeping && (noWorkers || snap.workers.every(
      (worker) => isFreeWorker(worker, snap.tasks, attentionByWorker.get(worker.name), at, asking.has(worker.name)),
    ));
    if (!idleCondition) idleSince = null;
    else if (idleSince === null) idleSince = at;
    const idleKey = idleCondition ? `team_idle:${openTaskIds(snap.tasks).join(',')}` : null;
    const idleReady = idleCondition && (noWorkers || (idleSince !== null && at - idleSince >= STALL_GRACE_MS));

    // Keys of the full condition list, including unconfirmed dead entries and team_idle before its grace ends.
    reported = { ...current.reported };
    knownKeys = new Set(Object.keys(current.reported));
    // A silenced entry is not reported while its worker asks, so it alarms again as soon as the question is answered.
    for (const entry of attention) {
      if (silenced(entry)) delete reported[entry.key];
    }
    const questionKeys = questionEntries.map((question) => question.key);
    const currentKeys = new Set<string>([
      ...attention.map((entry) => entry.key),
      ...(idleKey === null ? [] : [idleKey]),
      ...blockedKeys,
      ...questionKeys,
    ]);
    if (previousKeys !== null) {
      for (const key of Object.keys(reported)) {
        if (!currentKeys.has(key) && !previousKeys.has(key)) delete reported[key];
      }
    }
    previousKeys = currentKeys;
    const isNew = (key: string): boolean => {
      const last = Date.parse(reported[key] ?? '');
      return !Number.isFinite(last) || at - last >= TEAM_WAIT_REMIND_MS;
    };

    const finish = async (reason: TeamWaitReason, ...extraKeys: string[]): Promise<TeamWaitResult> => {
      // Every open question is listed and reported, whatever ends the wait.
      const workers: TeamWaitWorker[] = visible.map((entry) => ({ ...entry, new: isNew(entry.key) }));
      const openQuestions: TeamWaitQuestion[] = questionEntries.map((question) => ({
        worker: question.worker,
        message_id: question.message_id,
        text: question.text,
        new: isNew(question.key),
      }));
      const reportable = [
        ...visible.filter((entry) => !silenced(entry)).map((entry) => entry.key),
        ...questionKeys,
        ...extraKeys,
      ];
      for (const key of reportable) {
        if (isNew(key)) reported[key] = new Date(at).toISOString();
      }
      await release();
      return done(reason, at, tasks, workers, openQuestions, blockedIds, cfg.sleep?.phase, endedLinks, remote);
    };

    if (cfg.sleep?.phase === 'asleep' || cfg.sleep?.phase === 'partial') return finish('team_asleep');
    if (sleepInterrupted(cfg)) return finish('sleep_interrupted');
    if (snap.allTasksTerminal) return finish('all_tasks_finished', ...blockedKeys);
    if (blockedKeys.some(isNew)) return finish('task_blocked_after_failures', ...blockedKeys);
    if (allDeadConfirmed) return finish('worker_dead');
    for (const reason of ATTENTION_REASON_ORDER) {
      const due = reason === 'question'
        ? questionEntries.some((question) => isNew(question.key))
        : visible.some((entry) => ATTENTION_REASON[entry.kind] === reason && !silenced(entry) && isNew(entry.key));
      if (due) return finish(reason);
    }
    if (idleReady && idleKey !== null && isNew(idleKey)) return finish('team_idle', idleKey);
    if (options.timeoutMs !== undefined && at - startedAt >= options.timeoutMs) return finish('timeout');

    // A round writes only what the file does not hold yet. When the file already holds this state, this wait's waiter is in it.
    const roundState: TeamWaitState = { schema_version: WAIT_STATE_SCHEMA_VERSION, waiter, reported };
    if (
      JSON.stringify(roundState) === JSON.stringify(current)
      || (await saveWaitState(cwd, team, instanceId, token, { kind: 'hold', state: roundState }))
    ) {
      holding = true;
    } else if (isNewerWaiter((await readWaitState(cwd, team)).waiter, token, startupWaiter)) {
      // A refused write with a live newer waiter in the file: a newer wait has the team.
      return done('superseded', now(), null, [], []);
    }
    await sleep(TEAM_WAIT_POLL_MS);
  }
}
