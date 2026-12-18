import { notify } from '../../notifications/index.js';
import { redactTokens } from '../../notifications/redact.js';
import { claimEventId } from './register.js';
import type { WatchEvent, WatchEventName } from './types.js';

/** Session id that event-watch notifications carry. */
export const EVENT_WATCH_SESSION_ID = 'event-watch';

const MAX_DETAIL_CHARS = 1500;

export interface WatchNotifyData {
  sessionId: string;
  eventId: string;
  projectName: string;
  contextSummary: string;
  timestamp: string;
}

/** The notification sink: the real `notify`, or a fake in tests. */
export type NotifyLike = (event: WatchEventName, data: WatchNotifyData) => Promise<unknown>;

/**
 * Sends one event unless its id was already claimed. Returns whether the event
 * was sent. Notification failures are swallowed by `notify` itself.
 */
export async function emitWatchEvent(
  event: WatchEvent,
  notifyFn: NotifyLike = notify,
  dir?: string,
): Promise<boolean> {
  if (!claimEventId(event.eventId, dir)) return false;
  await notifyFn(event.event, {
    sessionId: EVENT_WATCH_SESSION_ID,
    eventId: event.eventId,
    projectName: event.projectName,
    contextSummary: redactTokens(event.detail).slice(0, MAX_DETAIL_CHARS),
    timestamp: new Date().toISOString(),
  });
  return true;
}
