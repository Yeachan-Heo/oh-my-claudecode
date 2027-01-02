import { readFile } from 'node:fs/promises';
import { tmuxExecAsync } from '../cli/tmux-utils.js';
import { createSwallowedErrorLogger } from '../lib/swallowed-error.js';
import { appendTeamEvent } from './events.js';
import { isTeamFromEarlierBoot } from './host-boot.js';
import {
  FORMER_LEADERS_LIMIT,
  migrateTeamConfigRevision,
  readRevisionedTeamConfig,
  readTeamConfig,
  saveTeamConfigAtRevision,
} from './monitor.js';
import { scaleFenceBlocksTeamMutations } from './scaling.js';
import { currentLeaderProcess, observeTeamLeader } from './team-leader.js';
import { isProcessIdentityDead } from './team-owner-epoch.js';
import { withTeamInstanceLifecycleLock } from './team-instance.js';
import { teamListMailbox } from './team-ops.js';
import { absPath, TeamPaths } from './state-paths.js';
import {
  captureTmuxServerIdentity,
  observeTmuxServerIdentity,
  providerForTeamTarget,
  workerPaneBelongsToOwnedProviderTarget,
} from './tmux-session.js';
import type { TeamConfig, TeamMailboxMessage, TmuxServerIdentity } from './types.js';

/** Undelivered `leader-fixed` messages a takeover lists: the newest ones. */
const TAKEOVER_MESSAGE_LIMIT = 20;
/** Leading characters of the leader session id that a `--confirm` must repeat. */
const CONFIRM_PREFIX_LENGTH = 8;
/** The token of a leader that has no recorded session id. */
const UNKNOWN_LEADER_TOKEN = 'unknown';
const logEventFailure = createSwallowedErrorLogger('team.team-takeover takeoverTeam appendTeamEvent failed');

export interface TakeoverTeamOptions {
  /** The calling session: `resolveHostBashSessionId()`. */
  sessionId: string | undefined;
  /** The caller's own tmux pane (`TMUX_PANE`), or null when it has none: a borrowed pane, or no tmux. */
  paneId: string | null;
  /** The first 8 characters of the leader this takeover replaces, or `unknown` when none was recorded. */
  confirm?: string;
}

/** The state of the leader a takeover replaces. `same`: the caller already leads the team. */
export type PreviousLeaderState = 'none' | 'same' | 'dead' | 'alive' | 'unknown';

/** The step the user takes after a takeover that only recorded the leader. */
export type TakeoverNextStep = 'wake' | 'takeover_from_team_server' | 'check_tmux_server';

export interface TakeoverTeamResult {
  outcome: 'taken_over' | 'confirm_required' | 'panes_moved_partially' | 'refused';
  /** Why the takeover stopped. Set for every outcome except `taken_over`. */
  reason?: string;
  previous_leader?: { session_id: string | null; state: PreviousLeaderState };
  /** The token a `--confirm` must repeat, for `confirm_required`. */
  confirm_token?: string;
  /** The tmux server socket and session the team runs in, for `tmux_server_mismatch`. */
  attach_to?: { socket_path: string; session: string };
  /** Worker panes that now sit in the caller's window. */
  moved_panes: string[];
  /** Worker panes still outside the caller's window, for `panes_moved_partially`. Disjoint from `moved_panes`. */
  left_panes?: string[];
  /** Undelivered `leader-fixed` messages, the newest 20 in time order. They are not marked read. */
  messages: TeamMailboxMessage[];
  /**
   * What to do next after a takeover that recorded the leader without moving panes: `wake` when the team can wake (wake moves a team whose
   * tmux server is gone, that started on an earlier boot or that has a helper's earlier cleanup pending), `check_tmux_server` when the
   * state of its tmux server cannot be read, `takeover_from_team_server` when it sleeps and its old leader pane is gone. Null when nothing
   * is needed next.
   */
  next_step: TakeoverNextStep | null;
  /** The window (or detached session) where the old leader's pane is now, also after that pane was moved, when the team made it and it is still open. Never closed by the takeover. */
  former_window_kept?: string;
}

type PreviousLeader = NonNullable<TakeoverTeamResult['previous_leader']>;

