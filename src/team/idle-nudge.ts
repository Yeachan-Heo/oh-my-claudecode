/**
 * Idle Pane Nudge for Team MCP Wait
 *
 * Detects idle teammate panes during omc_run_team_wait polling and sends
 * tmux send-keys continuation nudges. Only nudges worker panes (never the
 * leader) in the current team session.
 *
 * Idle = classifyPane reads the pane as idle (a prompt is drawn, and no trust
 * dialog, active task or startup status line is on screen), and the pane also
 * looks ready the way the checks that send keys read it.
 *
 * A worker with an open question to the leader is waiting for the answer, so it is not nudged.
 *
 * @see https://github.com/anthropics/oh-my-claudecode/issues/1047
 */

import {
  classifyPane,
  observePane,
  paneHasActiveTask,
  paneHasChoiceDialog,
  paneLooksReady,
} from './pane-readiness.js';
import type { CliAgentType } from './model-contract.js';
import { reconcileWithPane, type ProviderStateRecord } from './provider-state.js';
import {
  captureOwnedTeamPane,
  type WorkerPaneOwnership,
  providerForTeamTarget,
} from './tmux-session.js';
import {
  isValidTeamInstanceId,
  isValidTmuxServerIdentity,
  type TeamInstanceId,
  type TmuxServerIdentity,
} from './types.js';
import type { WorkerProviderLiveness } from './worker-provider-liveness.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface NudgeConfig {
  /** Milliseconds a pane must be idle before the first nudge (default: 30000) */
  delayMs: number;
  /** Maximum number of nudges per pane per wait call (default: 3) */
  maxCount: number;
  /** Text sent to the pane as a nudge (default below) */
  message: string;
}

export interface NudgeAuthority {
  /** Original durable team incarnation from the job record. */
  instanceId: TeamInstanceId;
  /** Exact persisted provider/session target from the team config. */
  sessionName: string;
  /** Tmux server incarnation captured when the team was created. */
  tmuxServerIdentity?: TmuxServerIdentity;
  /** Provider inferred from the persisted target when omitted. */
  provider?: 'tmux' | 'cmux' | 'herdr';
  /**
   * Return the exact provider ownership for one persisted worker pane.
   * Missing ownership is never replaced with ambient pane capture.
   */
  getPaneOwnership: (paneId: string) => WorkerPaneOwnership | undefined;
  /**
   * Provider of one persisted worker pane. Without it the pane is read with the
   * shared prompt and busy patterns and every provider's trust dialogs, so a
   * provider's own prompt, such as Cursor's arrow, is not read as idle.
   */
  getWorkerProvider?: (paneId: string) => CliAgentType | undefined;
  /**
   * Provider liveness for one persisted worker pane. A `dead` provider leaves
   * a shell prompt that reads as idle, so it is never nudged.
   */
  getProviderLiveness: (paneId: string) => Promise<WorkerProviderLiveness>;
  /**
   * Provider state of one persisted worker pane, as the provider reported it for
   * this launch attempt. Without it, or when it yields null, nudging follows the screen alone.
   */
  getProviderState?: (paneId: string) => Promise<ProviderStateRecord | null>;
  /**
   * Whether the worker in one persisted worker pane has an open question to the leader.
   * Such a worker is waiting for the answer, so it is not nudged. Absent means not waiting.
   */
  isWaitingForLeader?: (paneId: string) => Promise<boolean>;
  /**
   * Perform final authority validation and transport while holding the
   * original instance lifecycle lock. Returning false means no delivery was
   * proven and must not increment counters.
   */
  executeNudge: (paneId: string, message: string) => Promise<boolean>;
}

export const DEFAULT_NUDGE_CONFIG: NudgeConfig = {
  delayMs: 30_000,
  maxCount: 3,
  message: 'Continue working on your assigned task and report concrete progress (not ACK-only).',
};

// ---------------------------------------------------------------------------
// Pane capture + idle detection
// ---------------------------------------------------------------------------

/** Capture the last 80 lines of a team pane. Returns '' on error. */
export async function capturePane(ownership: WorkerPaneOwnership): Promise<string> {
  try {
    return await captureOwnedTeamPane(ownership);
  } catch {
    return '';
  }
}

