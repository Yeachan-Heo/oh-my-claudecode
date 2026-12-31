import { tmuxExecAsync } from '../cli/tmux-utils.js';
import { isTeamFromEarlierBoot } from './host-boot.js';
import { migrateTeamConfigRevision, readRevisionedTeamConfig, readTeamConfig, saveTeamConfigAtRevision } from './monitor.js';
import { scaleUpFenceBlocks } from './scaling.js';
import { isProcessIdentityDead, observeProcessIdentity } from './team-owner-epoch.js';
import { withTeamInstanceLifecycleLock } from './team-instance.js';
import { teamListMailbox } from './team-ops.js';
import { captureTmuxServerIdentity, observeTmuxServerIdentity, providerForTeamTarget } from './tmux-session.js';
import type { TeamConfig, TeamLeaderProcess, TeamMailboxMessage, TmuxServerIdentity } from './types.js';

/** Undelivered `leader-fixed` messages a takeover lists: the newest ones. */
const TAKEOVER_MESSAGE_LIMIT = 20;
/** Leader sessions kept in `former_leaders`, newest last. */
const FORMER_LEADERS_LIMIT = 10;
/** Leading characters of the leader session id that a `--confirm` must repeat. */
const CONFIRM_PREFIX_LENGTH = 8;
/** The token of a leader that has no recorded session id. */
const UNKNOWN_LEADER_TOKEN = 'unknown';

export interface TakeoverTeamOptions {
  /** The calling session: `resolveHostBashSessionId()`. */
  sessionId: string | undefined;
  /** The caller's own tmux pane (`TMUX_PANE`), or null when it has none: a borrowed pane, or no tmux. */
  paneId: string | null;
  /** The process that runs the new leader session. Recorded as the team's `leader_process`; absent when unknown. */
  leaderProcess?: TeamLeaderProcess;
  /** The first 8 characters of the leader this takeover replaces, or `unknown` when none was recorded. */
  confirm?: string;
}

/** The state of the leader a takeover replaces. `same`: the caller already leads the team. */
export type PreviousLeaderState = 'none' | 'same' | 'dead' | 'alive' | 'unknown';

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
  /** Panes still outside the caller's window after a failed move, for `panes_moved_partially`. */
  left_panes?: string[];
  /** Undelivered `leader-fixed` messages, the newest 20 in time order. They are not marked read. */
  messages: TeamMailboxMessage[];
  /** The team was left asleep, or its server is gone: the next step is `omc team wake`. */
  wake_next: boolean;
}

function refused(reason: string, extra: Partial<TakeoverTeamResult> = {}): TakeoverTeamResult {
  return { outcome: 'refused', reason, moved_panes: [], messages: [], wake_next: false, ...extra };
}

function sameTmuxServer(actual: TmuxServerIdentity | null, expected: TmuxServerIdentity | undefined): boolean {
  return actual !== null && expected !== undefined
    && actual.socket_path === expected.socket_path
    && actual.server_pid === expected.server_pid
    && actual.process_started_at === expected.process_started_at;
}

/** `#S:#I` of the window a pane is in. Throws when tmux does not know the pane. */
async function windowOf(pane: string): Promise<string> {
  const { stdout } = await tmuxExecAsync(['display-message', '-p', '-t', pane, '#{session_name}:#{window_index}']);
  return stdout.trim();
}

/** The window of a pane, or null when the pane no longer exists. */
async function windowOfIfAlive(pane: string): Promise<string | null> {
  return windowOf(pane).catch(() => null);
}

function ownerDead(config: TeamConfig): boolean {
  return config.runtime_owner_epoch !== undefined && isProcessIdentityDead(config.runtime_owner_epoch);
}

