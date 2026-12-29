/**
 * Home Assistant event source for the channel server: state_changed events from the WebSocket API, filtered and
 * cooled down, sent to the session. Singleton and trusted: only one session runs it, and its events carry no sender.
 * It uses the global WebSocket, as the Slack Socket Mode client does: Node 22 or newer, or Node 20.10+ started with
 * --experimental-websocket. On any other Node the start fails with a readable error.
 * Enabled by listing `homeassistant` in OMC_CHANNEL_SOURCES. The cooldown drops a change inside its window and does not
 * send it later, so the session can keep the last sent state of an entity until the next change.
 */
import { registerChannelSource } from '../channel-sources.js';
/** Waits before each reconnect; the last delay repeats. */
export const RECONNECT_DELAYS_MS = [5_000, 10_000, 30_000, 60_000];
const HEARTBEAT_MS = 30_000;
const DEFAULT_COOLDOWN_S = 30;
const DEFAULT_URL = 'http://homeassistant.local:8123';
function list(value) {
    return new Set((value ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0));
}
export function parseHaFilters(env) {
    const seconds = Number(env.OMC_HA_COOLDOWN_SECONDS ?? DEFAULT_COOLDOWN_S);
    return {
        domains: list(env.OMC_HA_WATCH_DOMAINS),
        entities: list(env.OMC_HA_WATCH_ENTITIES),
        watchAll: env.OMC_HA_WATCH_ALL === '1',
        ignore: list(env.OMC_HA_IGNORE_ENTITIES),
        cooldownMs: (Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_COOLDOWN_S) * 1000,
    };
}
/** Ignored entities are dropped first; then an entity passes when every entity is watched or it is named. */
export function shouldWatch(entityId, filters) {
    if (filters.ignore.has(entityId))
        return false;
    if (filters.watchAll)
        return true;
    return filters.entities.has(entityId) || filters.domains.has(entityId.split('.')[0]);
}
/** Admits one event per entity per cooldown window. A dropped event does not restart the window. */
export class CooldownGate {
    cooldownMs;
    last = new Map();
    constructor(cooldownMs) {
        this.cooldownMs = cooldownMs;
    }
    admit(entityId, nowMs) {
        const previous = this.last.get(entityId);
        if (previous !== undefined && nowMs - previous < this.cooldownMs)
            return false;
        this.last.set(entityId, nowMs);
        return true;
    }
}
/** One line, at most 120 characters: names and states can come from third parties, so line breaks are dropped. */
function clean(value) {
    return value.replace(/[\r\n]+/g, ' ').slice(0, 120);
}
/** One readable line per change, in the wording of the Home Assistant gateway. */
export function formatChange(oldState, newState) {
    const domain = newState.entity_id.split('.')[0];
    const name = clean(typeof newState.attributes.friendly_name === 'string' ? newState.attributes.friendly_name : newState.entity_id);
    const from = clean(oldState?.state ?? 'unknown');
    const to = clean(newState.state);
    const attrs = newState.attributes;
    let phrase;
    switch (domain) {
        case 'climate':
            phrase = `HVAC mode changed from '${from}' to '${to}' (current: ${clean(String(attrs.current_temperature ?? 'unknown'))}, target: ${clean(String(attrs.temperature ?? 'unknown'))})`;
            break;
        case 'sensor': {
            const unit = typeof attrs.unit_of_measurement === 'string' ? clean(attrs.unit_of_measurement) : '';
            phrase = `changed from ${from}${unit} to ${to}${unit}`;
            break;
        }
        case 'binary_sensor':
            phrase = to === 'on' ? 'triggered' : to === 'off' ? 'cleared' : `changed from '${from}' to '${to}'`;
            break;
        case 'light':
        case 'switch':
        case 'fan':
            phrase = to === 'on' ? 'turned on' : to === 'off' ? 'turned off' : `changed from '${from}' to '${to}'`;
            break;
        case 'alarm_control_panel':
            phrase = `alarm state changed from '${from}' to '${to}'`;
            break;
        default:
            phrase = `changed from '${from}' to '${to}'`;
    }
    return `${name}: ${phrase}`;
}
/**
 * The WebSocket endpoint for a base URL: http becomes ws, https becomes wss, and ws and wss stay as they are. Any other
 * scheme is an error: the access token is sent over this connection, so it is never sent over a guessed protocol.
 */
export function wsUrl(httpUrl) {
    const url = new URL('/api/websocket', httpUrl);
    if (url.protocol === 'https:' || url.protocol === 'wss:')
        url.protocol = 'wss:';
    else if (url.protocol === 'http:' || url.protocol === 'ws:')
        url.protocol = 'ws:';
    else
        throw new Error(`HASS_URL must use http, https, ws or wss, not ${url.protocol}`);
    return url.toString();
}
function sleep(ms, signal) {
    return new Promise((resolve) => {
        const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        signal.addEventListener('abort', finish, { once: true });
    });
}
/**
 * Runs the source until the context aborts: connects, authenticates, subscribes to state_changed, and reconnects
 * with RECONNECT_DELAYS_MS after each dropped connection. The backoff starts over after a successful authentication.
 */
