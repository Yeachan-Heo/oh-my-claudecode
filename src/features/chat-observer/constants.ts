import type { WindowOptions } from './windows.js';

/** How long a chat must stay quiet before its open window is handed over. */
export const DEFAULT_QUIET_MS = 10 * 60_000;
/** A window is handed over once it holds this many lines. */
export const DEFAULT_MAX_LINES = 50;
/** A window is handed over once its first line is this old. */
export const DEFAULT_MAX_AGE_MS = 60 * 60_000;
/** A silence this long ends a conversation; the next message starts a new one. */
export const CONVERSATION_GAP_MS = 4 * 60 * 60_000;
/** At most this many handed-over windows wait for the model. */
export const QUEUE_LIMIT = 20;
/** A window that waited this long for the model is skipped. */
export const QUEUE_MAX_WAIT_MS = 10 * 60_000;
/** A window whose write fails is tried this many times in all, then it is dropped with the reason logged. */
export const MAX_WRITE_ATTEMPTS = 3;
/** Wait before a failed write is tried again; it doubles after each failure. */
export const RETRY_BASE_MS = 30_000;
/** How often the observer checks the open windows against the clock. */
export const TICK_MS = 5_000;
/** A Slack channel that fails this many polls in a row stops holding back the end of the history read. */
export const HISTORY_FAILURE_LIMIT = 3;

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^\d+$/.test(value.trim())) return fallback;
  const parsed = Number(value);
  return parsed > 0 ? parsed : fallback;
}

/** The window limits, with the switches OMC_OBSERVER_QUIET_MS, OMC_OBSERVER_MAX_MSGS and OMC_OBSERVER_MAX_AGE_MS applied. */
export function windowOptionsFromEnv(): WindowOptions {
  return {
    quietMs: positiveInteger(process.env.OMC_OBSERVER_QUIET_MS, DEFAULT_QUIET_MS),
    maxLines: positiveInteger(process.env.OMC_OBSERVER_MAX_MSGS, DEFAULT_MAX_LINES),
    maxAgeMs: positiveInteger(process.env.OMC_OBSERVER_MAX_AGE_MS, DEFAULT_MAX_AGE_MS),
    conversationGapMs: CONVERSATION_GAP_MS,
  };
}
