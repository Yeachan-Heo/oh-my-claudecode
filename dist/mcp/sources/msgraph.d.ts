/**
 * Microsoft Graph change notifications as a channel source. Graph posts notifications to a public HTTPS URL. A reverse
 * proxy terminates TLS and forwards them to this listener, which by default binds to loopback. Each accepted
 * notification is one durable channel event, so it waits in pending.jsonl until the model calls channel_ack.
 * The source runs only when OMC_CHANNEL_SOURCES names it, and it is a singleton: one session holds the port.
 */
import { type ChannelSourceFactory } from '../channel-sources.js';
export interface MsgraphReceiverConfig {
    /** Graph echoes this value in every notification. A notification with another value is refused. */
    clientState: string;
    /** Resource names a notification may carry. An entry ending in `*` matches by prefix. */
    acceptedResources: readonly string[];
    /** Peers allowed to connect. Empty means any peer, which is allowed only with a loopback bind. */
    allowedCidrs: readonly string[];
    bind: string;
    port: number;
    path: string;
    maxBodyBytes: number;
}
export interface GraphNotification {
    id: string;
    resource: string;
    changeType: string;
}
/** A notice about a subscription itself, such as reauthorizationRequired. It names no resource. */
export interface GraphLifecycleNotification {
    subscriptionId: string;
    lifecycleEvent: string;
}
export interface MsgraphReceiverOptions {
    config: MsgraphReceiverConfig;
    /** Takes one notification. A rejection makes the receiver answer 5xx, so Graph sends the batch again. */
    onNotification: (notification: GraphNotification) => void | Promise<void>;
    /** Takes one lifecycle notification. Repeats are passed on: Graph asks again with the same content. */
    onLifecycle: (notification: GraphLifecycleNotification) => void | Promise<void>;
}
export interface MsgraphReceiver {
    readonly port: number;
    close(): Promise<void>;
}
/** Reads the receiver settings. Throws, naming the variable, when the source must not start. */
export declare function readReceiverConfig(env: NodeJS.ProcessEnv): MsgraphReceiverConfig;
/** Starts the HTTP listener. A notification passes the checks in order and reaches `onNotification` once per id. */
export declare function startReceiver(options: MsgraphReceiverOptions): Promise<MsgraphReceiver>;
/**
 * Registers the source. It refuses to start, with a message, unless the receiver settings and the app registration are
 * complete. Events carry no sender, so the source is trusted: the clientState check is the authentication. A transcript
 * notification runs its transcript job; any other notification is one plain event.
 */
export declare function createMsgraphSource(env: NodeJS.ProcessEnv): ChannelSourceFactory;