/**
 * A pane is idle when it shows a prompt and nothing else claims it: no trust
 * dialog, no active task and no startup status line. A nudge types into the
 * pane, so it also needs the pane to look ready the way the checks that send
 * keys have always read it: a draft that mentions "loading" stays untouched.
 * The provider's own screen patterns are used when it is known.
 */
export async function isPaneIdle(
  ownership: WorkerPaneOwnership,
  provider?: CliAgentType,
): Promise<boolean> {
  return isCapturedPaneIdle(await capturePane(ownership), provider);
}

function isCapturedPaneIdle(captured: string, provider: CliAgentType | undefined): boolean {
  if (!captured) return false;
  return (
    classifyPane(observePane(captured, provider)).kind === 'idle' &&
    paneLooksReady(captured, provider) &&
    !paneHasActiveTask(captured, provider)
  );
}

/** Reads the provider state for a pane. A read that throws counts as no state. */
export async function readNudgeProviderState(
  authority: Pick<NudgeAuthority, 'getProviderState'>,
  paneId: string,
): Promise<ProviderStateRecord | null> {
  try {
    return (await authority.getProviderState?.(paneId)) ?? null;
  } catch {
    return null;
  }
}

/** Reads whether a pane's worker is waiting for the leader. A read that throws counts as not waiting. */
export async function readWaitingForLeader(
  authority: Pick<NudgeAuthority, 'isWaitingForLeader'>,
  paneId: string,
): Promise<boolean> {
  try {
    return (await authority.isWaitingForLeader?.(paneId)) === true;
  } catch {
    return false;
  }
}

/**
 * Whether the provider state holds a nudge back against one capture of its pane.
 * A working or waiting provider is in a turn or on a question, and a usage-limit
 * failure is not answered by a nudge. Any other state, or none, leaves the screen to decide.
 */
export function nudgeHeldByProviderState(
  state: ProviderStateRecord | null,
  captured: string,
  provider: CliAgentType | undefined,
  nowMs: number,
): boolean {
  if (state === null) return false;
  const signals = observePane(captured, provider);
  const reconciled = reconcileWithPane(state, {
    busy: signals.busy,
    idle: classifyPane(signals).kind === 'idle',
    choiceOpen: paneHasChoiceDialog(captured, provider),
  }, nowMs);
  if (reconciled === null) return false;
  return reconciled.state === 'working'
    || reconciled.state === 'waiting'
    || (reconciled.state === 'failed' && reconciled.reason === 'usage_limit_exceeded');
}

/**
 * Idle and not held back by provider state. The pane is captured once, and the
 * provider state, when there is one, is reconciled against that same capture.
 */
async function isPaneTakingNudge(
  paneId: string,
  ownership: WorkerPaneOwnership,
  authority: NudgeAuthority,
  nowMs: number,
): Promise<boolean> {
  const provider = authority.getWorkerProvider?.(paneId);
  const captured = await capturePane(ownership);
  if (!isCapturedPaneIdle(captured, provider)) return false;
  const state = await readNudgeProviderState(authority, paneId);
  return !nudgeHeldByProviderState(state, captured, provider, nowMs);
}

// ---------------------------------------------------------------------------
// NudgeTracker
// ---------------------------------------------------------------------------

interface PaneNudgeState {
  nudgeCount: number;
  firstIdleAt: number | null;
  lastNudgeAt: number | null;
}

export class NudgeTracker {
  private readonly config: NudgeConfig;
  private readonly states = new Map<string, PaneNudgeState>();
  /** Minimum interval between idle-detection scans (ms). */
  private readonly scanIntervalMs = 5_000;
  private lastScanAt = 0;

  constructor(config?: Partial<NudgeConfig>) {
    this.config = { ...DEFAULT_NUDGE_CONFIG, ...config };
  }

