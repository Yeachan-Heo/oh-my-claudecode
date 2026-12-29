import type { SubscriptionConfig } from './config.js';
import type { WatchEmit } from './git.js';
export type SubscriptionState = 'connecting' | 'open' | 'closed' | 'unsupported' | 'missing-endpoint';
/** The part of the WebSocket API the subscriptions use. */
export interface WsLike {
    onopen: ((event: unknown) => void) | null;
    onmessage: ((event: {
        data: unknown;
    }) => void) | null;
    onclose: ((event: unknown) => void) | null;
    onerror: ((event: unknown) => void) | null;
    close(): void;
}
export type WsCtor = new (url: string) => WsLike;
export interface SubscriptionDeps {
    /** Source of the endpoint URL named by `endpointEnv`. */
    env: NodeJS.ProcessEnv;
    emit: WatchEmit;
    /** Constructor to use. Undefined means the global WebSocket; null means the runtime has none. */
    WebSocketCtor?: WsCtor | null;
    log?: (line: string) => void;
}
export interface WsSubscription {
    state(): SubscriptionState;
    close(): void;
}
/** The value at a JSON pointer (RFC 6901), or undefined when the path does not exist. */
export declare function pointerGet(value: unknown, pointer: string): unknown;
/** The values at the projection pointers, keyed by pointer. Missing pointers are left out. */
export declare function projectFrame(frame: unknown, projection: readonly string[]): Record<string, unknown>;
export declare function passesFilter(frame: unknown, filter: SubscriptionConfig['filter']): boolean;
export interface AdapterOutput {
    type: string;
    payload: unknown;
    /** The event's own identity, when the adapter names one. */
    id?: string;
}
/** The adapter's object, or the reason it gave none. */
export type AdapterResult = {
    ok: true;
    output: AdapterOutput;
} | {
    ok: false;
    reason: string;
};
/**
 * Runs an adapter with the projection on stdin. Its environment is empty; the
 * program `node` means the running Node binary. Output over 8 KB, a timeout, a
 * failure (exit code or signal) or a malformed object gives a result with the reason.
 */
export declare function runAdapter(argv: readonly string[], input: unknown): Promise<AdapterResult>;
/**
 * Keeps one websocket subscription open. Each frame that passes the filter goes
 * through the adapter; its object becomes a ws-event. A dropped connection is
 * retried with a delay that doubles up to one minute.
 */
export declare function startSubscription(config: SubscriptionConfig, deps: SubscriptionDeps): WsSubscription;
