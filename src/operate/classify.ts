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

/** The last non-empty lines of a screen: where the live prompt and the latest error or question are drawn. */
export const SCREEN_TAIL_LINES = 12;

/** The provider reports a failed request on screen. */
export const API_ERROR_PATTERN = /API Error: ?\d{3}|overloaded_error|api_error/i;

/** The conversation no longer fits the context window. */
export const CONTEXT_FULL_PATTERN = /prompt is too long|conversation is too long|context window (?:is )?full/i;

/** A question or a permission request on screen that waits for a key. */
export const ASKS_FOR_INPUT_PATTERNS: readonly RegExp[] = [
  /do you want to (?:proceed|allow|make this|create|run)/i,
  /\(y\/n\)|\[y\/n\]/i,
  /\ballow (?:once|always)\b/i,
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

function screenTail(content: string): string {
  return content.split('\n').filter((line) => line.trim() !== '').slice(-SCREEN_TAIL_LINES).join('\n');
}

/**
 * One class for the observation. The order decides when several apply: a dead pane first, then a limit screen, then,
 * once the pane and its transcript are quiet, a provider error, a full context, a question on the last lines of the
 * screen, and the quiet rules. Anything not decided yet is working. Earlier output and a working pane carry the same
 * words, so the error and question patterns only count on a quiet screen.
 */
export function classify(observation: PaneObservation): PaneClass {
  if (!observation.paneAlive) return 'pane_dead';
  if (observation.analysis.isBlocked) return 'rate_limited';
  const transcriptQuiet = observation.transcriptUnchangedMs === null || observation.transcriptUnchangedMs >= QUIET_AFTER_MS;
  const quiet = observation.paneUnchangedMs >= QUIET_AFTER_MS && transcriptQuiet;
  if (quiet) {
    const screen = screenTail(observation.content);
    if (API_ERROR_PATTERN.test(screen)) return 'api_error';
    if (CONTEXT_FULL_PATTERN.test(screen)) return 'context_full';
    if (observation.state.kind === 'trust' || ASKS_FOR_INPUT_PATTERNS.some((pattern) => pattern.test(screen))) {
      return 'awaiting_input';
    }
    return observation.lastEntry === 'assistant_text' ? 'completed' : 'stalled';
  }
  return 'working';
}