  /**
   * Check worker panes for idle state and nudge when appropriate.
   * Returns pane IDs that were nudged in this call.
   *
   * @param paneIds   - Worker pane IDs from the job's panes file
   * @param leaderPaneId - Leader pane ID (never nudged)
   * @param authority   - Original instance and exact persisted provider target
   */
  async checkAndNudge(
    paneIds: string[],
    leaderPaneId: string | undefined,
    authority: NudgeAuthority,
  ): Promise<string[]> {
    if (!authority || typeof authority !== 'object') return [];
    const sessionName = typeof authority.sessionName === 'string' ? authority.sessionName : '';
    const provider = authority.provider
      ?? providerForTeamTarget(sessionName);
    if (!Array.isArray(paneIds)
      || (provider !== 'tmux' && provider !== 'cmux' && provider !== 'herdr')
      || sessionName.length === 0
      || !isValidTeamInstanceId(authority.instanceId)
      || sessionName.trim() !== sessionName
      || (authority.provider !== undefined && authority.provider !== provider)
      || typeof authority.getPaneOwnership !== 'function'
      || typeof authority.getProviderLiveness !== 'function'
      || typeof authority.executeNudge !== 'function'
      || (provider === 'tmux'
        && (!authority.tmuxServerIdentity || !isValidTmuxServerIdentity(authority.tmuxServerIdentity)))
      || ((provider === 'cmux' || provider === 'herdr') && authority.tmuxServerIdentity !== undefined)) {
      return [];
    }
    const now = Date.now();

    // Throttle: skip if last scan was too recent
    if (now - this.lastScanAt < this.scanIntervalMs) return [];
    this.lastScanAt = now;

    const nudged: string[] = [];

    for (const paneId of paneIds) {
      // Never nudge the leader pane
      if (paneId === leaderPaneId) continue;

      let state = this.states.get(paneId);
      if (!state) {
        state = { nudgeCount: 0, firstIdleAt: null, lastNudgeAt: null };
        this.states.set(paneId, state);
      }

      // Max nudges reached for this pane — skip
      if (state.nudgeCount >= this.config.maxCount) continue;

      let ownership: WorkerPaneOwnership | undefined;
      try {
        ownership = authority.getPaneOwnership(paneId);
      } catch {
        continue;
      }
      if (!ownership
        || ownership.paneId !== paneId
        || ownership.provider !== provider
        || ownership.providerTarget !== sessionName
        || (provider === 'tmux'
          && (!authority.tmuxServerIdentity
            || !ownership.tmuxServerIdentity
            || ownership.tmuxServerIdentity.socket_path !== authority.tmuxServerIdentity.socket_path
            || ownership.tmuxServerIdentity.server_pid !== authority.tmuxServerIdentity.server_pid
            || ownership.tmuxServerIdentity.process_started_at !== authority.tmuxServerIdentity.process_started_at))
        || ((provider === 'cmux' || provider === 'herdr') && ownership.tmuxServerIdentity !== undefined)) {
        continue;
      }

      const idle = (await authority.getProviderLiveness(paneId)) !== 'dead'
        && await isPaneTakingNudge(paneId, ownership, authority, now);

      if (!idle) {
        // Pane is active — reset idle tracking
        state.firstIdleAt = null;
        continue;
      }

      // Idle, but waiting for the leader to answer a question: not a nudge target
      if (await readWaitingForLeader(authority, paneId)) {
        state.firstIdleAt = null;
        continue;
      }

      // Record when we first detected idle
      if (state.firstIdleAt === null) {
        state.firstIdleAt = now;
      }

      // Has the pane been idle long enough?
      if (now - state.firstIdleAt < this.config.delayMs) continue;

      // Send the nudge
      let ok = false;
      try {
        ok = await authority.executeNudge(paneId, this.config.message);
      } catch {
        ok = false;
      }
      if (ok) {
        state.nudgeCount++;
        state.lastNudgeAt = now;
        // Reset idle timer so the next nudge waits another full delay
        state.firstIdleAt = null;
        nudged.push(paneId);
      }
    }

    return nudged;
  }

  /** Summary of nudge activity per pane. */
  getSummary(): Record<string, { nudgeCount: number; lastNudgeAt: number | null }> {
    const out: Record<string, { nudgeCount: number; lastNudgeAt: number | null }> = {};
    for (const [paneId, state] of this.states) {
      if (state.nudgeCount > 0) {
        out[paneId] = { nudgeCount: state.nudgeCount, lastNudgeAt: state.lastNudgeAt };
      }
    }
    return out;
  }

  /** Total nudges sent across all panes. */
  get totalNudges(): number {
    let total = 0;
    for (const state of this.states.values()) {
      total += state.nudgeCount;
    }
    return total;
  }
}
