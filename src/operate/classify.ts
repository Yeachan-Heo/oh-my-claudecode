/**
 * Classifies what a pane shows for the operate loop. The rules are a pure function of one observation. Rate-limit
 * wording comes from analyzePaneContent, and the pane state from classifyPane; this module adds the classes those
 * two do not have: working, completed, stalled, awaiting_input, api_error, context_full and pane_dead.
 */
import { hasLiveResumeMenuPrompt, hasLiveWaitAndContinuePrompt } from '../features/rate-limit-wait/tmux-detector.js';
import type { PaneAnalysisResult } from '../features/rate-limit-wait/types.js';
import { paneLineLooksLikeIdlePrompt, type PaneState } from '../team/pane-readiness.js';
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
 * A selected option of a numbered menu, such as "❯ 1. Yes" or "│ ❯ 1. Yes │" in a frame. Such a menu waits for a key
 * whatever its question says.
 */
const SELECTED_OPTION_LINE = /^\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?[❯>]\s*\d+[.)]\s/u;

/** The non-empty screen lines at the bottom where a numbered menu is read: its options, their wrapped lines and its footer. */
const MENU_BLOCK_LINES = 12;

/**
 * The OMC HUD footer lines. They mirror OMC_HUD_STATUS_LINE_PATTERN and OMC_HUD_MODE_LINE_PATTERN in tmux-detector.ts.
 */
const HUD_LINE_PATTERNS: readonly RegExp[] = [
  /^\s*\[OMC#[^\]\s]+\](?:\s*\|.*)?\s*$/i,
  /^\s*⏵⏵\s+.*\(shift\+tab to cycle\)/i,
];

/**
 * Lines of the input frame and the footer that carry no decision: rules, the empty input field and the OMC HUD. Other
 * footer lines still count toward DECISION_TAIL_LINES.
 */
const DECORATION_LINE_PATTERNS: readonly RegExp[] = [
  /^\s*[-─━═]{3,}\s*$/,
  /^\s*(?:❯|>)\s*$/,
  ...HUD_LINE_PATTERNS,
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

function asksForInput(tail: string): boolean {
  return ASKS_FOR_INPUT_PATTERNS.some((pattern) => pattern.test(tail));
}

/** The non-empty lines of a screen without the OMC HUD footer, read the way the tmux detector reads a live menu. */
function screenLines(content: string): string[] {
  return content.split(/\r?\n/).filter((line) => line.trim() !== '' && !HUD_LINE_PATTERNS.some((pattern) => pattern.test(line)));
}

/**
 * A limit screen whose live menu is at its bottom: the limit message above option 1, the same check the omc wait daemon
 * makes before it sends the key 1. The limit wording alone is talk about limits; the menu is the screen.
 */
export function hasLiveLimitMenu(observation: PaneObservation): boolean {
  if (!observation.analysis.isBlocked) return false;
  const lines = screenLines(observation.content);
  return hasLiveResumeMenuPrompt(lines) || hasLiveWaitAndContinuePrompt(lines);
}

/**
 * A numbered menu with a selected option at the bottom of the screen, or a trust dialog: a window that waits for a key.
 * The whole menu block is read, so wrapped options and a footer do not hide the selected option. A selected option with
 * an empty input field below it is a reply or an echoed command, not a menu. A live limit menu is not one either: the
 * limit has its own rule (hasLiveLimitMenu).
 */
export function screenShowsMenu(observation: PaneObservation): boolean {
  if (observation.state.kind === 'trust') return true;
  return !hasLiveLimitMenu(observation) && selectedOptionIsMenu(observation.content);
}

function selectedOptionIsMenu(content: string): boolean {
  const lines = screenLines(content).slice(-MENU_BLOCK_LINES);
  const selected = lines.findLastIndex((line) => SELECTED_OPTION_LINE.test(line));
  if (selected < 0) return false;
  // An empty input field anywhere below the selected option marks a reply or an echo, not a menu.
  return !lines.slice(selected + 1).some((line) => isEmptyInputField(line));
}

/** The provider's idle prompt with nothing typed after it, in an optional frame: the place where the next message goes. */
function isEmptyInputField(line: string): boolean {
  if (!paneLineLooksLikeIdlePrompt(line, 'claude')) return false;
  return line.replace(/[│┃║▌▐▏▕╎┆┊]/gu, '').replace(/^\s*[›>❯]/u, '').trim() === '';
}

/**
 * A question, a menu or a trust dialog that waits for a key. It needs no quiet window: the start prompt checks it before
 * anything is typed into the pane.
 */
export function screenAsksForInput(observation: PaneObservation): boolean {
  return screenShowsMenu(observation) || asksForInput(decisionTail(observation.content));
}

/**
 * One class for the observation. The order decides when several apply: a dead pane first, then a window the transcript
 * shows open, then a limit: the transcript's own limit row, or a live limit menu on the screen, whether or not the turn ended. Then, once
 * the pane and its transcript are quiet, a provider error, a full context, a question or a numbered menu at the bottom of the screen, and the
 * quiet rules. Anything not decided yet is working. Earlier output and a working pane carry the same words, so the error
 * and question patterns only count on a quiet screen and only in its last lines. A turn that has ended with assistant text
 * is not stopped by an error or a question word: the summary may name one.
 */
export function classify(observation: PaneObservation): PaneClass {
  if (!observation.paneAlive) return 'pane_dead';
  // A tool call that opens a window for the user waits for the answer; the transcript is the proof, not the screen. It
  // comes before the limit, since such a window may offer a "Retry" option that reads like a limit menu.
  if (observation.lastEntry === 'window_open') return 'awaiting_input';
  // The provider's own limit row needs no menu. The loop sends a key only when the menu is live (hasLiveLimitMenu).
  if (observation.lastEntry === 'usage_limit') return 'rate_limited';
  const turnEnded = observation.lastEntry === 'assistant_text';
  if (hasLiveLimitMenu(observation)) return 'rate_limited';
  const transcriptQuiet = observation.transcriptUnchangedMs === null || observation.transcriptUnchangedMs >= QUIET_AFTER_MS;
  const quiet = observation.paneUnchangedMs >= QUIET_AFTER_MS && transcriptQuiet;
  if (!quiet) return 'working';
  const tail = decisionTail(observation.content);
  if (!turnEnded) {
    if (observation.lastEntry === 'context_full' || CONTEXT_FULL_PATTERN.test(tail)) return 'context_full';
    if (observation.lastEntry === 'api_error' || API_ERROR_PATTERN.test(tail)) return 'api_error';
  }
  if (screenShowsMenu(observation) || (!turnEnded && asksForInput(tail))) {
    return 'awaiting_input';
  }
  return turnEnded ? 'completed' : 'stalled';
}
