/**
 * Home Assistant event source for the channel server: state_changed events from the WebSocket API, filtered and
 * cooled down, sent to the session. Singleton and trusted: only one session runs it, and its events carry no sender.
 * It uses the global WebSocket, so it needs Node 22 or newer; on older Node the start fails with a readable error.
 * Enabled by listing `homeassistant` in OMC_CHANNEL_SOURCES.
 */

import { registerChannelSource, type ChannelSourceContext } from '../channel-sources.js';

/** Waits before each reconnect; the last delay repeats. */
export const RECONNECT_DELAYS_MS = [5_000, 10_000, 30_000, 60_000];
const HEARTBEAT_MS = 30_000;
const DEFAULT_COOLDOWN_S = 30;
const DEFAULT_URL = 'http://homeassistant.local:8123';

export interface HaFilters {
  domains: Set<string>;
  entities: Set<string>;
  watchAll: boolean;
  ignore: Set<string>;
  cooldownMs: number;
}

export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
}

export interface HaStateChange {
  entity_id: string;
  old_state: HaState | null;
  new_state: HaState | null;
}

function list(value: string | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );
}

export function parseHaFilters(env: NodeJS.ProcessEnv): HaFilters {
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
export function shouldWatch(entityId: string, filters: HaFilters): boolean {
  if (filters.ignore.has(entityId)) return false;
  if (filters.watchAll) return true;
  return filters.entities.has(entityId) || filters.domains.has(entityId.split('.')[0]);
}

/** Admits one event per entity per cooldown window. A dropped event does not restart the window. */
export class CooldownGate {
  private readonly last = new Map<string, number>();

  constructor(private readonly cooldownMs: number) {}

  admit(entityId: string, nowMs: number): boolean {
    const previous = this.last.get(entityId);
    if (previous !== undefined && nowMs - previous < this.cooldownMs) return false;
    this.last.set(entityId, nowMs);
    return true;
  }
}

/** One readable line per change, in the wording of the Home Assistant gateway. */
export function formatChange(oldState: HaState | null, newState: HaState): string {
  const domain = newState.entity_id.split('.')[0];
  const name = typeof newState.attributes.friendly_name === 'string' ? newState.attributes.friendly_name : newState.entity_id;
  const from = oldState?.state ?? 'unknown';
  const to = newState.state;
  const attrs = newState.attributes;
  let phrase: string;
  switch (domain) {
    case 'climate':
      phrase = `HVAC mode changed from '${from}' to '${to}' (current: ${String(attrs.current_temperature ?? 'unknown')}, target: ${String(attrs.temperature ?? 'unknown')})`;
      break;
    case 'sensor': {
      const unit = typeof attrs.unit_of_measurement === 'string' ? attrs.unit_of_measurement : '';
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

/** The WebSocket endpoint for an HTTP base URL: http becomes ws, https becomes wss. */
export function wsUrl(httpUrl: string): string {
  const url = new URL('/api/websocket', httpUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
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
export async function runHomeassistantSource(ctx: ChannelSourceContext, env: NodeJS.ProcessEnv): Promise<void> {
  if (typeof WebSocket === 'undefined') {
    throw new Error('the homeassistant source needs Node 22 or newer (global WebSocket)');
  }
  const token = env.HASS_TOKEN?.trim();
  if (!token) throw new Error('the homeassistant source needs HASS_TOKEN');
  const filters = parseHaFilters(env);
  if (!filters.watchAll && filters.domains.size === 0 && filters.entities.size === 0) {
    console.error(
      '[omc-channel] homeassistant: no watch filter (OMC_HA_WATCH_DOMAINS, OMC_HA_WATCH_ENTITIES or OMC_HA_WATCH_ALL=1); no events will be sent',
    );
  }
  const url = wsUrl(env.HASS_URL?.trim() || DEFAULT_URL);
  const gate = new CooldownGate(filters.cooldownMs);
  let attempt = 0;
  while (!ctx.signal.aborted) {
    const { authenticated } = await runConnection(url, token, ctx, filters, gate);
    if (ctx.signal.aborted) return;
    if (authenticated) attempt = 0;
    const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
    attempt += 1;
    console.error(`[omc-channel] homeassistant: connection lost, reconnecting in ${delay / 1000} s`);
    await sleep(delay, ctx.signal);
  }
}

interface HaMessage {
  id?: number;
  type?: string;
  event?: { event_type?: string; data?: unknown };
}

/** One connection from open to close. Resolves with whether authentication succeeded. */
function runConnection(
  url: string,
  token: string,
  ctx: ChannelSourceContext,
  filters: HaFilters,
  gate: CooldownGate,
): Promise<{ authenticated: boolean }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let authenticated = false;
    let nextId = 1;
    let subscribeId = -1;
    let lastPong = Date.now();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let finished = false;

    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearInterval(heartbeat);
      ctx.signal.removeEventListener('abort', finish);
      ws.close();
      resolve({ authenticated });
    };

    const onStateChanged = (data: unknown): void => {
      const change = data as HaStateChange | undefined;
      const newState = change?.new_state;
      if (!change || !newState) return;
      const entityId = newState.entity_id;
      if (!shouldWatch(entityId, filters) || !gate.admit(entityId, Date.now())) return;
      void ctx.emit({
        content: formatChange(change.old_state, newState),
        meta: { entity_id: entityId, domain: entityId.split('.')[0], state: newState.state },
      });
    };

    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as HaMessage;
      switch (message.type) {
        case 'auth_required':
          ws.send(JSON.stringify({ type: 'auth', access_token: token }));
          break;
        case 'auth_ok':
          authenticated = true;
          lastPong = Date.now();
          subscribeId = nextId++;
          ws.send(JSON.stringify({ id: subscribeId, type: 'subscribe_events', event_type: 'state_changed' }));
          break;
        case 'auth_invalid':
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

    heartbeat = setInterval(() => {
      // No pong for a full interval after the last one: the connection is dead, so drop it and reconnect.
      if (Date.now() - lastPong > 2 * HEARTBEAT_MS) {
        finish();
        return;
      }
      ws.send(JSON.stringify({ id: nextId++, type: 'ping' }));
    }, HEARTBEAT_MS);
  });
}

registerChannelSource('homeassistant', (ctx) => runHomeassistantSource(ctx, process.env), {
  singleton: true,
  trusted: true,
});
