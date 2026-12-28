import type { WindowOptions } from './windows.js';
/** How long a chat must stay quiet before its open window is handed over. */
export declare const DEFAULT_QUIET_MS: number;
/** A window is handed over once it holds this many lines. */
export declare const DEFAULT_MAX_LINES = 50;
/** A window is handed over once its first line is this old. */
export declare const DEFAULT_MAX_AGE_MS: number;
/** A silence this long ends a conversation; the next message starts a new one. */
export declare const CONVERSATION_GAP_MS: number;
/** At most this many handed-over windows wait for the model. */
export declare const QUEUE_LIMIT = 20;
/** A window that waited this long for the model is skipped. */
export declare const QUEUE_MAX_WAIT_MS: number;
/** A window whose write fails is tried this many times in all, then it is dropped with the reason logged. */
export declare const MAX_WRITE_ATTEMPTS = 3;
/** Wait before a failed write is tried again; it doubles after each failure. */
export declare const RETRY_BASE_MS = 30000;
/** How often the observer checks the open windows against the clock. */
export declare const TICK_MS = 5000;
/** A Slack channel that fails this many polls in a row stops holding back the end of the history read. */
export declare const HISTORY_FAILURE_LIMIT = 3;
/** The window limits, with the switches OMC_OBSERVER_QUIET_MS, OMC_OBSERVER_MAX_MSGS and OMC_OBSERVER_MAX_AGE_MS applied. */
export declare function windowOptionsFromEnv(): WindowOptions;
