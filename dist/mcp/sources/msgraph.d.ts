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
/**
 * One item of a batch. A change notification names a resource; a lifecycle notification names a subscription and one of
 * the events in LIFECYCLE_EVENTS. The id is Graph's, or a digest of the item's own fields when Graph sends none.
 */
export type GraphNotification = {
    kind: 'change';
    id: string;
    subscriptionId: string;
    resource: string;
    changeType: string;
} | {
    kind: 'lifecycle';
    id: string;
    subscriptionId: string;
    lifecycleEvent: string;
};
export interface MsgraphReceiverOptions {
    config: MsgraphReceiverConfig;
    /** Takes one notification. A rejection makes the receiver answer 5xx, so Graph sends the batch again. */
    onNotification: (notification: GraphNotification) => void | Promise<void>;
}
export interface MsgraphReceiver {
    readonly port: number;
    /** Takes the id out of the remembered ones, so its next delivery is taken again. */
    forget(id: string): void;
    close(): Promise<void>;
}
/** Reads the receiver settings. Throws, naming the variable, when the source must not start. */
export declare function readReceiverConfig(env: NodeJS.ProcessEnv): MsgraphReceiverConfig;
/** Starts the HTTP listener. A notification passes the checks in order and reaches `onNotification` once per id. */
export declare function startReceiver(options: MsgraphReceiverOptions): Promise<MsgraphReceiver>;
/**
 * Registers the source. It refuses to start, with a message, unless the receiver settings and the app registration are
 * complete. Events carry no sender, so the source is trusted: the clientState check is the authentication. A transcript
 * notification runs its transcript job; a recording notification runs its recording job when OMC_MSGRAPH_STT_CMD is set;
 * any other notification is one plain event.
 */
export declare function createMsgraphSource(env: NodeJS.ProcessEnv): ChannelSourceFactory;
/** The retry waits of transcript jobs: the default three with OMC_MSGRAPH_TRANSCRIPT_RETRY=1, none otherwise. */
export declare function retryDelaysFrom(env: NodeJS.ProcessEnv): readonly number[];
