import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
/** One event from a source. `sender` is the account that wrote it, when the source knows one. */
export interface ChannelEvent {
    content: string;
    /** Sent without framing, so keep values short. A source must not put external free text here. */
    meta?: Record<string, string | number>;
    sender?: string;
    eventId?: string;
    /** What the source needs to reply to this event. A durable source gets it back through restoreReply after a restart. */
    reply?: unknown;
}
export interface ChannelToolDefinition {
    name: string;
    description: string;
    inputSchema: {
        type: 'object';
        properties: Record<string, {
            type: string;
            description?: string;
        }>;
        required?: string[];
    };
    handler: (args: Record<string, unknown>) => Promise<string>;
}
export interface ChannelSourceContext {
    readonly omcRoot: string;
    readonly server: Server;
    readonly signal: AbortSignal;
    /** Gates the event, stores it when the source is durable, and sends it. Resolves to false when the gate drops it. */
    emit(event: ChannelEvent): Promise<boolean>;
    /** Whether the sender gate admits this sender for this source. A source checks it before it writes anything for a sender. */
    admits?(sender: string): boolean;
    registerTool(tool: ChannelToolDefinition): void;
}
export type ChannelSourceFactory = (ctx: ChannelSourceContext) => void | Promise<void>;
export interface ChannelSourceOptions {
    /** Only one session runs this source; the others skip it. */
    singleton?: boolean;
    /** Events wait in a pending file until the model acknowledges them with channel_ack. Requires singleton. */
    durable?: boolean;
    /** Events without a sender pass the gate. Use it for sources that only write local data. */
    trusted?: boolean;
    /**
     * Directory of the source's state: the singleton lease (`<name>.lease`) and the pending events of a durable source.
     * Omitted, the lease is state/channel/<name>.lease under the OMC root and the pending events are in state/channel/<name>.
     */
    stateDir?: () => string;
    /** Takes back the reply data of a pending event before the event is sent again. */
    restoreReply?: (chatId: string, reply: unknown) => void;
}
type OptionalSourceOption = 'stateDir' | 'restoreReply';
export interface RegisteredChannelSource extends Required<Omit<ChannelSourceOptions, OptionalSourceOption>>, Pick<ChannelSourceOptions, OptionalSourceOption> {
    name: string;
    factory: ChannelSourceFactory;
}
export declare function registerChannelSource(name: string, factory: ChannelSourceFactory, options?: ChannelSourceOptions): void;
export declare function getChannelSource(name: string): RegisteredChannelSource | undefined;
/** Splits the OMC_CHANNEL_SOURCES value. Empty entries are dropped. */
export declare function parseChannelSourceList(value: string | undefined): string[];
/** The source names the server starts. Unset means the inbox, as the server ran it before sources existed; an empty value starts none. */
export declare function channelSourceNames(value: string | undefined): string[];
export {};
