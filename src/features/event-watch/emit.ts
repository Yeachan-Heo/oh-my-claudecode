import { notify } from '../../notifications/index.js';
import { redactTokens } from '../../notifications/redact.js';
import { claimEventId, releaseEventId } from './register.js';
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

/** `notify` reports delivery as `anySuccess`; null means nothing was sent (no platform, or filtered out). */
function isDelivered(result: unknown): boolean {
  return typeof result === 'object' && result !== null && (result as { anySuccess?: unknown }).anySuccess === true;
}

/**
 * Sends one event unless its id was already delivered. The id is claimed before
 * sending, and released again when nothing was delivered, so the next
 * observation of the same transition sends it. Returns whether the event was sent.
 */
export async function emitWatchEvent(
  event: WatchEvent,
  notifyFn: NotifyLike = notify,
  dir?: string,
): Promise<boolean> {
  if (!claimEventId(event.eventId, dir)) return false;
  let result: unknown = null;
  try {
    result = await notifyFn(event.event, {
      sessionId: EVENT_WATCH_SESSION_ID,
      eventId: event.eventId,
      projectName: event.projectName,
      contextSummary: redactTokens(event.detail, { keyShapes: true }).slice(0, MAX_DETAIL_CHARS),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error(`[event-watch] ${event.eventId}: notify failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (isDelivered(result)) return true;
  releaseEventId(event.eventId, dir);
  console.error(`[event-watch] ${event.eventId}: not delivered (no notification platform sent it; check the OMC_* switches), will be retried on the next observation`);
  return false;
}
