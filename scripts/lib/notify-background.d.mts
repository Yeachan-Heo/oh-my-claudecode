/**
 * Detached notification sends (scripts/lib/notify-background.mjs). The payload travels on the child's stdin; sessionId, when
 * present, decides whether an off-record session sends nothing.
 */

/** Starts a notification child and returns true, or false when nothing was sent. Does not wait for the child. */
export function dispatchNotificationInBackground(event: string, payload: { sessionId?: string; [field: string]: unknown }): boolean;

/**
 * Starts a notification child and resolves true once the payload is on its stdin, or after the hand-over cap at the latest.
 * Resolves false when nothing was sent. The caller can exit right after.
 */
export function dispatchNotificationAndHandOver(
  event: string,
  payload: { sessionId?: string; [field: string]: unknown },
): Promise<boolean>;