function refused(reason: string, extra: Partial<TakeoverTeamResult> = {}): TakeoverTeamResult {
  return { outcome: 'refused', reason, moved_panes: [], messages: [], next_step: null, ...extra };
}

function sameTmuxServer(actual: TmuxServerIdentity | null, expected: TmuxServerIdentity | undefined): boolean {
  return actual !== null && expected !== undefined
    && actual.socket_path === expected.socket_path
    && actual.server_pid === expected.server_pid
    && actual.process_started_at === expected.process_started_at;
}

/**
 * `#S:#I` of the window a pane is in, or null when the pane is gone. tmux answers a pane it does not know with empty fields and
 * exit 0, so the pane id echoed back must be the one asked for.
 */
async function paneWindow(pane: string): Promise<string | null> {
  try {
    const { stdout } = await tmuxExecAsync(['display-message', '-p', '-t', pane, '#{pane_id}\t#{session_name}:#{window_index}']);
    const [id = '', window = ''] = (stdout.split('\n')[0] ?? '').split('\t');
    return id === pane && window !== '' ? window : null;
  } catch {
    return null;
  }
}

function ownerDead(config: TeamConfig): boolean {
  return config.runtime_owner_epoch !== undefined && isProcessIdentityDead(config.runtime_owner_epoch);
}

function previousLeaderState(config: TeamConfig, sessionId: string): PreviousLeaderState {
  if (config.leader_session_id === sessionId) return 'same';
  if (config.leader_session_id === undefined && config.leader_process === undefined) return 'none';
  return observeTeamLeader(config);
}

/**
 * Moves the worker panes that are outside the caller's window into it: the first beside the caller's pane, each next one below the
 * previous one, the layout tiled after each. A pane already in the window is skipped, so an interrupted takeover can be repeated.
 */
async function movePanes(config: TeamConfig, ownPane: string, targetWindow: string): Promise<{ moved: string[]; failed: boolean }> {
  const moved: string[] = [];
  let anchor = ownPane;
  try {
    for (const worker of config.workers) {
      const pane = worker.pane_id;
      if (!pane || pane === ownPane) continue;
      const window = await paneWindow(pane);
      if (window === null || window === targetWindow) continue;
      await tmuxExecAsync(['join-pane', '-d', moved.length === 0 ? '-h' : '-v', '-s', pane, '-t', anchor]);
      moved.push(pane);
      anchor = pane;
      await tmuxExecAsync(['select-layout', '-t', ownPane, 'tiled']);
    }
    return { moved, failed: false };
  } catch {
    return { moved, failed: true };
  }
}

/** Sends the moved panes back beside the team's old leader pane. Returns the panes that did not get back. */
async function returnPanes(panes: string[], home: string | null): Promise<string[]> {
  if (panes.length === 0) return [];
  if (home === null || (await paneWindow(home)) === null) return panes;
  const stuck: string[] = [];
  for (const pane of panes) {
    try {
      await tmuxExecAsync(['join-pane', '-d', '-h', '-s', pane, '-t', home]);
    } catch {
      stuck.push(pane);
    }
  }
  return stuck;
}

/** Sends the moved panes back. Returns the partial result when some stayed in the caller's window, otherwise null. */
async function rollBackPanes(
  config: TeamConfig,
  moved: string[],
  callerWindow: string,
  previous: PreviousLeader,
  reason: string,
): Promise<TakeoverTeamResult | null> {
  const stuck = await returnPanes(moved, config.leader_pane_id);
  return stuck.length > 0 ? partialMove(config, callerWindow, previous, reason) : null;
}

/**
 * The result when moved panes could not all go back. `moved_panes` are the worker panes now in the caller's window, `left_panes`
 * the ones still outside it. A worker pane that is gone is in neither list.
 */
async function partialMove(config: TeamConfig, callerWindow: string, previous: PreviousLeader, reason: string): Promise<TakeoverTeamResult> {
  const inWindow: string[] = [];
  const outside: string[] = [];
  for (const worker of config.workers) {
    if (!worker.pane_id) continue;
    const window = await paneWindow(worker.pane_id);
    if (window === callerWindow) inWindow.push(worker.pane_id);
    else if (window !== null) outside.push(worker.pane_id);
  }
  return {
    outcome: 'panes_moved_partially',
    reason,
    previous_leader: previous,
    moved_panes: inWindow,
    left_panes: outside,
    messages: [],
    next_step: null,
  };
}

