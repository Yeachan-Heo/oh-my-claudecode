/**
 * LINE adapter: receives chat messages on a webhook (POST /line/webhook on 127.0.0.1:8646) and sends notifications
 * with the Messaging API. Settings come from the environment: OMC_LINE_CHANNEL_ACCESS_TOKEN, OMC_LINE_CHANNEL_SECRET
 * (X-Line-Signature is the base64 HMAC-SHA256 of the body), OMC_LINE_HOME_CHANNEL (push target of notifications that
 * answer no waiting message), OMC_LINE_ALLOWED_GROUPS (group and room ids; groups and rooms are accepted only from this
 * list), OMC_LINE_SLOW_RESPONSE_THRESHOLD (seconds before the "Get answer" button, default 45, 0 disables the button).
 *
 * A message is answered with its reply token, which is single-use and lasts about a minute. A slow answer shows a
 * button instead; tapping it delivers the answer with the token of the postback. The Push API is the fallback when no
 * token is left. Each waiting message is an entry in a state file shared by the hook process (sendLine) and the
 * listener (runLineInbound): PENDING -> READY -> DELIVERING -> DELIVERED, or ERROR when no delivery succeeded. Whoever
 * delivers an answer claims it first (READY -> DELIVERING), so the hook and the listener never send the same answer twice.
 * An entry is kept for an hour after its last change. An entry is made only for a message the daemon accepted into a
 * route, and it names that route's session: a session-idle answers the oldest waiting entry of its own session and nothing
 * else. Reply tokens are kept in the listener's memory only.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
export declare const LINE_WEBHOOK_PORT = 8646;
/** A reply token lasts about a minute; the margin keeps a reply from going out with an expired token. */
export declare const REPLY_TOKEN_MAX_AGE_MS = 55000;
export interface LineSettings {
    accessToken?: string;
    channelSecret?: string;
    homeChannel?: string;
    allowedGroups: string[];
    /** Milliseconds before the answer button is offered; 0 disables the button. */
    slowResponseMs: number;
}
export declare function lineSettings(env?: NodeJS.ProcessEnv): LineSettings;
export declare function lineStatePath(): string;
/** The signature LINE sends in X-Line-Signature for a body. */
export declare function lineSignature(body: Buffer, channelSecret: string): string;
export declare function verifyLineSignature(body: Buffer, signature: string | undefined, channelSecret: string): boolean;
export interface LineTextMessage {
    type: "text";
    text: string;
}
/** Split an answer into text messages of at most 5000 characters, at most five; a longer answer ends in "…". */
export declare function splitForLine(text: string): LineTextMessage[];
/**
 * Send a notification. A session-idle answer goes to the oldest waiting message of its own session, or of its own pane when that entry names no session. Everything else,
 * and a session with no waiting message, goes to the home channel. An answer whose reply token has expired and whose
 * button was never shown is pushed at once.
 */
export declare function sendLine(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, stateFile?: string, now?: () => number): Promise<NotificationResult>;
export interface LineInboundOptions {
    settings: LineSettings & {
        accessToken: string;
        channelSecret: string;
    };
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    senderAllowed: (senderId: string) => boolean;
    fetchImpl?: typeof fetch;
    stateFile?: string;
    port?: number;
    host?: string;
    now?: () => number;
    /** Interval of the answer delivery check, in milliseconds; tests shorten it. */
    tickMs?: number;
    onListening?: (port: number) => void;
}
/**
 * Serve the webhook until the signal aborts. A request with a bad signature gets 401 and nothing is read from it.
 * A verified request is answered 200 at once; its events are handled after the answer.
 */
export declare function runLineInbound(options: LineInboundOptions): Promise<void>;
export declare const lineAdapter: PlatformAdapter;
