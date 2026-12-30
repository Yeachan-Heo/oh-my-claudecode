/**
 * Pairing of an unknown chat sender. The first message from a sender that is not allowed gets a pairing code; the
 * code is sent through the adapter's send to the owner. `omc notify pair approve <platform> <code>` adds the sender to
 * the platform's allow file (0600) and drops the code. A wrong code changes nothing.
 *
 * Limits per platform: at most PAIRING_MAX_PENDING pending codes, each valid for PAIRING_WINDOW_MS; a sender gets at
 * most one pairing message per PAIRING_WINDOW_MS. A full list refuses new senders until a code expires or is approved.
 */
import type { NotificationResult } from "../types.js";
import type { PlatformAdapter } from "./registry.js";
export declare const PAIRING_CODE_LENGTH = 6;
export declare const PAIRING_MAX_PENDING = 10;
/** A pending code expires, and a sender is sent at most one pairing message, within this window (milliseconds). */
export declare const PAIRING_WINDOW_MS: number;
export interface PairingPaths {
    pendingFile: string;
    allowFile: string;
}
export declare function pairingPaths(platform: string): PairingPaths;
/**
 * The pairing code of a sender. A sender that already has a pending code gets the same one back with created false.
 * Returns null when the platform's pending list is full or the sender was sent a pairing message within the window.
 */
export declare function issuePairingCode(platform: string, senderId: string, paths?: PairingPaths, now?: number): {
    code: string;
    created: boolean;
} | null;
export type ApprovalResult = {
    ok: true;
    senderId: string;
} | {
    ok: false;
    error: string;
};
/**
 * Add the sender of a pending code to the allow file. An unknown or expired code is refused and leaves every file
 * unchanged.
 */
export declare function approvePairing(platform: string, code: string, paths?: PairingPaths, now?: number): ApprovalResult;
/**
 * Send the pairing code for a sender that is not allowed. A repeat within the window, or a full pending list, returns
 * null so an unknown sender cannot flood the owner.
 */
export declare function requestPairing(adapter: PlatformAdapter, senderId: string, paths?: PairingPaths, now?: number): Promise<NotificationResult | null>;
