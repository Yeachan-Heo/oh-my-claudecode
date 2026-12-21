/**
 * The operate loop: send the goal once, then observe the pane, classify it, repair what is stuck and, when the
 * session says it is done, let the finalize gate decide. Every repair is counted against a budget per class and
 * in total. A send that the pane did not take is not counted.
 */
import { createHash } from 'node:crypto';
import { isDaemonRunning } from '../features/rate-limit-wait/daemon.js';
import {
  analyzePaneContent,
  capturePaneContent,
  isPaneAlive,
  sendResumeSequence,
  sendToPaneOutcome,
} from '../features/rate-limit-wait/tmux-detector.js';
import { classifyPane, observePane } from '../team/pane-readiness.js';
import { classify, type PaneClass, type PaneObservation } from './classify.js';
import { readOperateState, saveOperateState, type OperateState, type OperateStatus } from './state.js';
import { panePid, respawnPane, verifySessionLink, type SessionLink } from './session-link.js';
import { buildRestartReceipt, writeRestartReceipt } from './receipt.js';
import { readTranscriptSnapshot } from './transcript.js';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { evaluateFinalize } from '../../scripts/lib/finalize-verdict.mjs';

export const DEFAULT_POLL_MS = 30_000;

/**
 * Fixed repair texts. They carry no mode keyword: the pane receives them as a prompt, and the keyword detector
 * would otherwise activate a mode from them.
 */
export const REPAIR_PROMPTS = {
  stalled: 'Continue the goal from where you stopped. Check what is left and finish it.',
  api_error: 'The last request failed. Retry the step you were on, then continue the goal.',
  context_full: 'The context is nearly full. Run /compact, then continue the goal.',
  pane_dead: 'The session was restarted. Continue the goal from where it stopped.',
} as const;

export interface FinalizeConfig {
  commands?: unknown[];
  requirePr?: boolean;
  requireReview?: boolean;
}

interface FinalizeVerdict {
  verdict: 'COMPLETE' | 'BLOCKED' | 'OWNER_CONFIRMATION_REQUIRED' | 'NOT_CONFIGURED';
  reasons: string[];
  missing: string[];
}

export interface OperateClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realClock: OperateClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

export interface RunOperateOptions {
  cwd: string;
  omcRoot: string;
  /** The `finalize` section of the project config, or null when there is none. */
  finalizeConfig: FinalizeConfig | null;
  clock?: OperateClock;
  pollMs?: number;
}

/** A prompt on one line: pane input is typed line by line. */
function singleLine(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, ' ').trim();
}

export function startPrompt(goal: string): string {
  return singleLine(`Goal: ${goal}. Work on it until it is done, then say so.`);
}

export function finalizeRepairPrompt(missing: string[], reasons: string[]): string {
  const detail = missing.length > 0
    ? `Missing finalize receipts: ${missing.join(', ')}.`
    : `Not verified yet: ${reasons.join('; ')}.`;
  return singleLine(`The goal is not verified yet. ${detail} Run the missing checks with omc finalize run, fix what fails, then continue the goal.`);
}

function linkOf(state: OperateState): SessionLink {
  return {
    paneId: state.paneId,
    panePid: state.panePid,
    sessionId: state.sessionId,
    transcriptPath: state.transcriptPath,
  };
}

/** One observation of the pane. Updates the change timers kept in the state. */
function observe(state: OperateState, now: number): PaneObservation {
  const alive = isPaneAlive(state.paneId);
  const content = alive ? capturePaneContent(state.paneId, 40) : '';

  const contentHash = createHash('sha256').update(content).digest('hex');
  if (state.watch.contentHash !== contentHash) {
    state.watch.contentHash = contentHash;
    state.watch.contentSince = now;
  }
  const snapshot = readTranscriptSnapshot(state.transcriptPath);
  const transcriptKey = snapshot ? `${snapshot.size}:${snapshot.mtimeMs}` : null;
  if (state.watch.transcriptKey !== transcriptKey) {
    state.watch.transcriptKey = transcriptKey;
    state.watch.transcriptSince = now;
  }

  return {
    paneAlive: alive,
    content,
    state: classifyPane(observePane(content, 'claude')),
    analysis: analyzePaneContent(content),
    paneUnchangedMs: now - state.watch.contentSince,
    transcriptUnchangedMs: snapshot ? now - state.watch.transcriptSince : null,
    lastEntry: snapshot?.lastEntry ?? 'none',
  };
}

/**
 * Runs the loop until a terminal status, a status that waits for the owner, or the end of the observation window.
 * Persists the state after every step. Resuming a state that has its start prompt sent does not send it again.
 */
