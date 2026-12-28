import { type BackupFile } from '../backup/index.js';
export interface MemoryBackupSettings {
    /** Snapshots kept of each kind (regular and pre-restore). */
    retain: number;
    /** Hours between two snapshots taken at session start. */
    intervalHours: number;
}
/** OMC_MEMORY_BACKUP_RETAIN (default 7) and OMC_MEMORY_BACKUP_INTERVAL_HOURS (default 24). */
export declare function memoryBackupSettings(env?: NodeJS.ProcessEnv): MemoryBackupSettings;
/** Whether automatic snapshots at session start are on (OMC_MEMORY_BACKUP=1). */
export declare function backupSwitchOn(env?: NodeJS.ProcessEnv): boolean;
/** The snapshot name of an instant: its ISO time with `:` and `.` replaced, so it is a file name. Sorts in time order. */
export declare function snapshotName(at: Date): string;
/** The time of a snapshot name (with or without the pre-restore prefix), in epoch milliseconds, or null for another name. */
export declare function snapshotTime(name: string): number | null;
export declare function snapshotDir(omcRoot: string): string;
export interface SnapshotFile {
    /** The snapshot name, as `backup list` prints it. */
    name: string;
    path: string;
    time: number;
    preRestore: boolean;
}
/** The snapshots of a project, newest first. */
export declare function listSnapshotFiles(omcRoot: string): SnapshotFile[];
/** The files of the memory set as they are now, by their archive path. Reads the events database through VACUUM INTO. */
export declare function collectMemorySet(directory: string): BackupFile[];
export interface RunBackupOptions {
    projectRoot: string;
    env?: NodeJS.ProcessEnv;
    now?: Date;
    prefix?: 'pre-restore-' | '';
}
export interface RunBackupResult {
    name: string;
    path: string;
    records: number;
    files: number;
}
/** Writes a snapshot of the memory set and applies the retention. The snapshot name is the time, so it must be new. */
export declare function runMemoryBackup(options: RunBackupOptions): RunBackupResult;
/**
 * Writes a snapshot only when the newest regular one is at least one interval old. The check runs under the snapshot lock, so sessions
 * that start together take one snapshot between them. Returns null when no snapshot was due.
 */
export declare function runMemoryBackupIfDue(options: RunBackupOptions): RunBackupResult | null;
export interface SnapshotStatus {
    name: string;
    bad: boolean;
    reason?: string;
}
/** Every snapshot of the project, newest first, with whether its verification passes. */
export declare function listMemoryBackups(directory: string): SnapshotStatus[];
export interface BackupStatusReport {
    switchOn: boolean;
    newest: string | null;
    /** True when the newest snapshot fails its verification. */
    newestBad: boolean;
    ageHours: number | null;
    intervalHours: number;
    /** True when there is no regular snapshot, the newest is older than two intervals, or it fails its verification. */
    stale: boolean;
}
export declare function memoryBackupStatus(directory: string, env?: NodeJS.ProcessEnv, now?: Date): BackupStatusReport;
export interface RestoreResult {
    restored: number;
    removed: number;
    preRestore: string;
}
/**
 * Restores the memory set from a snapshot: first a pre-restore snapshot of the current state, then the files the snapshot holds are
 * written and the memory files it does not hold are removed. The snapshot is verified before anything is written.
 */
export declare function restoreMemoryBackup(options: {
    projectRoot: string;
    name: string;
    env?: NodeJS.ProcessEnv;
    now?: Date;
    /** Restore a snapshot taken in another project (its project identifier differs). */
    otherProject?: boolean;
}): Promise<RestoreResult>;
