/**
 * Classifies what a pane shows for the operate loop. The rules are a pure function of one observation. Rate-limit
 * wording comes from analyzePaneContent, and the pane state from classifyPane; this module adds the classes those
 * two do not have: working, completed, stalled, awaiting_input, api_error, context_full and pane_dead.
 */
import type { PaneAnalysisResult } from '../features/rate-limit-wait/types.js';
import type { PaneState } from '../team/pane-readiness.js';
import type { TranscriptEntry } from './transcript.js';

export const PANE_CLASSES = [
  'working',
  'completed',
  'stalled',
  'awaiting_input',
  'rate_limited',
  'api_error',
  'context_full',
  'pane_dead',
] as const;

export type PaneClass = (typeof PANE_CLASSES)[number];

/** A pane and its transcript count as quiet after this long without a change. */
export const QUIET_AFTER_MS = 120_000;

/**
 * The last non-empty lines of a screen where an error or a question counts: the live prompt, the latest error and a
 * permission dialog sit there. Earlier output (a summary, a source listing) does not. Decoration does not count
 * toward them: see DECORATION_LINE_PATTERNS.
 */
export const DECISION_TAIL_LINES = 6;

/** The provider reports a failed request on screen. */
export const API_ERROR_PATTERN = /API Error: ?\d{3}|overloaded_error/i;

/** The conversation no longer fits the context window. */
export const CONTEXT_FULL_PATTERN = /prompt is too long|conversation is too long|context window (?:is )?full/i;

/** A question or a permission request on screen that waits for a key. */
export const ASKS_FOR_INPUT_PATTERNS: readonly RegExp[] = [
  /do you want to (?:proceed|allow|make this|create|run)/i,
  /\(y\/n\)|\[y\/n\]/i,
  /\ballow (?:once|always)\b/i,
];

/**
 * The first option of a live limit menu that resumes the session. It mirrors LIVE_RESUME_OPTION_PATTERN in
 * tmux-detector.ts, which is private there. The limit wording alone is talk about limits; the menu is the screen.
 */
export const LIMIT_MENU_OPTION_PATTERN =
  /^\s*(?:❯\s*)?(?:\[1\]|1[.)]?)\s+(?:continue|resume|retry|try again|stop and wait|wait and continue automatically)\b/i;

/**
 * Lines of the input frame and the footer that carry no decision: rules, the empty input field and the OMC HUD. The
 * HUD lines mirror OMC_HUD_STATUS_LINE_PATTERN and OMC_HUD_MODE_LINE_PATTERN in tmux-detector.ts. Other footer lines
 * still count toward DECISION_TAIL_LINES.
 */
const DECORATION_LINE_PATTERNS: readonly RegExp[] = [
  /^\s*[-─━═]{3,}\s*$/,
  /^\s*(?:❯|>)\s*$/,
  /^\s*\[OMC#[^\]\s]+\](?:\s*\|.*)?\s*$/i,
  /^\s*⏵⏵\s+.*\(shift\+tab to cycle\)/i,
];

export interface PaneObservation {
  paneAlive: boolean;
  content: string;
  state: PaneState;
  analysis: PaneAnalysisResult;
  /** Milliseconds since the pane content last changed. */
  paneUnchangedMs: number;
  /** Milliseconds since the transcript last changed, or null without a transcript. */
  transcriptUnchangedMs: number | null;
  lastEntry: TranscriptEntry;
}

function decisionTail(content: string): string {
  return content
    .split('\n')
    .filter((line) => line.trim() !== '' && !DECORATION_LINE_PATTERNS.some((pattern) => pattern.test(line)))
    .slice(-DECISION_TAIL_LINES)
    .join('\n');
}

function hasLiveLimitMenu(content: string): boolean {
  return decisionTail(content)
    .split('\n')
    .some((line) => LIMIT_MENU_OPTION_PATTERN.test(line));
}

/**
 * One class for the observation. The order decides when several apply: a dead pane first, then a limit screen, then a
 * window the transcript shows open, then, once the pane and its transcript are quiet, a provider error, a full context,
 * a question at the bottom of the screen, and the quiet rules. Anything not decided yet is working. Earlier output and a
 * working pane carry the same words, so the error and question patterns only count on a quiet screen and only in its
 * last lines. A turn that has ended with assistant text is not stopped by an error or a question word: the summary may
 * name one. A limit screen counts only with its live menu, and not in a turn that has ended.
 */
export function classify(observation: PaneObservation): PaneClass {
  if (!observation.paneAlive) return 'pane_dead';
  const turnEnded = observation.lastEntry === 'assistant_text';
  if (observation.analysis.isBlocked && !turnEnded && hasLiveLimitMenu(observation.content)) return 'rate_limited';
  // A tool call that opens a window for the user waits for the answer; the transcript is the proof, not the screen.
  if (observation.lastEntry === 'window_open') return 'awaiting_input';
  const transcriptQuiet = observation.transcriptUnchangedMs === null || observation.transcriptUnchangedMs >= QUIET_AFTER_MS;
  const quiet = observation.paneUnchangedMs >= QUIET_AFTER_MS && transcriptQuiet;
  if (!quiet) return 'working';
  const tail = decisionTail(observation.content);
  if (!turnEnded) {
    if (observation.lastEntry === 'context_full' || CONTEXT_FULL_PATTERN.test(tail)) return 'context_full';
    if (observation.lastEntry === 'api_error' || API_ERROR_PATTERN.test(tail)) return 'api_error';
  }
  if (observation.state.kind === 'trust' || (!turnEnded && ASKS_FOR_INPUT_PATTERNS.some((pattern) => pattern.test(tail)))) {
    return 'awaiting_input';
  }
  return turnEnded ? 'completed' : 'stalled';
}
