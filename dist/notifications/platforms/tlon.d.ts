/**
 * Tlon adapter (Urbit ships, Eyre channel API). Settings: OMC_TLON_URL (the ship's base URL; https, or http for a ship on
 * the local network), OMC_TLON_SHIP (the bot's own ship, e.g. ~zod), OMC_TLON_CODE (the ship's +code, used to log in),
 * OMC_TLON_TARGET (the ship whose direct messages carry the notifications). Inbound reads direct messages from the chat
 * firehose (app chat, path /v3); group chat is not read. Wire facts follow openclaw extensions/tlon (MIT):
 * src/urbit/auth.ts, src/urbit/channel-ops.ts, src/urbit/sse-client.ts and src/urbit/send.ts.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
export interface TlonSettings {
    url?: string;
    ship?: string;
    code?: string;
    target?: string;
}
export declare function tlonSettings(env?: NodeJS.ProcessEnv): TlonSettings;
/** The text of a story: the inline items of each verse, one verse per line. Other verse kinds carry no text here. */
export declare function tlonStoryText(content: unknown): string;
/**
 * The id, sender and text of one chat firehose event that is a direct message from another ship, or null for group chat,
 * the ship's own messages and messages without text.
 */
export declare function tlonDirectMessage(event: unknown, ownShip: string): {
    messageId: string;
    sender: string;
    text: string;
} | null;
/** The @ud text of the @da of `ms`, the form Tlon writs carry in their id: decimal digits grouped by threes with dots. */
export declare function tlonDaUd(ms: number): string;
export interface TlonInboundOptions {
    settings: {
        url: string;
        ship: string;
        code: string;
    };
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    senderAllowed: (senderId: string) => boolean;
}
/** Keeps one channel open until the signal aborts; a failed or ended channel is opened again after RETRY_MS. */
export declare function runTlonInbound(options: TlonInboundOptions): Promise<void>;
/**
 * Sends the notification as a direct message to OMC_TLON_TARGET: a login, one poke, then the ship's confirmation on the
 * event stream. The channel is deleted afterwards. The whole exchange is bounded by REQUEST_TIMEOUT_MS.
 */
export declare function sendTlon(payload: NotificationPayload, env?: NodeJS.ProcessEnv): Promise<NotificationResult>;
export declare const tlonAdapter: PlatformAdapter;
