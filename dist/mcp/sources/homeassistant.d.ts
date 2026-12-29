/**
 * Home Assistant event source for the channel server: state_changed events from the WebSocket API, filtered and
 * cooled down, sent to the session. Singleton and trusted: only one session runs it, and its events carry no sender.
 * It uses the global WebSocket, as the Slack Socket Mode client does: Node 22 or newer, or Node 20.10+ started with
 * --experimental-websocket. On any other Node the start fails with a readable error.
 * Enabled by listing `homeassistant` in OMC_CHANNEL_SOURCES. The cooldown drops a change inside its window and does not
 * send it later, so the session can keep the last sent state of an entity until the next change.
 */
import { type ChannelSourceContext } from '../channel-sources.js';
/** Waits before each reconnect; the last delay repeats. */
export declare const RECONNECT_DELAYS_MS: number[];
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
export declare function parseHaFilters(env: NodeJS.ProcessEnv): HaFilters;
/** Ignored entities are dropped first; then an entity passes when every entity is watched or it is named. */
export declare function shouldWatch(entityId: string, filters: HaFilters): boolean;
/** Admits one event per entity per cooldown window. A dropped event does not restart the window. */
export declare class CooldownGate {
    private readonly cooldownMs;
    private readonly last;
    constructor(cooldownMs: number);
    admit(entityId: string, nowMs: number): boolean;
}
/** One readable line per change, in the wording of the Home Assistant gateway. */
export declare function formatChange(oldState: HaState | null, newState: HaState): string;
/**
 * The WebSocket endpoint for a base URL: http becomes ws, https becomes wss, and ws and wss stay as they are. Any other
 * scheme is an error: the access token is sent over this connection, so it is never sent over a guessed protocol.
 */
export declare function wsUrl(httpUrl: string): string;
/**
 * Runs the source until the context aborts: connects, authenticates, subscribes to state_changed, and reconnects
 * with RECONNECT_DELAYS_MS after each dropped connection. The backoff starts over after a successful authentication.
 */
export declare function runHomeassistantSource(ctx: ChannelSourceContext, env: NodeJS.ProcessEnv): Promise<void>;
