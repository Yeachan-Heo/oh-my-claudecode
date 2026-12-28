/**
 * WhatsApp adapter over Baileys, an unofficial multi-device client. It is optional: the package is an optionalDependency
 * and is loaded only when OMC_WHATSAPP=1. The session is stored under OMC_WHATSAPP_AUTH_DIR (default: the OMC state
 * directory); the first run writes a QR code for pairing to pairing-qr.txt there and logs its path. Inbound: messages
 * from allowed numbers that contain text. Outbound: text to OMC_WHATSAPP_HOME_CHANNEL (a JID such as 15551234567@s.whatsapp.net or a group JID).
 * Baileys is not an official WhatsApp API; the account can be restricted for automation, and this is stated in the
 * setup notes of the channel.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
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
    };
}
export interface BaileysSocket {
    ev: {
        on(event: string, listener: (payload: unknown) => void): void;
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
        participant?: unknown;
    };
    message?: {
        conversation?: unknown;
        extendedTextMessage?: {
            text?: unknown;
        };
    };
    pushName?: unknown;
}
/** The inbound message of one Baileys message, or null for messages that are not text from another account. */
export declare function whatsAppInbound(raw: RawWhatsAppMessage): InboundMessage | null;
/**
 * Keeps a Baileys session open and routes its messages to onMessage. Baileys does not reconnect a closed socket, and it
 * closes the socket after a pairing too, so every closure except a logout opens a new one. Returns on the signal or a logout.
 */
export declare function runWhatsAppInbound(options: {
    settings: WhatsAppSettings;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    senderAllowed: (senderId: string) => boolean;
    loadModule?: () => Promise<BaileysModule>;
    renderQr?: (data: string) => Promise<string>;
    reconnectDelayMs?: number;
}): Promise<void>;
/** Sends the notification to the home chat. */
export declare function sendWhatsApp(payload: NotificationPayload, env?: NodeJS.ProcessEnv, loadModule?: () => Promise<BaileysModule>): Promise<NotificationResult>;
export declare const whatsAppAdapter: PlatformAdapter;
export {};
