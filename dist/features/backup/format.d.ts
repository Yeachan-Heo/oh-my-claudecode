import type { BackupFile, BackupHeader, EncodedBackup, ParsedBackup } from './types.js';
export declare function sha256Hex(data: Buffer | string): string;
/**
 * Encodes files as NDJSON: a header line, one `file` record per part, and a `seal` line.
 *
 * Every line after the header carries `prev`, the SHA-256 of the line before it, so each record
 * commits to everything before it. The seal's `chain_sha256` is the SHA-256 of the last record
 * line, which commits to the whole chain; it is also the archive's `archive_sha256`.
 *
 * The archive is refused, before the lines are joined into one string, when its text would be over `maxBytes` (the archive limit by default):
 * verify, restore and compare refuse such a file, so export must not write it.
 */
export declare function encodeBackup(header: BackupHeader, files: BackupFile[], maxBytes?: number): EncodedBackup;
/**
 * A path an archive may name: relative, '/'-separated, with no empty, '.' or '..' segment, no
 * backslash, no NUL and no drive letter. Restore writes only under such paths.
 */
export declare function isSafeArchivePath(path: string): boolean;
/** An archive that fails a check. The message names the first failing record, or the seal. */
export declare class BackupFormatError extends Error {
}
/**
 * Checks an archive and returns its files with parts joined. Checks run in archive order and stop
 * at the first failure: the header, then for each record its `prev` link, its content hash, its
 * path, its mode and its part order, then the seal's record count and chain hash. An archive
 * without a seal, or with data after it, fails.
 */
export declare function parseBackup(text: string): ParsedBackup;
