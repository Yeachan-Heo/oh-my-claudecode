/**
 * Twitch chat adapter. The chat is IRC over TLS (irc.chat.twitch.tv:6697 by default): the connection logs in with the
 * OAuth token, requests tags, joins the channel and reads PRIVMSG lines. Settings: OMC_TWITCH_TOKEN (the OAuth token,
 * with or without the oauth: prefix), OMC_TWITCH_NICK (the bot login), OMC_TWITCH_CHANNEL (channel name, with or
 * without #), OMC_TWITCH_HOST, OMC_TWITCH_PORT. The sender id is the lower-case login.
 */
import type { Socket } from "node:net";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
export interface TwitchSettings {
    token?: string;
    nick?: string;
    channel?: string;
    host: string;
    port: number;
}
export declare function twitchSettings(env?: NodeJS.ProcessEnv): TwitchSettings;
/** The sender and text of one channel PRIVMSG, or null for any other line. Tags are skipped. */
export declare function twitchPrivmsg(line: string, channel: string): {
    nick: string;
    text: string;
} | null;
export type TwitchConnect = (host: string, port: number) => Socket;
export interface TwitchInboundOptions {
    settings: TwitchSettings & {
        token: string;
        nick: string;
        channel: string;
    };
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    senderAllowed: (senderId: string) => boolean;
    connect?: TwitchConnect;
}
/** Keeps one chat session open until the signal aborts; a closed session is opened again after RETRY_MS. */
export declare function runTwitchInbound(options: TwitchInboundOptions): Promise<void>;
/**
 * Sends the notification to the channel on a short session: login, join, wait for the JOIN echo, one PRIVMSG per part,
 * then QUIT. The session is bounded by REQUEST_TIMEOUT_MS.
 */
export declare function sendTwitch(payload: NotificationPayload, env?: NodeJS.ProcessEnv, connect?: TwitchConnect): Promise<NotificationResult>;
export declare const twitchAdapter: PlatformAdapter;
