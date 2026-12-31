// Types of lib/settle-ask.mjs for the TypeScript tests.

/**
 * Closes the open question of a session with the outcome. Starts a detached child only when OMC_NOTIFY_OUTBOX=1, the
 * question's record exists and the built module is there. Never throws and does not wait for the chat.
 */
export function settleAskFromHook(sessionId: string, outcome: 'answered' | 'closed'): void;

/**
 * Removes the session-idle notices a session queued in the chat queue. Does nothing without OMC_NOTIFY_OUTBOX=1.
 * Never throws.
 */
export function dropQueuedIdle(sessionId: string): void;
