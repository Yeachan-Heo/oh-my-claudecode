import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { type LeaseOwner } from './channel-lease.js';
import { type RunChannelServerOptions } from './channel-server.js';
import { type RegisteredChannelSource } from './channel-sources.js';
/** Which registered sources this process starts. Built before the server exists, so the instructions can name them. */
export interface ChannelSourcePlan {
    readonly omcRoot: string;
    readonly owner: LeaseOwner;
    readonly started: readonly RegisteredChannelSource[];
    /** Singleton sources whose lease a live session already holds. */
    readonly heldElsewhere: readonly string[];
    /** Singleton sources this process holds the lease of. */
    readonly leases: readonly {
        name: string;
        path: string;
    }[];
    readonly unknown: readonly string[];
}
export interface ChannelRuntime {
    /** Events the sender gate dropped since start. */
    dropped(): number;
    /** Stops the sources, waits for their factories to end, then releases the leases. */
    close(): Promise<void>;
}
export declare function planChannelSources(names: readonly string[], options: {
    omcRoot: string;
    owner?: LeaseOwner;
}): ChannelSourcePlan;
/**
 * The plan for the names that OMC_CHANNEL_SOURCES lists in `env`: the inbox when it is unset. Without OMC_CHANNEL=1 the
 * session does not take channel events, so no source starts and no lease is taken.
 */
export declare function planChannelSourcesFromEnv(env: {
    readonly OMC_CHANNEL?: string;
    readonly OMC_CHANNEL_SOURCES?: string;
}, options: {
    omcRoot: string;
    owner?: LeaseOwner;
}): ChannelSourcePlan;
/** Instruction lines for the server: sources another session holds, and how to acknowledge durable events. */
export declare function sourceInstructions(plan: ChannelSourcePlan): string[];
/**
 * Runs the factory of each planned source and keeps the leases of singleton sources.
 * Call after the server is connected: events are sent as they come.
 * `allowedSenders` holds the OMC_CHANNEL_ALLOWED_SENDERS entries.
 */
export declare function startChannelSources(server: Server, plan: ChannelSourcePlan, options: {
    allowedSenders: ReadonlySet<string>;
}): ChannelRuntime;
/**
 * Registers the inbox source: the file queue that `omc watch comments --sink channel` writes. It starts unless OMC_CHANNEL_SOURCES
 * is set without it. It is delivered directly, not through emit, so the sender gate does not see its events. Call once per process.
 */
export declare function registerInboxSource(): void;
/**
 * Serves the channel until the process ends. The sources of `plan` start when the client sends notifications/initialized,
 * and stop, releasing their leases, when the server shuts down. Resolves with the shutdown reason.
 */
export declare function runChannelSources(options: {
    plan: ChannelSourcePlan;
    transport: RunChannelServerOptions['transport'];
    allowedSenders: ReadonlySet<string>;
    processRef?: RunChannelServerOptions['processRef'];
    /** Runs once on the new server, before it connects: the place to register extra tools. */
    configure?: (server: Server) => void;
}): Promise<string>;
