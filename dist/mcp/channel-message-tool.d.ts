/**
 * The message_channel tool of the channel server. It is registered only when OMC_CHANNEL_MESSAGE_TOOL=1 (the server
 * process reads the switch). The actions are in notifications/channel-actions.ts.
 */
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { type HttpClient } from '../notifications/channel-transports.js';
import type { NotificationConfig } from '../notifications/types.js';
import type { ChannelToolDefinition } from './channel-sources.js';
export interface MessageChannelDeps {
    config: () => NotificationConfig | null;
    http: HttpClient;
}
export declare function messageChannelTool(deps: MessageChannelDeps): ChannelToolDefinition;
/** Registers message_channel on a channel server when OMC_CHANNEL_MESSAGE_TOOL=1. The channel server entry calls this. */
export declare function registerMessageChannelTool(server: Server, env?: NodeJS.ProcessEnv): void;
