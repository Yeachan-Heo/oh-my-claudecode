/**
 * The one-sentence reason of a turn that ended in an API error (scripts/lib/turn-failure.mjs).
 */

export interface TurnFailure {
  /** The StopFailure error code, or null when the event names none. */
  code: string | null;
  /** The reason as it reads in the sentence. */
  reason: string;
  /** The reset time as the message shows it, or null when no message names one. */
  reset: string | null;
  /** `Turn stopped: <reason>, resets <reset>.`, or `Turn stopped: <reason>.` without a reset time. */
  sentence: string;
}

/** The StopFailure fields that the reason is read from. */
export interface TurnFailureInput {
  error?: unknown;
  error_details?: unknown;
  last_assistant_message?: unknown;
}

/** The reason of a turn that failed with these fields. */
export function describeTurnFailure(input?: TurnFailureInput): TurnFailure;

/** The reason of a rate limit text, or null for any other text. */
export function describeFailureText(text: unknown): TurnFailure | null;
