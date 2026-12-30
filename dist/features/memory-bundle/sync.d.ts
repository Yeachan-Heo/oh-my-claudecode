export interface SyncOptions {
    projectRoot: string;
    /** The shared folder. */
    dir: string;
    push: boolean;
    pull: boolean;
    now?: Date;
}
export interface SyncReport {
    /** Files written locally (pushed files and imported elements) and conflict copies kept. */
    changed: number;
    pulled: Array<{
        device: string;
        written: number;
        unchanged: number;
        conflicts: number;
    }>;
    rejected: Array<{
        device: string;
        reason: string;
    }>;
    pushed: number;
    /** Notices: a device id that came from another host, and parts of a bundle that were not imported. */
    warnings: string[];
    /** 0 when every bundle was accepted, 2 when one was rejected. */
    code: 0 | 2;
}
export interface DeviceIdentity {
    id: string;
    /** Set when a device id was recorded on another host and a new one is made. */
    warning?: string;
}
/**
 * The random id of this device, created once under the state root and bound to the host it was made on. A project copied to another
 * host (with its state folder) gets a new id there, so the two devices do not share one folder.
 */
export declare function deviceIdOf(projectRoot: string): DeviceIdentity;
/** Synchronises with the shared folder. Pulls first, so the push carries what was pulled. */
export declare function syncMemory(options: SyncOptions): Promise<SyncReport>;