function previousLeaderState(config: TeamConfig, sessionId: string): PreviousLeaderState {
  if (config.leader_session_id === sessionId) return 'same';
  if (config.leader_session_id === undefined && config.leader_process === undefined) return 'none';
  if (config.leader_process === undefined) return 'unknown';
  const observed = observeProcessIdentity({
    pid: config.leader_process.pid,
    process_started_at: config.leader_process.start_identity,
  });
  if (observed === 'dead') return 'dead';
  return observed === 'matching' ? 'alive' : 'unknown';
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
      const window = await windowOfIfAlive(pane);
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
  if (home === null || (await windowOfIfAlive(home)) === null) return panes;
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

/** The undelivered `leader-fixed` messages: none marked delivered, the newest 20. */
async function undeliveredLeaderMessages(teamName: string, cwd: string): Promise<TeamMailboxMessage[]> {
  const messages = await teamListMailbox(teamName, 'leader-fixed', cwd).catch((): TeamMailboxMessage[] => []);
  return messages.filter((message) => message.delivered_at === undefined).slice(-TAKEOVER_MESSAGE_LIMIT);
}

/**
 * Makes the caller the team's leader. Refused while a team change is in progress. An awake team on the caller's tmux server has its
 * worker panes moved into the caller's window. A team that sleeps, has a dead server or started on an earlier boot keeps its panes:
 * only the leader is recorded, and the next step is `omc team wake`. The whole takeover runs under the team's lifecycle lock.
 */
export async function takeoverTeam(teamName: string, cwd: string, options: TakeoverTeamOptions): Promise<TakeoverTeamResult> {
  if (!options.sessionId) return refused('no_session');
  const sessionId = options.sessionId;
  return withTeamInstanceLifecycleLock(cwd, teamName, async () => {
    const current = (await readRevisionedTeamConfig(teamName, cwd)) ?? (await migrateTeamConfigRevision(teamName, cwd));
    if (!current) return refused('team_not_found');
    return takeOverLocked(current.config, current.stateRevision, cwd, sessionId, options);
  });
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
  if (config.active_scale_down !== undefined || scaleUpFenceBlocks(config)) return refused('team_mutation_busy');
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
        wake_next: false,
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
    const window = await windowOfIfAlive(ownPane);
    if (window === null) return refused('tmux_query_failed', { previous_leader: previous });
    const moved = await movePanes(config, ownPane, window);
    movedPanes = moved.moved;
    if (moved.failed) {
      const stuck = await returnPanes(movedPanes, config.leader_pane_id);
      if (stuck.length > 0) {
        return { outcome: 'panes_moved_partially', reason: 'pane_move_failed', previous_leader: previous, moved_panes: stuck, left_panes: stuck, messages: [], wake_next: false };
      }
      return refused('pane_move_failed', { previous_leader: previous });
    }
    leaderWindow = { pane: ownPane, window };
  } else if (ownPane !== null && asleep && sameTmuxServer(await captureTmuxServerIdentity(), config.tmux_server_identity)) {
    // A sleeping team keeps its panes and windows; the caller's own window is recorded when it is on the team's server.
    const window = await windowOfIfAlive(ownPane);
    if (window !== null) leaderWindow = { pane: ownPane, window };
  }

  const former = (config.former_leaders ?? []).filter((entry) => entry.session_id !== sessionId);
  if (previousId !== null && previousId !== sessionId) former.push({ session_id: previousId, replaced_at: new Date().toISOString() });
  const next: TeamConfig = { ...config, leader_session_id: sessionId, state_revision: revision + 1 };
  if (former.length > 0) next.former_leaders = former.slice(-FORMER_LEADERS_LIMIT);
  else delete next.former_leaders;
  if (options.leaderProcess) next.leader_process = options.leaderProcess;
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
    const stuck = await returnPanes(movedPanes, config.leader_pane_id);
    if (stuck.length > 0) {
      return { outcome: 'panes_moved_partially', reason: 'state_write_failed', previous_leader: previous, moved_panes: stuck, left_panes: stuck, messages: [], wake_next: false };
    }
    if (movedPanes.length > 0) return refused('state_write_failed', { previous_leader: previous });
    throw error;
  }
  if (!saved) {
    const stuck = await returnPanes(movedPanes, config.leader_pane_id);
    if (stuck.length > 0) {
      return { outcome: 'panes_moved_partially', reason: 'state_write_failed', previous_leader: previous, moved_panes: stuck, left_panes: stuck, messages: [], wake_next: false };
    }
    return refused('state_write_failed', { previous_leader: previous });
  }

  return {
    outcome: 'taken_over',
    previous_leader: previous,
    moved_panes: movedPanes,
    messages: await undeliveredLeaderMessages(config.name, cwd),
    wake_next: recordOnly,
  };
}

/** Whether a session that a takeover replaced is the one asking. Such a session may not change the team any more. */
export async function isFormerLeaderSession(teamName: string, cwd: string, sessionId: string | undefined): Promise<boolean> {
  if (!sessionId) return false;
  const config = await readTeamConfig(teamName, cwd);
  if (!config || config.leader_session_id === sessionId) return false;
  return (config.former_leaders ?? []).some((entry) => entry.session_id === sessionId);
}

export function leaderMovedMessage(teamName: string): string {
  return `This session no longer leads team "${teamName}". Ask the user before taking it back with omc team takeover.`;
}