/**
 * The window the old leader's pane is in now, when that window is not the caller's: a takeover leaves the old leader's pane where it is, so
 * the window is the one the user may still have open. Only a window or detached session the team made counts: a split-pane team's window
 * belongs to the user. A pane that is gone names nothing, even when another pane is still in its old window. A pane list that cannot be
 * read counts the team's window as open. Nothing is closed here; the user closes the named window by hand.
 */
async function formerWindowOpen(config: TeamConfig, leaderWindow: string): Promise<string | null> {
  const target = config.tmux_session;
  if (!target || target === leaderWindow) return null;
  if (config.tmux_window_owned !== true && target.includes(':')) return null;
  if (!config.leader_pane_id) return null;
  const panes = await tmuxExecAsync(['list-panes', '-a', '-F', '#{pane_id}\t#{session_name}:#{window_index}'])
    .then(({ stdout }) => stdout.split('\n').filter(Boolean))
    .catch(() => null);
  if (panes === null) return target;
  const row = panes.map((line) => line.split('\t')).find(([pane]) => pane === config.leader_pane_id);
  const window = row?.[1] ?? '';
  return window !== '' && window !== leaderWindow ? window : null;
}

/**
 * The step after a takeover that recorded the leader without moving panes. It makes the checks `omc team wake` makes, so the advice
 * matches what wake would refuse.
 */
async function nextStepAfter(
  config: TeamConfig,
  serverState: 'matching' | 'dead' | 'unknown',
  fromTeamServer: boolean,
): Promise<TakeoverNextStep> {
  // wake moves a team whose server is gone, that started on an earlier boot or that has a helper's earlier cleanup pending.
  if (serverState === 'dead' || isTeamFromEarlierBoot(config)) return 'wake';
  if (config.workers.some((worker) => worker.parked?.cleanup_pending)) return 'wake';
  // wake refuses an unobservable server only when a server identity is recorded.
  if (serverState === 'unknown' && config.tmux_server_identity) return 'check_tmux_server';
  if (fromTeamServer || serverState === 'unknown') return 'wake';
  const identity = config.tmux_server_identity;
  const leaderAlive = identity !== undefined && config.leader_pane_id !== null && (await workerPaneBelongsToOwnedProviderTarget({
    provider: 'tmux',
    providerTarget: config.tmux_session,
    paneId: config.leader_pane_id,
    tmuxServerIdentity: identity,
  }));
  return leaderAlive ? 'wake' : 'takeover_from_team_server';
}

/** The undelivered `leader-fixed` messages: none marked delivered, the newest 20. */
async function undeliveredLeaderMessages(teamName: string, cwd: string): Promise<TeamMailboxMessage[]> {
  const messages = await teamListMailbox(teamName, 'leader-fixed', cwd).catch((): TeamMailboxMessage[] => []);
  return messages.filter((message) => message.delivered_at === undefined).slice(-TAKEOVER_MESSAGE_LIMIT);
}

/**
 * Makes the caller the team's leader. Refused while a team change is in progress. An awake team on the caller's tmux server has its
 * worker panes moved into the caller's window. A team that sleeps, has a dead server or started on an earlier boot keeps its panes:
 * only the leader is recorded, and `next_step` names what to do next. The whole takeover runs under the team's lifecycle lock.
 */
