/**
 * ClickClack adapter. Inbound: the realtime socket of OMC_CLICKCLACK_URL for the workspace OMC_CLICKCLACK_WORKSPACE,
 * opened with the bot token in the Authorization header. A message.created or thread.reply_created event carries the
 * message; the bot's own messages are dropped and the sender gate applies. Outbound: the message is posted to the channel
 * OMC_CLICKCLACK_HOME_CHANNEL through the REST API, as the reference client does; the socket is inbound only.
 * Settings: OMC_CLICKCLACK_URL, OMC_CLICKCLACK_TOKEN, OMC_CLICKCLACK_WORKSPACE, OMC_CLICKCLACK_BOT_USER_ID (optional),
 * OMC_CLICKCLACK_HOME_CHANNEL.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { type WsOptions } from "./ws-client.js";
export interface ClickClackSettings {
    baseUrl?: string;
    token?: string;
    workspace?: string;
    botUserId?: string;
    homeChannel?: string;
}
export declare function clickclackSettings(env?: NodeJS.ProcessEnv): ClickClackSettings;
/** The inbound message of one realtime event, or null for an event that is not a new message to answer. */
export declare function clickclackInbound(eventText: string, botUserId?: string): InboundMessage | null;
export interface ClickClackInboundOptions {
    settings: ClickClackSettings & {
        baseUrl: string;
        token: string;
        workspace: string;
    };
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    senderAllowed: (senderId: string) => boolean;
    connect?: WsOptions["connect"];
}
/** Keeps one realtime connection open until the signal aborts; a closed connection is reopened after RETRY_MS. */
export declare function runClickClackInbound(options: ClickClackInboundOptions): Promise<void>;
/** Posts the notification to the home channel. */
export declare function sendClickClack(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
export declare const clickclackAdapter: PlatformAdapter;
