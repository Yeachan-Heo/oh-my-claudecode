/**
 * Google Chat adapter: receives Chat events from a Cloud Pub/Sub pull subscription and posts messages with the Chat
 * REST API. Settings come from the environment: OMC_GOOGLE_CHAT_SERVICE_ACCOUNT_FILE (path to the service account key
 * JSON), OMC_GOOGLE_CHAT_SUBSCRIPTION (projects/<project>/subscriptions/<name>), OMC_GOOGLE_CHAT_SPACE (spaces/<id>,
 * where notifications and pairing codes are posted). Senders are identified by email; the allow list is
 * OMC_GOOGLE_CHAT_ALLOWED_USERS. Every received Pub/Sub message is acknowledged, including the ones the gate drops.
 */
import type { InboundMessage } from "../inbound-router.js";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
/** Chat limits one text message to 4096 characters; the adapter splits at a smaller size, as the ntfy adapter does. */
export declare const GOOGLE_CHAT_MAX_MESSAGE_CHARS = 4000;
/** The function name of a choice button; a CARD_CLICKED event with this name carries the chosen label. */
export declare const GOOGLE_CHAT_CHOICE_FUNCTION = "omc_choice";
export interface GoogleChatSettings {
    serviceAccountFile: string;
    subscription: string;
    space: string;
}
export declare function googleChatSettings(env?: NodeJS.ProcessEnv): GoogleChatSettings | null;
/** Split text into parts of at most GOOGLE_CHAT_MAX_MESSAGE_CHARS characters, never inside a code point. */
export declare function splitForGoogleChat(text: string): string[];
interface ServiceAccountKey {
    client_email: string;
    private_key: string;
}
/** The RS256 JWT that asks Google for an access token of the service account. */
export declare function signServiceAccountAssertion(key: ServiceAccountKey, nowSeconds: number): string;
export declare function accessToken(file: string, fetchImpl?: typeof fetch, now?: () => number): Promise<string>;
/**
 * One card with a button per option, offered only when the message asks exactly one single-choice question. A click
 * sends the label alone, and the reply injection knows the options of the first question only, so with several
 * questions or a multi-select question the buttons would answer the wrong question. Those messages keep the text only.
 */
export declare function choiceCards(payload: NotificationPayload): unknown[];
/** Post the payload to the configured space as one or more messages; stops at the first failed post. Returns the name and thread of the last message posted. */
export declare function sendGoogleChat(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
/**
 * Map one Chat event, given as the base64 data of a Pub/Sub message, to an inbound message. MESSAGE events become the
 * text of the message; a click on a choice button becomes the chosen label, replying to the card message. Other
 * events, unparsable data and senders without an email give null.
 */
export declare function parseChatEvent(data: string, messageId: string): InboundMessage | null;
export interface GoogleChatInboundOptions {
    settings: GoogleChatSettings;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    fetchImpl?: typeof fetch;
    /** Waits between pulls; injected by tests. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}
/**
 * Pull the subscription until the signal aborts. Each received message is acknowledged, so a message the gate drops is
 * not redelivered; a message older than MAX_MESSAGE_AGE_MS is logged and not handed to onMessage. A 401, 403 or 404 ends the loop with one log line; other failures retry.
 */
export declare function runGoogleChatInbound(options: GoogleChatInboundOptions): Promise<void>;
export declare const googleChatAdapter: PlatformAdapter;
export {};
