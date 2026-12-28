import type { ChannelToolDefinition } from './channel-sources.js';
/** A durable event is sent again at most this many times, then it moves to dead.jsonl. */
export declare const MAX_REDELIVERIES = 3;
export interface PendingChannelEvent {
    eventId: string;
    content: string;
    meta: Record<string, string | number>;
    redeliveries: number;
    /** The reply data of the source. It is not sent to the session. */
    reply?: unknown;
}
/**
 * The events of one durable source. An event waits in `pending.jsonl` from the moment it is sent until
 * the model acknowledges it with channel_ack.
 */
export declare class PendingChannelStore {
    private readonly dir;
    private readonly pendingPath;
    private readonly deadPath;
    constructor(dir: string);
    /** Stores the event as pending. Returns false, and stores nothing, when an event with this id is already pending. */
    append(event: Omit<PendingChannelEvent, 'redeliveries'>): boolean;
    /** Removes the event. Returns false when no pending event has this id. */
    ack(eventId: string): boolean;
    /**
     * Run once per server start, before new events. Each pending event counts one redelivery and is returned
     * for sending. An event that already has MAX_REDELIVERIES moves to dead.jsonl.
     */
    takeForRedelivery(): PendingChannelEvent[];
    private read;
    private write;
}
/** The channel_ack tool: acknowledges an event in whichever durable source sent it. */
export declare function channelAckTool(stores: readonly PendingChannelStore[]): ChannelToolDefinition;
