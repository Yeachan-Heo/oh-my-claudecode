import { getNotificationConfig } from '../../notifications/config.js';
import { notify } from '../../notifications/index.js';
import { redactTokens } from '../../notifications/redact.js';
import { claimEventId, recordEventDelivered, releaseEventId } from './register.js';
/** Session id that event-watch notifications carry. */
export const EVENT_WATCH_SESSION_ID = 'event-watch';
const MAX_DETAIL_CHARS = 1500;
/**
 * Event names whose last send failed and was logged. Further failures of such a name are not logged until one is
 * delivered. The key is the name, not the event id: an id for a keyword changes on each observation.
 */
const undeliveredLogged = new Set();
/** `notify` reports delivery as `anySuccess`; null means nothing was sent (no platform, or filtered out). */
function isDelivered(result) {
    return typeof result === 'object' && result !== null && result.anySuccess === true;
}
/** True when the event's own switch is off (`events.<name>.enabled: false`). A missing platform is not this case. */
export function isEventSwitchedOff(event) {
    return getNotificationConfig()?.events?.[event]?.enabled === false;
}
/**
 * Sends one event unless its id was already delivered. The id is claimed before
 * sending. A claim that another process holds is undelivered now; a send that
 * fails releases the claim, so the next observation sends it again.
 */
export async function emitWatchEvent(event, notifyFn = notify, dir, switchedOff = isEventSwitchedOff) {
    const claim = claimEventId(event.eventId, dir);
    if (claim === 'delivered')
        return 'duplicate';
    if (claim === 'busy') {
        console.error(`[event-watch] ${event.eventId}: another process is sending it now, will be checked on the next observation`);
        return 'undelivered';
    }
    let result = null;
    try {
        result = await notifyFn(event.event, {
            sessionId: EVENT_WATCH_SESSION_ID,
            eventId: event.eventId,
            projectName: event.projectName,
            contextSummary: redactTokens(event.detail, { keyShapes: true }).slice(0, MAX_DETAIL_CHARS),
            timestamp: new Date().toISOString(),
        });
    }
    catch (error) {
        if (!undeliveredLogged.has(event.event)) {
            console.error(`[event-watch] ${event.eventId}: notify failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    if (isDelivered(result)) {
        recordEventDelivered(event.eventId, dir);
        undeliveredLogged.delete(event.event);
        return 'sent';
    }
    if (result === null && switchedOff(event.event)) {
        recordEventDelivered(event.eventId, dir);
        return 'disabled';
    }
    releaseEventId(event.eventId, dir);
    if (!undeliveredLogged.has(event.event)) {
        console.error(`[event-watch] ${event.eventId}: not delivered (no notification platform sent it; check the OMC_* switches), will be retried on the next observation; further failures of ${event.event} are not logged until one is delivered`);
        undeliveredLogged.add(event.event);
    }
    return 'undelivered';
}