export async function takeoverTeam(teamName: string, cwd: string, options: TakeoverTeamOptions): Promise<TakeoverTeamResult> {
  if (!options.sessionId) return refused('no_session');
  const sessionId = options.sessionId;
  const result = await withTeamInstanceLifecycleLock(cwd, teamName, async () => {
    const current = (await readRevisionedTeamConfig(teamName, cwd)) ?? (await migrateTeamConfigRevision(teamName, cwd));
    if (!current) return refused('team_not_found');
    return takeOverLocked(current.config, current.stateRevision, cwd, sessionId, options);
  });
  // The event is recorded after the lock is released, for a takeover that saved a new leader. A caller that already led the team
  // replaced no leader, so it records nothing. A failed write is only logged.
  if (result.outcome === 'taken_over' && result.previous_leader && result.previous_leader.state !== 'same') {
    await appendTeamEvent(teamName, {
      type: 'team_takeover',
      worker: 'leader-fixed',
      reason: `previous_leader:${result.previous_leader.state}`,
    }, cwd).catch(logEventFailure);
  }
  return result;
}

async function takeOverLocked(
  config: TeamConfig,
  revision: number,
  cwd: string,
  sessionId: string,
  options: TakeoverTeamOptions,
): Promise<TakeoverTeamResult> {
  // Refusals that change nothing.
  if (config.lifecycle_state === 'shutting_down') return refused('team_mutation_busy');
  if ((config.lifecycle_state ?? 'active') !== 'active') return refused('team_not_active');
  if (scaleFenceBlocksTeamMutations(config)) return refused('team_mutation_busy');
  if (config.active_recovery !== undefined && !ownerDead(config)) return refused('team_mutation_busy');
  if (config.sleep && (config.sleep.phase === 'stopping' || config.sleep.phase === 'waking') && !isProcessIdentityDead(config.sleep.owner)) {
    return refused('team_mutation_busy');
  }
  if (providerForTeamTarget(config.tmux_session, config.leader_pane_id) !== 'tmux') return refused('unsupported_multiplexer');

  // Panes move only while the team is awake on a live server and from this boot; otherwise only the record changes.
  const asleep = config.sleep?.phase === 'asleep';
  const serverState = config.tmux_server_identity
    ? await observeTmuxServerIdentity(config.tmux_server_identity)
    : 'unknown';
  const recordOnly = asleep || serverState === 'dead' || isTeamFromEarlierBoot(config);
  const ownPane = options.paneId;
  if (ownPane === null && !recordOnly) return refused('no_tmux_pane');
  // A worker's pane cannot also be the leader's: the team would lose the pane it is cleaned up by. A pane id names a pane only on its
  // own server, so a worker pane id that is the caller's on another server is not this refusal.
  if (ownPane !== null && config.workers.some((worker) => worker.pane_id === ownPane)
    && sameTmuxServer(await captureTmuxServerIdentity(), config.tmux_server_identity)) return refused('caller_pane_is_worker');

  // The leader being replaced: a live or unknown one needs a confirmation that names it.
  const state = previousLeaderState(config, sessionId);
  const previousId = config.leader_session_id ?? null;
  const previous = { session_id: previousId, state };
  if (state === 'alive' || state === 'unknown') {
    const token = previousId === null ? UNKNOWN_LEADER_TOKEN : previousId.slice(0, CONFIRM_PREFIX_LENGTH);
    if (options.confirm !== token) {
      return {
        outcome: 'confirm_required',
        reason: 'leader_confirmation_required',
        previous_leader: previous,
        confirm_token: token,
        moved_panes: [],
        messages: [],
        next_step: null,
      };
    }
  }

  // The caller's window: the panes of the team join it, or the record names it.
  let leaderWindow: { pane: string; window: string } | null = null;
  let movedPanes: string[] = [];
  if (ownPane !== null && !recordOnly) {
    // The panes move on the caller's own server, so it must be the team's server.
    const actual = await captureTmuxServerIdentity();
    if (!sameTmuxServer(actual, config.tmux_server_identity)) {
      const identity = config.tmux_server_identity;
      return refused('tmux_server_mismatch', {
        attach_to: identity ? { socket_path: identity.socket_path, session: config.tmux_session.split(':')[0] ?? config.tmux_session } : undefined,
      });
    }
    const window = await paneWindow(ownPane);
    if (window === null) return refused('tmux_query_failed', { previous_leader: previous });
    const moved = await movePanes(config, ownPane, window);
    movedPanes = moved.moved;
    if (moved.failed) {
      const partial = await rollBackPanes(config, movedPanes, window, previous, 'pane_move_failed');
      if (partial) return partial;
      return refused('pane_move_failed', { previous_leader: previous });
    }
    leaderWindow = { pane: ownPane, window };
  } else if (ownPane !== null && asleep && sameTmuxServer(await captureTmuxServerIdentity(), config.tmux_server_identity)) {
    // A sleeping team keeps its panes and windows; the caller's own window is recorded when it is on the team's server.
    const window = await paneWindow(ownPane);
    if (window !== null) leaderWindow = { pane: ownPane, window };
  }

  const former = (config.former_leaders ?? []).filter((entry) => entry.session_id !== sessionId);
  if (previousId !== null && previousId !== sessionId) former.push({ session_id: previousId, replaced_at: new Date().toISOString() });
  const next: TeamConfig = { ...config, leader_session_id: sessionId, state_revision: revision + 1 };
  if (former.length > 0) next.former_leaders = former.slice(-FORMER_LEADERS_LIMIT);
  else delete next.former_leaders;
  // The new session's process; a read that fails drops the old record, so it never names another process.
  const leaderProcess = currentLeaderProcess();
  if (leaderProcess) next.leader_process = leaderProcess;
  else delete next.leader_process;
  if (leaderWindow !== null) {
    next.leader_pane_id = leaderWindow.pane;
    next.tmux_session = leaderWindow.window;
    next.tmux_window_owned = false;
  }

  let saved: boolean;
  try {
    saved = await saveTeamConfigAtRevision(next, revision, cwd, undefined, { leaderTakeover: { from: config.leader_session_id } });
  } catch (error) {
    const partial = leaderWindow ? await rollBackPanes(config, movedPanes, leaderWindow.window, previous, 'state_write_failed') : null;
    if (partial) return partial;
    if (movedPanes.length > 0) return refused('state_write_failed', { previous_leader: previous });
    throw error;
  }
  if (!saved) {
    const partial = leaderWindow ? await rollBackPanes(config, movedPanes, leaderWindow.window, previous, 'state_write_failed') : null;
    if (partial) return partial;
    return refused('state_write_failed', { previous_leader: previous });
  }

  // The old leader's window is never closed: the result names it while it stays open.
  const formerWindow = leaderWindow !== null ? await formerWindowOpen(config, leaderWindow.window) : null;

  return {
    outcome: 'taken_over',
    previous_leader: previous,
    moved_panes: movedPanes,
    messages: await undeliveredLeaderMessages(config.name, cwd),
    next_step: recordOnly ? await nextStepAfter(config, serverState, leaderWindow !== null) : null,
    ...(formerWindow ? { former_window_kept: formerWindow } : {}),
  };
}

