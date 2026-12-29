/**
 * Matrix adapter: publishes notifications to one room through the client-server API and reads /sync for inbound
 * messages. Settings come from the environment: OMC_MATRIX_HOMESERVER_URL, OMC_MATRIX_TOKEN (access token),
 * OMC_MATRIX_ROOM_ID (room that receives notifications), OMC_MATRIX_E2EE_MODE (off, optional or required).
 * Only "off" has an encrypted-room path in this build: "required" refuses to run, "optional" runs unencrypted with a warning.
 * In rooms the bot answers only when mentioned or when replied to one of its notifications; direct messages always count. A thumbs up or down on an approval
 * notification is an approval decision. The sync position is stored, so a restart resumes from it.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
export type MatrixE2eeMode = "off" | "optional" | "required";
export interface MatrixSettings {
    homeserverUrl: string;
    token: string;
    roomId?: string;
    e2eeMode: MatrixE2eeMode;
}
/** Settings from the environment, or null when the homeserver or the token is not set. Throws on an unknown E2EE mode. */
export declare function matrixSettings(env?: NodeJS.ProcessEnv): MatrixSettings | null;
export type EncryptionCheck = {
    ok: true;
    warning?: string;
} | {
    ok: false;
    error: string;
};
/** The E2EE mode decides whether the adapter may run: required refuses, optional runs with a warning. */
export declare function matrixEncryptionCheck(settings: Pick<MatrixSettings, "e2eeMode">): EncryptionCheck;
/** A thumbs up approves and a thumbs down denies; the variation selector is ignored. */
export declare function reactionDecision(key: string): "approve" | "deny" | null;
/** Publish the payload to the notification room; a single publication with the event id as the message id. */
export declare function sendMatrix(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
/** Where the sync position is kept between runs; it holds no credential. */
export declare function matrixSyncStorePath(): string;
/** The stored sync position, with the homeserver and the account it was read from: another pair starts a new baseline. */
export interface MatrixSyncPosition {
    homeserverUrl: string;
    userId: string;
    since: string;
}
export interface MatrixSyncStore {
    load(): MatrixSyncPosition | undefined;
    save(position: MatrixSyncPosition): void;
    /** Forgets the stored position, so the next sync is a new baseline. */
    clear(): void;
}
export declare function fileSyncStore(path?: string): MatrixSyncStore;
export interface MatrixInboundOptions {
    settings: MatrixSettings;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    syncStore: MatrixSyncStore;
    /** True for the id of a message that is an approval notification; reactions on other messages are dropped. */
    isApprovalTarget: (eventId: string) => boolean;
    /** True for the id of a message this adapter sent as a notification; a reply to one counts as addressed to the bot. */
    isNotificationReply?: (eventId: string) => boolean;
    fetchImpl?: typeof fetch;
    /** Waits between retries; injected by tests. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}
/**
 * Read /sync until the signal aborts. The first sync without a stored position is a baseline: its timeline is not
 * delivered. Later syncs resume from the stored position, so messages sent while OMC was stopped are read on restart.
 * A 401 or 403 ends the loop with one log line; other failures retry after RETRY_DELAYS_MS.
 */
export declare function runMatrixInbound(options: MatrixInboundOptions): Promise<void>;
export declare const matrixAdapter: PlatformAdapter;