export async function runHomeassistantSource(ctx, env) {
    if (typeof WebSocket === 'undefined') {
        throw new Error('the homeassistant source needs a global WebSocket: Node 22 or newer, or Node 20.10+ started with --experimental-websocket');
    }
    const token = env.HASS_TOKEN?.trim();
    if (!token)
        throw new Error('the homeassistant source needs HASS_TOKEN');
    const filters = parseHaFilters(env);
    if (!filters.watchAll && filters.domains.size === 0 && filters.entities.size === 0) {
        console.error('[omc-channel] homeassistant: no watch filter (OMC_HA_WATCH_DOMAINS, OMC_HA_WATCH_ENTITIES or OMC_HA_WATCH_ALL=1); no events will be sent');
    }
    const url = wsUrl(env.HASS_URL?.trim() || DEFAULT_URL);
    const gate = new CooldownGate(filters.cooldownMs);
    let attempt = 0;
    while (!ctx.signal.aborted) {
        const { authenticated, rejected } = await runConnection(url, token, ctx, filters, gate);
        if (rejected)
            throw new Error('the access token was rejected: fix HASS_TOKEN and start the source again');
        if (ctx.signal.aborted)
            return;
        if (authenticated)
            attempt = 0;
        const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
        attempt += 1;
        console.error(`[omc-channel] homeassistant: connection lost, reconnecting in ${delay / 1000} s`);
        await sleep(delay, ctx.signal);
    }
}
/** One connection from open to close. Resolves with whether authentication succeeded. */
function runConnection(url, token, ctx, filters, gate) {
    return new Promise((resolve) => {
        const ws = new WebSocket(url);
        let authenticated = false;
        let rejected = false;
        let nextId = 1;
        let subscribeId = -1;
        let lastPong = Date.now();
        let finished = false;
        const finish = () => {
            if (finished)
                return;
            finished = true;
            clearInterval(heartbeat);
            ctx.signal.removeEventListener('abort', finish);
            ws.close();
            resolve({ authenticated, rejected });
        };
        // A frame that cannot be sent means the socket is gone: the connection ends and the source reconnects.
        const send = (payload) => {
            try {
                ws.send(JSON.stringify(payload));
            }
            catch {
                finish();
            }
        };
        const onStateChanged = (data) => {
            const change = data;
            const newState = change?.new_state;
            if (!change || !newState)
                return;
            // A change of attributes only (brightness, temperature, battery) keeps the state. It is not a change to send, and
            // it must not spend the cooldown window of the entity.
            if (change.old_state?.state === newState.state)
                return;
            const entityId = newState.entity_id;
            if (!shouldWatch(entityId, filters) || !gate.admit(entityId, Date.now()))
                return;
            // The state is only in content, which the channel server frames as untrusted. meta goes out unframed.
            ctx.emit({
                content: formatChange(change.old_state, newState),
                meta: { entity_id: entityId, domain: entityId.split('.')[0] },
            }).catch((error) => {
                console.error(`[omc-channel] homeassistant: an event was not sent: ${error instanceof Error ? error.message : String(error)}`);
            });
        };
        ws.addEventListener('message', (event) => {
            let message;
            try {
                message = JSON.parse(String(event.data));
            }
            catch {
                // A frame that is not JSON is ignored; it must not end the channel server.
                return;
            }
            switch (message.type) {
                case 'auth_required':
                    send({ type: 'auth', access_token: token });
                    break;
                case 'auth_ok':
                    authenticated = true;
                    lastPong = Date.now();
                    subscribeId = nextId++;
                    send({ id: subscribeId, type: 'subscribe_events', event_type: 'state_changed' });
                    break;
                case 'auth_invalid':
                    rejected = true;
                    console.error('[omc-channel] homeassistant: the access token was rejected');
                    finish();
                    break;
                case 'pong':
                    lastPong = Date.now();
                    break;
                case 'event':
                    if (message.id === subscribeId && message.event?.event_type === 'state_changed') {
                        onStateChanged(message.event.data);
                    }
                    break;
                default:
                    break;
            }
        });
        ws.addEventListener('close', finish);
        ws.addEventListener('error', finish);
        ctx.signal.addEventListener('abort', finish, { once: true });
        const heartbeat = setInterval(() => {
            // No pong for a full interval after the last one: the connection is dead, so drop it and reconnect.
            if (ws.readyState !== WebSocket.OPEN || Date.now() - lastPong > 2 * HEARTBEAT_MS) {
                finish();
                return;
            }
            send({ id: nextId++, type: 'ping' });
        }, HEARTBEAT_MS);
    });
}
registerChannelSource('homeassistant', (ctx) => runHomeassistantSource(ctx, process.env), {
    singleton: true,
    trusted: true,
});
