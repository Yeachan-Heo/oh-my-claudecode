import type { WatchEvent, WatchEventName } from './types.js';
/** Session id that event-watch notifications carry. */
export declare const EVENT_WATCH_SESSION_ID = "event-watch";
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
 * What happened to one event:
 * - `sent`: a platform delivered it now.
 * - `duplicate`: its id was delivered before, by any process.
 * - `disabled`: its switch is off in the configuration; it counts as handled and is not sent.
 * - `undelivered`: nothing delivered it now, or another process is sending it now. The observer keeps
 *   its stored state, so the next observation tries again.
 */
export type EmitOutcome = 'sent' | 'duplicate' | 'disabled' | 'undelivered';
/** True when the event's own switch is off (`events.<name>.enabled: false`). A missing platform is not this case. */
export declare function isEventSwitchedOff(event: WatchEventName): boolean;
/**
 * Sends one event unless its id was already delivered. The id is claimed before
 * sending. A claim that another process holds is undelivered now; a send that
 * fails releases the claim, so the next observation sends it again.
 */
export declare function emitWatchEvent(event: WatchEvent, notifyFn?: NotifyLike, dir?: string, switchedOff?: (name: WatchEventName) => boolean): Promise<EmitOutcome>;
