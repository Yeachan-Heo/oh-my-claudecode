/** One file of a backup: its archive path, permission bits and bytes. */
export interface BackupFile {
  /** '/'-separated path relative to the archive root; see isSafeArchivePath. */
  path: string;
  /** Permission bits (mode & 0o777). */
  mode: number;
  data: Buffer;
}

/** The header fields a backup records about its source; the format tag is added on encoding. */
export interface BackupHeader {
  createdAt: string;
  omcVersion: string;
  projectId: string;
  /** The checkout identity the backup was taken in, as checkoutIdentityOf names it (`.` or `worktrees/<name>`), when the backup is per checkout (memory snapshots). Absent otherwise. */
  checkout?: string;
  /**
   * The SHA-256 (hex) of the realpath of the common git directory of the repository the backup was taken in, when git can name it. A checkout
   * of a memory snapshot is judged gone only in the repository whose digest matches. Absent on backups written before the field existed.
   */
  gitCommonDirSha256?: string;
}

/** The places a backup reads from. */
export interface BackupLocations {
  /** The OMC state root (`.omc`, or the centralized directory). */
  omcRoot: string;
  /** `.omc-config.json` in the Claude Code config directory; it holds the notification tokens. */
  claudeConfigFile: string;
  /** The user configuration file (`getConfigPaths().user`). */
  userConfigFile: string;
  /** The project configuration file (`getConfigPaths().project`). */
  projectConfigFile: string;
}

export interface CollectOptions {
  includeLogs: boolean;
  includeSecrets: boolean;
}

export interface EncodedBackup {
  text: string;
  archiveSha256: string;
  /** The number of file records, parts included. */
  records: number;
}

/** A checked archive: its header, its files with parts joined, and its `archive_sha256`. */
export interface ParsedBackup {
  header: BackupHeader;
  files: BackupFile[];
  archiveSha256: string;
}
