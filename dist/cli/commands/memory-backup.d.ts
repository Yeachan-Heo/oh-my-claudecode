import type { Command } from 'commander';
export interface MemoryBackupScope {
    project?: string;
    env?: NodeJS.ProcessEnv;
    now?: Date;
    /** Write only when the newest snapshot is at least one interval old (the session-start launch). */
    ifDue?: boolean;
    /** Restore a snapshot taken in another project (its project identifier differs from this project's). */
    otherProject?: boolean;
}
/** `omc memory backup run [--if-due]`: writes a snapshot now (or when due) and applies the retention. */
export declare function memoryBackupRunCommand(scope?: MemoryBackupScope): Promise<number>;
/** `omc memory backup list`: one line per snapshot, `BAD` when its verification fails. */
export declare function memoryBackupListCommand(scope?: MemoryBackupScope): Promise<number>;
/** `omc memory backup status`: exit 1 when there is no snapshot or the newest is older than two intervals. */
export declare function memoryBackupStatusCommand(scope?: MemoryBackupScope): Promise<number>;
/** `omc memory restore <snapshot>`: a pre-restore snapshot first, then the snapshot's memory set replaces the current one. */
export declare function memoryRestoreCommand(name: string, scope?: MemoryBackupScope): Promise<number>;
/** Registers `omc memory backup run|list|status` and `omc memory restore <snapshot>`. */
export declare function registerMemoryBackupCommands(memoryCmd: Command): void;
