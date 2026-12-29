/**
 * Buzz adapter: publishes notifications to a Buzz channel through the `buzz` CLI and polls channels and direct
 * messages with `buzz messages get` for inbound messages. CLI arguments, the event fields and the NIP-10 thread
 * rules follow hermes-agent plugins/platforms/buzz/adapter.py (MIT).
 * Settings come from the environment: OMC_BUZZ_RELAY_URL, OMC_BUZZ_PRIVATE_KEY (hex), OMC_BUZZ_HOME_CHANNEL (the
 * channel that notifications and pairing codes go to), OMC_BUZZ_CHANNELS (comma-separated extra channels to watch).
 * The private key reaches the CLI only through the child process environment, never through argv or logs.
 * Own event ids and reply roots live in the global state file (buzz-state.json), not in memory: the process that sends
 * a notification and the reply listener that reads the replies are different processes. The read position of each channel
 * (its cursor and the events read in the overlap before it) lives there too, so a restart delivers a message sent while
 * the listener was down, and never delivers an event twice. A resume fetches up to RESUME_FETCH_LIMIT events of a channel
 * in one call; a longer backlog is logged, not fetched.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
export interface BuzzSettings {
    relayUrl: string;
    privateKey: string;
    homeChannel?: string;
    /** Channels to watch besides the home channel. */
    channels: string[];
}
export declare function buzzSettings(env?: NodeJS.ProcessEnv): BuzzSettings | null;
/** The NIP-10 thread root: the "root" marker, or the lone "reply" of a thread starter. */
export declare function nip10Root(event: {
    tags?: unknown;
}): string | undefined;
/** The direct parent: the "reply" marker, else the "root" marker, else the last e tag. */
export declare function nip10Parent(event: {
    tags?: unknown;
}): string | undefined;
/**
 * Publish the payload to the home channel. A reply anchor is resolved to its thread root when it is known. Once the CLI returns
 * the event id the relay has accepted the message: a state write that fails after that is logged, and the send still succeeds.
 */
export declare function sendBuzz(payload: NotificationPayload, env?: NodeJS.ProcessEnv, log?: (message: string) => void): Promise<NotificationResult>;
/** Resolve after `ms`, or at once when the signal aborts. The abort listener is removed when the timer fires. */
export declare function delay(ms: number, signal: AbortSignal): Promise<void>;
export interface BuzzInboundOptions {
    settings: BuzzSettings;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    /** Environment of the CLI calls (PATH, HOME); defaults to the process environment. */
    env?: NodeJS.ProcessEnv;
    /** Waits between sweeps; injected by tests. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}
/**
 * Poll the watched channels and the direct messages until the signal aborts. A channel message is delivered when it
 * addresses this identity by p-tag or replies to a message this adapter published; a direct message always is.
 * Each event is delivered once, by event id, across restarts too; the adapter's own messages are skipped.
 */
export declare function runBuzzInbound(options: BuzzInboundOptions): Promise<void>;
export declare const buzzAdapter: PlatformAdapter;