export async function runOperate(initial: OperateState, options: RunOperateOptions): Promise<OperateState> {
  const clock = options.clock ?? realClock;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const state = initial;

  const finish = (status: OperateStatus, reason: string | null = null): OperateState => {
    state.status = status;
    state.reason = reason;
    saveOperateState(options.omcRoot, state);
    return state;
  };

  state.status = 'running';
  state.reason = null;

  if (!state.promptSent) {
    const check = verifySessionLink(options.omcRoot, linkOf(state));
    if (!check.ok) return finish('blocked', check.reason);
    const outcome = sendToPaneOutcome(state.paneId, startPrompt(state.goal));
    state.lastSend = outcome;
    state.promptSent = outcome !== 'not_attempted';
    if (outcome !== 'delivered') return finish('blocked', `the start prompt was ${outcome}`);
  }

  for (;;) {
    if (state.stopRequested || readOperateState(options.omcRoot, state.id)?.stopRequested) {
      return finish('stopped', 'stop requested');
    }
    if (state.iteration >= state.maxIterations) {
      return finish('window_closed', 'the observation window ended without a completion signal; resume to continue');
    }
    state.iteration += 1;

    const previous = state.lastClass;
    const cls: PaneClass = classify(observe(state, clock.now()));
    state.lastClass = cls;
    saveOperateState(options.omcRoot, state);

    if (cls === 'working') {
      await clock.sleep(pollMs);
      continue;
    }

    if (cls === 'rate_limited') {
      const check = verifySessionLink(options.omcRoot, linkOf(state));
      if (!check.ok) return finish('blocked', check.reason);
      // The rate-limit daemon of `omc wait` resumes panes it finds blocked. Without it, the loop resumes once per limit screen.
      if (isDaemonRunning()) {
        state.resumedBy = 'daemon';
      } else if (previous !== 'rate_limited') {
        sendResumeSequence(state.paneId);
        state.resumedBy = 'operate';
      }
      saveOperateState(options.omcRoot, state);
      await clock.sleep(pollMs);
      continue;
    }

    if (cls === 'awaiting_input') {
      return finish('awaiting_input', 'the pane waits for an answer; answer it in the pane, then run omc operate resume');
    }

    if (cls === 'pane_dead') {
      if (!state.restart) return finish('pane_dead', 'the pane has exited; start again with --restart to resume it');
      const used = state.repairs.byClass.pane_dead ?? 0;
      if (used >= state.maxRepairsPerClass || state.repairs.total >= state.maxRepairs) {
        return finish('budget_exhausted', `restarts of the pane: ${used} of ${state.maxRepairsPerClass}; in total: ${state.repairs.total} of ${state.maxRepairs}`);
      }
      // The pid of a respawned pane changes, and tmux may not report a dead pane by pid: only the marker is checked here.
      // A restart needs the pane to outlive its process: path B keeps it with remain-on-exit, and path A keeps the shell.
      const check = verifySessionLink(options.omcRoot, linkOf(state), { checkPid: false });
      if (!check.ok) return finish('blocked', check.reason);
      // The receipt comes first: a restart replaces the process, and nothing is restarted without a receipt that reads back.
      const receipt = writeRestartReceipt(options.omcRoot, buildRestartReceipt(state, options.cwd));
      if (!receipt.ok) return finish('blocked', receipt.reason);
      try {
        respawnPane(state.paneId, state.sessionId);
      } catch (error) {
        return finish('blocked', `the pane could not be restarted: ${error instanceof Error ? error.message : String(error)}`);
      }
      state.panePid = panePid(state.paneId) ?? state.panePid;
      state.repairs.total += 1;
      state.repairs.byClass.pane_dead = used + 1;
      saveOperateState(options.omcRoot, state);
      // Give the resumed session time to draw its prompt before the continuation is typed in.
      await clock.sleep(pollMs);
      const sent = sendToPaneOutcome(state.paneId, REPAIR_PROMPTS.pane_dead);
      state.lastSend = sent;
      if (sent === 'unconfirmed') return finish('blocked', 'the continuation prompt may be partly typed into the pane; check the pane');
      saveOperateState(options.omcRoot, state);
      await clock.sleep(pollMs);
      continue;
    }

    let text: string;
    if (cls === 'completed') {
      if (state.noFinalize) return finish('completed_unverified', 'finalize was skipped with --no-finalize');
      const verdict = evaluateFinalize(options.cwd, { omcRoot: options.omcRoot, config: options.finalizeConfig, network: true }) as FinalizeVerdict;
      if (verdict.verdict === 'COMPLETE') return finish('complete');
      if (verdict.verdict === 'OWNER_CONFIRMATION_REQUIRED') {
        return finish('owner_confirmation_required', verdict.reasons.join('; '));
      }
      if (verdict.verdict === 'NOT_CONFIGURED') {
        return finish('blocked', 'no finalize commands are configured; run omc finalize init');
      }
      text = finalizeRepairPrompt(verdict.missing, verdict.reasons);
    } else {
      text = REPAIR_PROMPTS[cls];
    }

    const used = state.repairs.byClass[cls] ?? 0;
    if (used >= state.maxRepairsPerClass || state.repairs.total >= state.maxRepairs) {
      return finish(
        'budget_exhausted',
        `repairs for ${cls}: ${used} of ${state.maxRepairsPerClass}; in total: ${state.repairs.total} of ${state.maxRepairs}`,
      );
    }

    const check = verifySessionLink(options.omcRoot, linkOf(state));
    if (!check.ok) return finish('blocked', check.reason);
    const outcome = sendToPaneOutcome(state.paneId, singleLine(text));
    state.lastSend = outcome;
    if (outcome === 'unconfirmed') {
      return finish('blocked', 'the repair prompt may be partly typed into the pane; check the pane');
    }
    if (outcome === 'delivered') {
      state.repairs.total += 1;
      state.repairs.byClass[cls] = used + 1;
    }
    saveOperateState(options.omcRoot, state);
    await clock.sleep(pollMs);
  }
}
