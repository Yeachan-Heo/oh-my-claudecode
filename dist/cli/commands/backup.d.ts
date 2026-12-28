/**
 * `omc backup` - export, verify, restore and compare a copy of the OMC state and configuration.
 *
 * The archive format and its checks live in features/backup. This file resolves the locations
 * and prints the results.
 */
import { type BackupLocations } from '../../features/backup/index.js';
/** Where a backup command reads its locations from. Both default to the process; tests pass them. */
export interface BackupScope {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}
export interface BackupExportOptions extends BackupScope {
    out: string;
    includeLogs?: boolean;
    includeSecrets?: boolean;
}
export declare function resolveBackupLocations(scope?: BackupScope): BackupLocations;
/**
 * `omc backup export --out <file>`: writes a new archive (mode 0600); an existing file is not overwritten.
 * It fails, and writes nothing, when the state root holds no state file (a missing root must not
 * produce an archive that holds only the configuration), when `--out` is inside the state root, and
 * when the state or the archive would be over its limit (MAX_STATE_BYTES, MAX_ARCHIVE_BYTES).
 */
export declare function backupExportCommand(options: BackupExportOptions): Promise<number>;
export interface BackupVerifyOptions {
    expectedSha256?: string;
}
/** `omc backup verify <file>`: checks the chain, the seal and every record hash; exit code 1 on any failure. */
export declare function backupVerifyCommand(file: string, options?: BackupVerifyOptions): Promise<number>;
export interface BackupRestoreOptions extends BackupScope {
    destination: string;
    execute?: boolean;
}
/**
 * `omc backup restore <file> --destination <dir>`: the archive is checked first. Without --execute
 * only the plan is printed; nothing is written.
 */
export declare function backupRestoreCommand(file: string, options: BackupRestoreOptions): Promise<number>;
/**
 * `omc backup compare <a> <b>`: each side is an archive or a restored directory. Prints the paths
 * that are added (only in b), removed (only in a) or changed (SHA-256 differs), as JSON.
 */
export declare function backupCompareCommand(left: string, right: string): Promise<number>;
/** `omc backup receipt <dir>`: prints verified, incomplete or absent; the exit code is 0 only for verified. */
export declare function backupReceiptCommand(directory: string): Promise<number>;
