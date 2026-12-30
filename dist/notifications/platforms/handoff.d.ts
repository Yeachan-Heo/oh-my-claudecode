/**
 * Handoff gate of a chat adapter. Without handoff settings the adapter forwards every notification. With them,
 * a notification goes out when the presence command exits 0, and otherwise while the screen is locked or its state is
 * unknown; it is held only while the screen is unlocked. The gate is switched on by a whole number in
 * OMC_<ID>_HANDOFF_IDLE_SECONDS. That value is not read: the system gives no lock start to count from. The presence
 * command comes from OMC_<ID>_HANDOFF_PRESENCE_CMD.
 */
import { type ScreenLockReading } from "../../lib/presence.js";
export interface HandoffSettings {
    presenceCmd?: string;
}
export interface PresenceSensor {
    screenLock(): ScreenLockReading;
    presenceCommandOk(command: string): boolean;
}
/**
 * Wraps a sensor so that a probe runs again only after PROBE_REUSE_MS; the screen probe and each command have their own
 * answer. Used for one dispatch only: a held notification is not sent again, so a later one must read the lock anew.
 */
export declare function cachedPresenceSensor(sensor: PresenceSensor, now?: () => number): PresenceSensor;
export declare const defaultPresenceSensor: PresenceSensor;
/** Handoff settings of a platform, or undefined when handoff is not configured (forward only). */
export declare function handoffSettings(platform: string, env?: NodeJS.ProcessEnv): HandoffSettings | undefined;
/**
 * Whether a notification for the platform goes out now. Settings absent: always. Presence command exit 0: always.
 * Screen unlocked: never. Screen locked or state unknown: always.
 */
export declare function handoffAllows(platform: string, sensor?: PresenceSensor, env?: NodeJS.ProcessEnv): boolean;
