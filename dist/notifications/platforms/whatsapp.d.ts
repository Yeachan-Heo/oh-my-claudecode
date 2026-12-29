/**
 * WhatsApp adapter over Baileys, an unofficial multi-device client. It is optional: the package is an optionalDependency
 * and is loaded only when OMC_WHATSAPP=1. The session is stored under OMC_WHATSAPP_AUTH_DIR (default: the OMC state
 * directory). A session without credentials pairs by QR code: the code is drawn with text blocks to pairing-qr.txt in
 * that directory (owner-only) and the log names the path; the file is removed when the connection opens or closes. Inbound:
 * text messages from one-to-one chats, handed to the listener, whose sender gate and pairing decide who gets an answer.
 * Group, status, broadcast and newsletter messages are dropped: their author is not someone who wrote to the bot, and a
 * pairing code must not be sent for that author.
 * Outbound: text to OMC_WHATSAPP_HOME_CHANNEL (a JID such as 15551234567@s.whatsapp.net or a group JID).
 * Baileys is not an official WhatsApp API; the account can be restricted for automation. The adapter neither connects
 * nor sends until the owner has accepted that risk with `omc setup whatsapp --accept-ban-risk` (whatsapp-consent.ts).
 *
 * Limit of sending: a send opens a second socket on the same auth directory. Baileys maps the stream "conflict" to
 * connectionReplaced (440), so while the send socket is open the inbound socket is replaced and closed. The inbound
 * side then reconnects after a pause, which replaces the send socket if it is still open. Inbound is down for that
 * pause. This is read from the Baileys 7.0.0-rc14 source and was not checked on a live account. The adapter adds no
 * IPC between the send and the listener; the limit is documented in docs/NOTIFICATIONS.md.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
/** Longest text sent in one WhatsApp message; longer text is sent as several messages. */
export declare const WHATSAPP_MAX_TEXT_CHARS = 4096;
export interface WhatsAppSettings {
    authDir: string;
    homeChannel?: string;
}
export declare function whatsAppSettings(env?: NodeJS.ProcessEnv): WhatsAppSettings;
/** The Baileys surface the adapter uses. Typed here so this module needs no compile-time import of the package. */
export interface BaileysModule {
    makeWASocket(options: Record<string, unknown>): BaileysSocket;
    useMultiFileAuthState(folder: string): Promise<{
        state: unknown;
        saveCreds: () => Promise<void>;
    }>;
    DisconnectReason: {
        loggedOut: number;
        restartRequired: number;
        forbidden: number;
        multideviceMismatch: number;
    };
}
export interface BaileysSocket {
    ev: {
        on(event: string, listener: (payload: unknown) => void): void;
        removeAllListeners(event: string): void;
    };
    sendMessage(jid: string, content: {
        text: string;
    }): Promise<unknown>;
    end(reason?: unknown): void;
}
interface RawWhatsAppMessage {
    key?: {
        remoteJid?: unknown;
        fromMe?: unknown;
        id?: unknown;
    };
    message?: {
        conversation?: unknown;
        extendedTextMessage?: {
            text?: unknown;
        };
    };
    pushName?: unknown;
}
/** The inbound message of one Baileys message, or null for own messages, non-text content and chats other than one-to-one. */
export declare function whatsAppInbound(raw: RawWhatsAppMessage): InboundMessage | null;
/** The pause before a reconnect after `failures` failed connections in a row: 1 s, 2 s, 4 s, ... capped at one minute. */
export declare function whatsAppReconnectDelay(failures: number): number;
/**
 * Keeps the Baileys session connected until the signal aborts or WhatsApp refuses it: a logout (401), a forbidden (403)
 * or a multidevice mismatch (411) is not retried. A close with any other code reconnects after a pause that doubles with
 * each failed connection, and the pause starts again at one second only after a connection that stayed open for a minute.
 * Baileys closes the socket after a scan and expects a new one at once, so a restart request (515) has no pause when it is
 * the first of such closes in a row or follows a connection that stayed open for a minute.
 */
export declare function runWhatsAppInbound(options: {
    settings: WhatsAppSettings;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    loadModule?: () => Promise<BaileysModule>;
    renderQr?: (data: string) => Promise<string>;
}): Promise<void>;
/** The text in parts of at most WHATSAPP_MAX_TEXT_CHARS characters, never inside a code point. */
export declare function splitForWhatsApp(text: string): string[];
/** Sends the notification to the home chat. */
export declare function sendWhatsApp(payload: NotificationPayload, env?: NodeJS.ProcessEnv, loadModule?: () => Promise<BaileysModule>): Promise<NotificationResult>;
export declare const whatsAppAdapter: PlatformAdapter;
export {};
