import type { PaneAnalysisResult } from '../features/rate-limit-wait/types.js';
import { type PaneState } from '../team/pane-readiness.js';
import type { TranscriptEntry } from './transcript.js';
export declare const PANE_CLASSES: readonly ["working", "completed", "stalled", "awaiting_input", "rate_limited", "api_error", "context_full", "pane_dead"];
export type PaneClass = (typeof PANE_CLASSES)[number];
/** A pane and its transcript count as quiet after this long without a change. */
export declare const QUIET_AFTER_MS = 120000;
/**
 * The last non-empty lines of a screen where an error or a question counts: the live prompt, the latest error and a
 * permission dialog sit there. Earlier output (a summary, a source listing) does not. Decoration does not count
 * toward them: see DECORATION_LINE_PATTERNS.
 */
export declare const DECISION_TAIL_LINES = 6;
/** The provider reports a failed request on screen. */
export declare const API_ERROR_PATTERN: RegExp;
/** The conversation no longer fits the context window. */
export declare const CONTEXT_FULL_PATTERN: RegExp;
/** A question or a permission request on screen that waits for a key. */
export declare const ASKS_FOR_INPUT_PATTERNS: readonly RegExp[];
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
/**
 * A limit screen whose live menu is at its bottom: the limit message above option 1, the same check the omc wait daemon
 * makes before it sends the key 1. The limit wording alone is talk about limits; the menu is the screen.
 */
export declare function hasLiveLimitMenu(observation: PaneObservation): boolean;
/**
 * A numbered menu with a selected option at the bottom of the screen, or a trust dialog: a window that waits for a key.
 * The whole menu block is read, so wrapped options and a footer do not hide the selected option. A selected option with
 * an empty input field below it is a reply or an echoed command, not a menu. A live limit menu is not one either: the
 * limit has its own rule (hasLiveLimitMenu).
 */
export declare function screenShowsMenu(observation: PaneObservation): boolean;
/**
 * A question, a menu or a trust dialog that waits for a key. It needs no quiet window: the start prompt checks it before
 * anything is typed into the pane.
 */
export declare function screenAsksForInput(observation: PaneObservation): boolean;
/**
 * One class for the observation. The order decides when several apply: a dead pane first, then a window the transcript
 * shows open, then a limit: the transcript's own limit row, or a live limit menu on the screen, whether or not the turn ended. Then, once
 * the pane and its transcript are quiet, a provider error, a full context, a question or a numbered menu at the bottom of the screen, and the
 * quiet rules. Anything not decided yet is working. Earlier output and a working pane carry the same words, so the error
 * and question patterns only count on a quiet screen and only in its last lines. A turn that has ended with assistant text
 * is not stopped by an error or a question word: the summary may name one.
 */
export declare function classify(observation: PaneObservation): PaneClass;