type LeaderRecord = { leader_session_id?: unknown; former_leaders?: unknown };

/**
 * The leader record a session gate judges by: the strict read, tried twice; when both fail, config.json as written, without validation.
 * Null when the team has no config, or when config.json cannot be read or parsed at all.
 */
async function leaderRecord(teamName: string, cwd: string): Promise<LeaderRecord | null> {
  let strict = await readTeamConfig(teamName, cwd).catch(() => undefined);
  if (strict === undefined) strict = await readTeamConfig(teamName, cwd).catch(() => undefined);
  if (strict !== undefined) return strict;
  try {
    const parsed: unknown = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(teamName)), 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? parsed as LeaderRecord : null;
  } catch {
    return null;
  }
}

/** Whether a session that a takeover replaced is the one asking. Such a session may not change the team any more. */
export async function isFormerLeaderSession(teamName: string, cwd: string, sessionId: string | undefined): Promise<boolean> {
  if (!sessionId) return false;
  // No record can be read at all: nothing shows a former leader, so the gate does not refuse the session.
  const record = await leaderRecord(teamName, cwd);
  if (record === null || record.leader_session_id === sessionId) return false;
  return Array.isArray(record.former_leaders)
    && record.former_leaders.some((entry: unknown) => typeof entry === 'object' && entry !== null
      && (entry as { session_id?: unknown }).session_id === sessionId);
}

export function leaderMovedMessage(teamName: string): string {
  return `This session no longer leads team "${teamName}". Ask the user before taking it back with omc team takeover.`;
}
