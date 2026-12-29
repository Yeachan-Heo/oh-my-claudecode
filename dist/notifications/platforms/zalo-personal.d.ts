/**
 * Zalo personal-account adapter over zca-js, an unofficial client for the personal Zalo API. It is optional: the package
 * is an optionalDependency and is loaded only when OMC_ZALO_PERSONAL=1. The session credentials are kept under
 * OMC_ZALO_PERSONAL_AUTH_DIR (default: the OMC state directory); the first run pairs with a QR code, written to pairing-qr.png
 * in that directory (owner-only) and logged by path. Inbound: user and group messages with text, from any sender; the
 * listener's sender gate and pairing decide who gets an answer. Outbound: text to OMC_ZALO_PERSONAL_HOME_CHANNEL
 * (a thread id), with the thread type set by OMC_ZALO_PERSONAL_HOME_TYPE ("user" or "group", default "user").
 * zca-js is not an official Zalo API; the account can be restricted for automation, and this is stated in the setup notes.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
export interface ZaloPersonalSettings {
    authDir: string;
    homeChannel?: string;
    homeType: "user" | "group";
}
export declare function zaloPersonalSettings(env?: NodeJS.ProcessEnv): ZaloPersonalSettings;
/** The zca-js surface the adapter uses. Typed here so this module needs no compile-time import of the package. */
export interface ZcaModule {
    Zalo: new (options?: Record<string, unknown>) => {
        loginQR(options?: Record<string, unknown>, callback?: (event: LoginEvent) => unknown): Promise<ZcaApi>;
        login(credentials: StoredCredentials): Promise<ZcaApi>;
    };
    ThreadType: {
        User: number;
        Group: number;
    };
}
/**
 * The zca-js login-QR events the adapter uses: the code to scan (QRCodeGenerated, 0; data.image is the PNG as base64,
 * without its data-URL prefix), an expired code (QRCodeExpired, 1; actions.retry asks for a new one) and the session
 * credentials (GotLoginInfo, 4).
 */
export interface LoginEvent {
    type: number;
    data?: {
        image: string;
    } | StoredCredentials | null;
    actions?: {
        retry: () => unknown;
        abort: () => unknown;
    };
}
/** What zca-js needs to log in again without a QR scan: the device id, the cookie jar and the user agent. */
export interface StoredCredentials {
    imei: string;
    cookie: unknown;
    userAgent: string;
}
export interface ZcaApi {
    listener: {
        on(event: "message", handler: (message: unknown) => void): void;
        on(event: "error", handler: (error: unknown) => void): void;
        start(options?: {
            retryOnClose?: boolean;
        }): void;
        stop(): void;
    };
    sendMessage(message: string, threadId: string, type?: number): Promise<unknown>;
}
interface RawZaloMessage {
    type?: unknown;
    isSelf?: unknown;
    threadId?: unknown;
    data?: {
        msgId?: unknown;
        content?: unknown;
        dName?: unknown;
        uidFrom?: unknown;
    };
}
/** The inbound message of one zca-js message event, or null for own messages and non-text content. */
export declare function zaloPersonalInbound(raw: RawZaloMessage): InboundMessage | null;
export declare function runZaloPersonalInbound(options: {
    settings: ZaloPersonalSettings;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    loadModule?: () => Promise<ZcaModule>;
}): Promise<void>;
/** Sends the notification to the home thread through a logged-in session. */
export declare function sendZaloPersonal(payload: NotificationPayload, env?: NodeJS.ProcessEnv, loadModule?: () => Promise<ZcaModule>): Promise<NotificationResult>;
export declare const zaloPersonalAdapter: PlatformAdapter;
export {};
