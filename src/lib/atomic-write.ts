/**
 * Atomic, durable file writes for oh-my-claudecode.
 * Self-contained module with no external dependencies.
 */

import * as fs from "fs/promises";
import * as fsSync from "fs";
import * as path from "path";
import * as crypto from "crypto";

/** Optional basename-based backend for an already-open directory. */
export interface AtomicWriteOperations {
  open(name: string, flags: number, mode?: number): number;
  lstat(name: string): Pick<fsSync.Stats, "dev" | "ino" | "mode" | "nlink" | "isFile">;
  rename(source: string, destination: string): void;
  unlink(name: string): void;
  link(source: string, destination: string): void;
  sync(): void;
}

/**
 * Create directory recursively (inline implementation).
 * Ensures parent directories exist before creating the target directory.
 *
 * @param dir Directory path to create
 */
export function ensureDirSync(dir: string): void {
  if (fsSync.existsSync(dir)) {
    return;
  }

  try {
    fsSync.mkdirSync(dir, { recursive: true });
  } catch (err) {
    // If directory was created by another process between exists check and mkdir,
    // that's fine - verify it exists now
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return;
    }
    throw err;
  }
}

/** Check if an error code should trigger a rename retry on Windows. */
function shouldRetryRename(error: unknown): boolean {
  if (process.platform !== "win32") {
    return false;
  }
  const err = error as NodeJS.ErrnoException;
  return err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES";
}

/** Retry a synchronous rename operation on Windows with bounded backoff. */
function renameSyncWithRetry(
  tempPath: string,
  filePath: string,
  renameImpl: (src: string, dst: string) => void,
  maxAttempts: number = 10,
  delayMs: number = 3,
): void {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      renameImpl(tempPath, filePath);
      return;
    } catch (error) {
      if (!shouldRetryRename(error)) {
        throw error;
      }
      lastError = error as Error;
      if (attempt < maxAttempts - 1) {
        // Use Atomics.wait for synchronous sleep on Windows
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
        } catch {
          // Atomics.wait may fail in some contexts; ignore and retry immediately
        }
      }
    }
  }
  if (lastError) {
    throw lastError;
  }
}

/** Retry an asynchronous rename operation on Windows with bounded backoff. */
async function renameWithRetry(
  tempPath: string,
  filePath: string,
  maxAttempts: number = 10,
  delayMs: number = 3,
): Promise<void> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await fs.rename(tempPath, filePath);
      return;
    } catch (error) {
      if (!shouldRetryRename(error)) {
        throw error;
      }
      lastError = error as Error;
      if (attempt < maxAttempts - 1) {
        // Use setTimeout for async sleep
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  if (lastError) {
    throw lastError;
  }
}

/** Write every byte. A `position` writes from that file offset; without it the descriptor's cursor is used. */
function writeAllSync(
  fd: number,
  content: string | Uint8Array,
  label: string,
  position: number | null = null,
): void {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf-8") : Buffer.from(content);
  let offset = 0;
  while (offset < bytes.length) {
    const written = fsSync.writeSync(
      fd,
      bytes,
      offset,
      bytes.length - offset,
      position === null ? null : position + offset,
    );
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error(`${label} made no progress`);
    }
    offset += written;
  }
  if (fsSync.fstatSync(fd).size !== bytes.length) {
    throw new Error(`${label} size verification failed`);
  }
}

/** Errno codes meaning the filesystem cannot change Unix permissions (DrvFs, exFAT, some shares). */
const MODE_UNSUPPORTED_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL"]);

/**
 * Decide whether the filesystem enforces Unix modes for this temp file. A file already
 * at mode 0600 keeps the check. Any other mode is probed with a chmod to 0600: when the
 * chmod is refused with an unsupported-filesystem code, or leaves the mode unchanged,
 * the filesystem does not enforce modes and the check is skipped for this file.
 * When the chmod DOES change the mode, the filesystem enforces modes, so the mode we
 * found was set after creation (by someone other than us). The probe restores that
 * mode instead of keeping its repair, so the verification refuses the file.
 */
function privateModeEnforced(fd: number): boolean {
  if (process.platform === "win32") return true;
  const before = Number(fsSync.fstatSync(fd).mode) & 0o777;
  if (before === 0o600) return true;
  try {
    fsSync.fchmodSync(fd, 0o600);
  } catch (error) {
    if (MODE_UNSUPPORTED_CODES.has((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
  const after = Number(fsSync.fstatSync(fd).mode) & 0o777;
  if (after === before) return false;
  fsSync.fchmodSync(fd, before);
  return true;
}

/**
 * Verify the unpublished generation before it can be renamed into place.
 * The descriptor check prevents writes through a special file or a hardlink;
 * comparing the pathname identity with the open descriptor also rejects an
 * attacker that replaced the temporary pathname after creation.
 */
function verifyPrivateTempFile(
  fd: number,
  tempPath: string,
  label: string,
  operations?: AtomicWriteOperations,
  modeEnforced = true,
): void {
  const fdStats = descriptorStats(fd, operations);
  let pathStats: IdentityStats;
  try {
    pathStats = pathnameStats(tempPath, operations);
  } catch {
    throw new Error(`${label} temporary file was replaced before rename`);
  }
  const isWindows = process.platform === "win32";
  const isPrivateRegularSingleLink = (stats: IdentityStats): boolean =>
    stats.isFile() &&
    (isWindows ? Number(stats.nlink) <= 1 : Number(stats.nlink) === 1) &&
    (isWindows || !modeEnforced || (Number(stats.mode) & 0o777) === 0o600);
  if (
    !isPrivateRegularSingleLink(fdStats) ||
    !isPrivateRegularSingleLink(pathStats)
  ) {
    throw new Error(
      `${label} temporary file must be a private regular single-link file`,
    );
  }
  if (!sameFileIdentity(fileIdentityOf(fdStats), fileIdentityOf(pathStats))) {
    throw new Error(`${label} temporary file was replaced before rename`);
  }
}

/** Verify that publication installed the exact inode we opened and wrote. */
function verifyPublishedFile(fd: number, filePath: string, label: string, operations?: AtomicWriteOperations): void {
  const fdStats = descriptorStats(fd, operations);
  let pathStats: IdentityStats;
  try {
    pathStats = pathnameStats(filePath, operations);
  } catch {
    throw new Error(`${label} target was replaced at publication`);
  }
  if (
    !pathStats.isFile() ||
    !sameFileIdentity(fileIdentityOf(fdStats), fileIdentityOf(pathStats))
  ) {
    throw new Error(`${label} target was replaced at publication`);
  }
}

/** Optional hooks used by ownership-fenced publishers at the rename boundary. */
export interface AtomicWriteHooks {
  readonly beforeRename?: (ctx: { fd: number; tempPath: string }) => void;
  readonly afterRename?: () => void;
}

/** Keep a hard-link to the prior target so failed publication can roll back. */
function preservePriorTarget(filePath: string, operations?: AtomicWriteOperations): string | null {
  const backupPath = `${filePath}.rollback.${crypto.randomUUID()}`;
  try {
    const stats = (operations?.lstat ?? fsSync.lstatSync)(filePath);
    const isWindows = process.platform === "win32";
    if (
      !stats.isFile() ||
      (isWindows ? stats.nlink > 1 : stats.nlink !== 1)
    ) {
      return null;
    }
    (operations?.link ?? fsSync.linkSync)(filePath, backupPath);
    return backupPath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      try {
        (operations?.unlink ?? fsSync.unlinkSync)(backupPath);
      } catch {
        // Best effort cleanup of an uncreated backup.
      }
    }
    return null;
  }
}

/**
 * Exact file identity. `dev`/`ino` are BigInt because NTFS file IDs are
 * `(sequence << 48) | mftIndex`: once the sequence number reaches 32 the
 * value exceeds Number.MAX_SAFE_INTEGER and a Number `ino` rounds away the
 * low MFT-index bits, so two distinct files can compare equal.
 */
export interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** The stat fields identity and private-file checks read, in either precision. */
type IdentityStats = {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly mode: number | bigint;
  readonly nlink: number | bigint;
  isFile(): boolean;
};

/**
 * Stat with BigInt ids. A contained backend (`operations`, Linux/macOS only)
 * reports Number stats, so the descriptor side then uses Number stats too and
 * both sides of a comparison always carry the same precision.
 */
function descriptorStats(fd: number, operations?: AtomicWriteOperations): IdentityStats {
  return operations ? fsSync.fstatSync(fd) : fsSync.fstatSync(fd, { bigint: true });
}

function pathnameStats(filePath: string, operations?: AtomicWriteOperations): IdentityStats {
  return operations ? operations.lstat(filePath) : fsSync.lstatSync(filePath, { bigint: true });
}

/** Normalize a stat result (BigInt or Number) into a comparable identity. */
export function fileIdentityOf(stats: { readonly dev: number | bigint; readonly ino: number | bigint }): FileIdentity {
  return { dev: BigInt(stats.dev), ino: BigInt(stats.ino) };
}

/**
 * Compare two file identities for equality.
 * On Windows, Node returns real volume serial from fstat but 0 from lstat/stat,
 * so we compare dev only when NOT on Windows OR both dev values are non-zero.
 * Inode comparison is always performed.
 */
export function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  // Always compare inode
  if (a.ino !== b.ino) return false;

  // On Windows, lstat returns dev=0, so skip dev comparison when on Windows
  // unless both are non-zero (indicating a real comparison is possible)
  const isWindows = process.platform === "win32";
  if (isWindows && (a.dev === 0n || b.dev === 0n)) {
    return true; // Skip dev comparison on Windows when either is 0
  }

  // On POSIX or when both dev values are non-zero, require dev match
  return a.dev === b.dev;
}

function currentFileIdentity(filePath: string, operations?: AtomicWriteOperations): FileIdentity | null {
  try {
    return fileIdentityOf(pathnameStats(filePath, operations));
  } catch {
    return null;
  }
}

function descriptorIdentity(fd: number, operations?: AtomicWriteOperations): FileIdentity | null {
  try {
    return fileIdentityOf(descriptorStats(fd, operations));
  } catch {
    return null;
  }
}

/** Restore the prior target without exposing a partially written generation. */
function rollbackPriorTarget(
  filePath: string,
  backupPath: string | null,
  expectedIdentity: FileIdentity | null,
  operations?: AtomicWriteOperations,
): void {
  // Without a positively identified published inode, the target may be a
  // concurrent foreign replacement. Leave it untouched and fail closed.
  if (expectedIdentity === null) return;
  const current = currentFileIdentity(filePath, operations);
  if (current === null) return;
  if (expectedIdentity !== null &&
    !sameFileIdentity(current, expectedIdentity)) {
    return;
  }
  try {
    if (backupPath === null) {
      (operations?.unlink ?? fsSync.unlinkSync)(filePath);
    } else {
      (operations?.rename ?? fsSync.renameSync)(backupPath, filePath);
    }
  } catch {
    // The caller still fails closed; retain whichever durable target remains.
  }
}

function removeBackup(backupPath: string | null, operations?: AtomicWriteOperations): void {
  if (backupPath === null) return;
  try {
    (operations?.unlink ?? fsSync.unlinkSync)(backupPath);
  } catch {
    // Best effort cleanup after a successful publication.
  }
}


/**
 * Write JSON data atomically to a file.
 * Uses temp file + atomic rename pattern to ensure durability.
 *
 * @param filePath Target file path
 * @param data Data to serialize as JSON
 * @throws Error if JSON serialization fails or write operation fails
 */
export async function atomicWriteJson(
  filePath: string,
  data: unknown,
  hooks?: AtomicWriteHooks,
): Promise<void> {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tempPath = path.join(dir, `.${base}.tmp.${crypto.randomUUID()}`);

  let success = false;
  let backupPath: string | null = null;
  let fd: fs.FileHandle | null = null;

  try {
    // Ensure parent directory exists
    ensureDirSync(dir);

    // Serialize data to JSON
    const jsonContent = Buffer.from(JSON.stringify(data, null, 2), "utf-8");

    // Write to temp file with exclusive creation (wx = O_CREAT | O_EXCL | O_WRONLY)
    fd = await fs.open(tempPath, "wx", 0o600);
    try {
      const modeEnforced = privateModeEnforced(fd.fd);
      let offset = 0;
      while (offset < jsonContent.length) {
        const { bytesWritten } = await fd.write(
          jsonContent,
          offset,
          jsonContent.length - offset,
          offset,
        );
        if (bytesWritten === 0) {
          throw new Error("Failed to write complete JSON payload");
        }
        offset += bytesWritten;
      }
      // Sync file data to disk before rename
      await fd.sync();
      verifyPrivateTempFile(fd.fd, tempPath, "atomic JSON write", undefined, modeEnforced);
      backupPath = preservePriorTarget(filePath);
      hooks?.beforeRename?.({ fd: fd.fd, tempPath });
      // Keep the opened descriptor live through rename so publication can be
      // checked against the inode that was actually written.
      await renameWithRetry(tempPath, filePath);
      let publishedIdentity: FileIdentity | null = null;
      try {
        verifyPublishedFile(fd.fd, filePath, "atomic JSON write");
        publishedIdentity = descriptorIdentity(fd.fd);
        hooks?.afterRename?.();
        verifyPublishedFile(fd.fd, filePath, "atomic JSON write");
      } catch (error) {
        rollbackPriorTarget(
          filePath,
          backupPath,
          publishedIdentity,
        );
        throw error;
      }
    } finally {
      await fd.close();
      fd = null;
    }

    success = true;
    removeBackup(backupPath);

    // Best-effort directory fsync to ensure rename is durable
    try {
      const dirFd = await fs.open(dir, "r");
      try {
        await dirFd.sync();
      } finally {
        await dirFd.close();
      }
    } catch {
      // Some platforms don't support directory fsync - that's okay
    }
  } finally {
    // Clean up temp file on error
    if (!success) {
      await fs.unlink(tempPath).catch(() => {});
      removeBackup(backupPath);
    }
  }
}

/**
 * Write text content atomically to a file (synchronous version).
 * Uses temp file + atomic rename pattern to ensure durability.
 *
 * @param filePath Target file path
 * @param content Text content to write
 * @throws Error if write operation fails
 */
export function atomicWriteSync(
  filePath: string,
  content: string,
  hooks?: AtomicWriteHooks,
): void {
  atomicWriteFileSync(filePath, content, hooks);
}

/**
 * Read and parse JSON file with error handling.
 * Returns null if file doesn't exist or on parse errors.
 *
 * @param filePath Path to JSON file
 * @returns Parsed JSON data or null on error
 */
/**
 * Write string data atomically to a file (synchronous version).
 * Uses temp file + atomic rename pattern with fsync for durability.
 *
 * @param filePath Target file path
 * @param content String content to write, or bytes that are written as they are
 * @throws Error if write operation fails
 */
export function atomicWriteFileSync(
  filePath: string,
  content: string | Uint8Array,
  hooks?: AtomicWriteHooks,
  operations?: AtomicWriteOperations,
  requirePrivateMode = false,
): void {
  if (operations && (!filePath || path.basename(filePath) !== filePath || filePath === "." || filePath === "..")) throw new RangeError("contained atomic write requires a basename");
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tempPath = path.join(dir, `.${base}.tmp.${crypto.randomUUID()}`);

  let fd: number | null = null;
  let success = false;
  let backupPath: string | null = null;

  try {
    // Ensure parent directory exists
    if (!operations) ensureDirSync(dir);

    // Open temp file with exclusive creation (O_CREAT | O_EXCL | O_WRONLY)
    fd = operations
      ? operations.open(tempPath, fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_WRONLY, 0o600)
      : fsSync.openSync(tempPath, "wx", 0o600);

    const modeEnforced = privateModeEnforced(fd);
    if (requirePrivateMode && !modeEnforced) {
      throw new Error("atomic write target requires a filesystem that enforces 0600 mode");
    }

    // Write content
    writeAllSync(fd, content, "atomic write");

    // Sync file data to disk before rename
    fsSync.fsyncSync(fd);

    verifyPrivateTempFile(fd, tempPath, "atomic write", operations, modeEnforced);

    backupPath = preservePriorTarget(filePath, operations);
    hooks?.beforeRename?.({ fd, tempPath });
    // Keep the opened descriptor live through rename so publication can be
    // checked against the inode that was actually written.
    renameSyncWithRetry(tempPath, filePath, (src, dst) => {
      (operations?.rename ?? fsSync.renameSync)(src, dst);
    });
    let publishedIdentity: FileIdentity | null = null;
    try {
      verifyPublishedFile(fd, filePath, "atomic write", operations);
      publishedIdentity = descriptorIdentity(fd, operations);
      hooks?.afterRename?.();
      verifyPublishedFile(fd, filePath, "atomic write", operations);
    } catch (error) {
      rollbackPriorTarget(
        filePath,
        backupPath,
        publishedIdentity,
        operations,
      );
      throw error;
    }

    fsSync.closeSync(fd);
    fd = null;

    success = true;
    removeBackup(backupPath, operations);

    // Best-effort directory fsync to ensure rename is durable
    try {
      if (operations) {
        operations.sync();
      } else {
        const dirFd = fsSync.openSync(dir, "r");
        try {
          fsSync.fsyncSync(dirFd);
        } finally {
          fsSync.closeSync(dirFd);
        }
      }
    } catch {
      // Some platforms don't support directory fsync - that's okay
    }
  } finally {
    // Close fd if still open
    if (fd !== null) {
      try {
        fsSync.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
    // Clean up temp file on error
    if (!success) {
      try {
        (operations?.unlink ?? fsSync.unlinkSync)(tempPath);
      } catch {
        // Ignore cleanup errors
      }
      removeBackup(backupPath, operations);
    }
  }
}

/** Longest chain of dangling symlinks followed when resolving a user file path (the kernel's own limit). */
const MAX_DANGLING_LINK_HOPS = 40;

/**
 * The path a write to a user file lands in. A symlink is followed to its target so the link survives.
 * A dangling link is followed hop by hop, each relative target resolved against the real directory that
 * holds its link, until the path it names is not a symlink; that path is where the target is created.
 * Any other path is returned as is.
 */
export function userFileWriteTarget(filePath: string): string {
  if (!isSymbolicLinkAt(filePath)) return filePath;
  try {
    return fsSync.realpathSync(filePath);
  } catch {
    // Dangling: the link names a path that does not exist, so follow the chain below.
  }
  let link = filePath;
  for (let hops = 0; hops < MAX_DANGLING_LINK_HOPS; hops++) {
    const next = path.resolve(fsSync.realpathSync(path.dirname(link)), fsSync.readlinkSync(link));
    if (!isSymbolicLinkAt(next)) return next;
    link = next;
  }
  throw new Error(`too many levels of symbolic links: ${filePath}`);
}

function isSymbolicLinkAt(filePath: string): boolean {
  try {
    return fsSync.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Identity of a user file as it was read, from `fstat` of the open descriptor with BigInt fields. */
export interface UserFileSnapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeMs: bigint;
}

/** Test seam for races between the pre-publication checks and the rename. */
export interface UserFileReplaceTestHooks {
  readonly beforeTargetRecheck?: () => void;
  /** Mode bits for the published file; defaults to the mode of the file being replaced. */
  readonly mode?: number;
}

/** `rename` errors that mean Windows refused to replace a file another process holds open. */
const RENAME_REFUSAL_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

/** `rename` errors on POSIX when the target is a mount point (EBUSY) or lies on another filesystem (EXDEV). */
const MOUNT_RENAME_REFUSAL_CODES = new Set(["EBUSY", "EXDEV"]);

/** Options for atomicReplaceUserFileSync. */
export interface UserFileReplaceOptions {
  /**
   * Write the content into the existing file when an atomic replace is refused: a rename onto a mount point
   * or across filesystems, or a temporary file that cannot be created in a directory without write permission.
   * The file itself must still be writable. Off by default because the in-place write is not atomic.
   */
  readonly allowInPlace?: boolean;
}

/** How far a failed replace got; decides whether the failure may be written in place. */
interface ReplaceStage {
  readonly tempFileReady: boolean;
  readonly renameReached: boolean;
}

function canWriteInPlace(code: string, stage: ReplaceStage, allowInPlace: boolean): boolean {
  if (stage.renameReached) {
    if (process.platform === "win32") return RENAME_REFUSAL_CODES.has(code);
    return allowInPlace && MOUNT_RENAME_REFUSAL_CODES.has(code);
  }
  return allowInPlace && !stage.tempFileReady && (code === "EACCES" || code === "EPERM");
}

/**
 * Windows fallback for a refused rename: write the new content into the existing
 * file. The previous content is read into memory first and written back if the
 * overwrite fails.
 */
function writeUserFileInPlaceSync(
  target: string,
  content: string | Uint8Array,
  identity: FileIdentity,
): void {
  const fd = fsSync.openSync(target, "r+");
  try {
    const current = descriptorIdentity(fd);
    if (current === null || !sameFileIdentity(current, identity)) {
      throw new Error(`target was replaced: ${target}`);
    }

    // Positional reads leave the descriptor's cursor alone; writes below are positional too.
    const size = Number(fsSync.fstatSync(fd).size);
    const previous = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const count = fsSync.readSync(fd, previous, read, size - read, read);
      if (count === 0) break;
      read += count;
    }
    if (read !== size) {
      throw new Error(`target changed while it was read: ${target}`);
    }

    try {
      fsSync.ftruncateSync(fd, 0);
      writeAllSync(fd, content, "in-place write", 0);
      fsSync.fsyncSync(fd);
    } catch (error) {
      try {
        fsSync.ftruncateSync(fd, 0);
        writeAllSync(fd, previous, "in-place restore", 0);
        fsSync.fsyncSync(fd);
      } catch (restoreError) {
        throw new Error(
          `in-place write failed (${(error as Error).message}) and the previous content could not be restored (${(restoreError as Error).message}): ${target}`,
        );
      }
      throw error;
    }
  } finally {
    fsSync.closeSync(fd);
  }
}

/**
 * Replace the content of an existing user file, keeping its mode and owner.
 * Refuses a target that is not a regular file, that is not writable, that has
 * other hard links (the rename would split them), or that was replaced or
 * modified after `expected` was read.
 *
 * Returns `{ fallback: true }` when the content was written into the existing file instead of
 * being renamed over it; that path is not atomic. Windows does this for any refused rename. Other
 * platforms do it only with `options.allowInPlace`, for the refusals listed on UserFileReplaceOptions.
 */
export function atomicReplaceUserFileSync(
  filePath: string,
  content: string | Uint8Array,
  expected: UserFileSnapshot,
  testHooks?: UserFileReplaceTestHooks,
  options?: UserFileReplaceOptions,
): { fallback: boolean } {
  const target = userFileWriteTarget(filePath);
  const stats = fsSync.lstatSync(target, { bigint: true });
  if (!stats.isFile()) {
    throw new Error(`target is not a regular file: ${target}`);
  }
  const dir = path.dirname(target);
  const dirStats = fsSync.lstatSync(dir, { bigint: true });

  try {
    fsSync.accessSync(target, fsSync.constants.W_OK);
  } catch {
    throw new Error(`target is not writable: ${target}`);
  }

  // Checked before atomicWriteFileSync, which adds a backup link of its own.
  if (stats.nlink > 1n) {
    throw new Error(
      `target has ${stats.nlink} hard links; refusing to replace it because the rename would split them`,
    );
  }

  if (!sameFileIdentity(fileIdentityOf(stats), fileIdentityOf(expected))) {
    throw new Error(`target was replaced: ${target}`);
  }
  if (stats.mtimeMs !== expected.mtimeMs) {
    throw new Error(`target was modified after it was read: ${target}`);
  }

  const mode = testHooks?.mode ?? (Number(stats.mode) & 0o7777);
  const uid = Number(stats.uid);
  const gid = Number(stats.gid);
  const stage = { tempFileReady: false, renameReached: false };
  try {
    atomicWriteFileSync(target, content, {
      beforeRename: ({ fd }) => {
        stage.tempFileReady = true;
        testHooks?.beforeTargetRecheck?.();
        // The temporary file is private (0600); give it the target's mode and owner
        // so the published file keeps them.
        fsSync.fchmodSync(fd, mode);
        try {
          fsSync.fchownSync(fd, uid, gid);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
        }
        const current = fsSync.lstatSync(target, { bigint: true });
        const currentDir = fsSync.lstatSync(dir, { bigint: true });
        if (
          !sameFileIdentity(fileIdentityOf(current), fileIdentityOf(stats)) ||
          !sameFileIdentity(fileIdentityOf(currentDir), fileIdentityOf(dirStats))
        ) {
          throw new Error(`target was replaced: ${target}`);
        }
        stage.renameReached = true;
      },
    });
  } catch (error) {
    // Only the refusals canWriteInPlace names take the in-place path; errors from the
    // checks and hooks are rethrown.
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (!canWriteInPlace(code, stage, options?.allowInPlace === true)) {
      throw error;
    }
    writeUserFileInPlaceSync(target, content, fileIdentityOf(stats));
    if (testHooks?.mode !== undefined) fsSync.chmodSync(target, testHooks.mode);
    return { fallback: true };
  }
  return { fallback: false };
}

/**
 * Write JSON data atomically to a file (synchronous version).
 * Uses temp file + atomic rename pattern with fsync for durability.
 *
 * @param filePath Target file path
 * @param data Data to serialize as JSON
 * @throws Error if JSON serialization fails or write operation fails
 */
export function atomicWriteJsonSync(
  filePath: string,
  data: unknown,
  hooks?: AtomicWriteHooks,
  operations?: AtomicWriteOperations,
  requirePrivateMode = false,
): void {
  const jsonContent = JSON.stringify(data, null, 2);
  atomicWriteFileSync(filePath, jsonContent, hooks, operations, requirePrivateMode);
}

/**
 * Bounded set of independently atomic writes. This is not a multi-file
 * transaction: a crash between renames can expose a prefix of the batch.
 * Every visible file, however, is fully written and durable before return.
 */
export interface AtomicBatchWrite {
  path: string;
  content: string;
  mode?: number;
}

const ATOMIC_BATCH_MAX_WRITES = 64;
const ATOMIC_BATCH_MAX_CONTENT_BYTES = 1024 * 1024;

/**
 * Exported for use in other state management functions.
 * Shared file identity comparison that handles Windows dev=0 quirk.
 */
// Already exported via sameFileIdentity function above

export function atomicWriteBatchSync(
  writes: AtomicBatchWrite[],
  hooks?: AtomicWriteHooks,
): void {
  if (writes.length > ATOMIC_BATCH_MAX_WRITES) {
    throw new Error(`Atomic batch exceeds ${ATOMIC_BATCH_MAX_WRITES} writes`);
  }

  const targets = new Set<string>();
  let totalBytes = 0;
  const pending = writes.map((write) => {
    if (!write.path || typeof write.content !== "string") {
      throw new TypeError("Atomic batch writes require a path and string content");
    }
    if (write.mode !== undefined && (!Number.isInteger(write.mode) || write.mode < 0 || write.mode > 0o777)) {
      throw new RangeError("Atomic batch write mode must be a valid file mode");
    }
    if (targets.has(write.path)) {
      throw new Error(`Atomic batch contains duplicate target: ${write.path}`);
    }
    targets.add(write.path);
    totalBytes += Buffer.byteLength(write.content, "utf-8");
    if (totalBytes > ATOMIC_BATCH_MAX_CONTENT_BYTES) {
      throw new Error(`Atomic batch exceeds ${ATOMIC_BATCH_MAX_CONTENT_BYTES} bytes`);
    }

    const dir = path.dirname(write.path);
    ensureDirSync(dir);
    return {
      ...write,
      dir,
      tempPath: path.join(dir, `.${path.basename(write.path)}.tmp.${crypto.randomUUID()}`),
      fd: null as number | null,
      backupPath: null as string | null,
    };
  });

  const renamedDirectories = new Set<string>();
  try {
    for (const write of pending) {
      // Keep the unpublished generation private regardless of the requested
      // target mode; the latter is applied only after the atomic replacement.
      const fd = fsSync.openSync(write.tempPath, "wx", 0o600);
      write.fd = fd;
      const modeEnforced = privateModeEnforced(fd);
      try {
        writeAllSync(fd, write.content, "atomic batch write");
        fsSync.fsyncSync(fd);
        verifyPrivateTempFile(fd, write.tempPath, "atomic batch write", undefined, modeEnforced);
      } catch (error) {
        fsSync.closeSync(fd);
        write.fd = null;
        throw error;
      }
    }

    for (const write of pending) {
      if (write.fd === null) {
        throw new Error("atomic batch write descriptor was closed before rename");
      }
      write.backupPath = preservePriorTarget(write.path);
      hooks?.beforeRename?.({ fd: write.fd, tempPath: write.tempPath });
      renameSyncWithRetry(write.tempPath, write.path, fsSync.renameSync);
      let publishedIdentity: FileIdentity | null = null;
      try {
        verifyPublishedFile(write.fd, write.path, "atomic batch write");
        publishedIdentity = descriptorIdentity(write.fd);
        if (write.mode !== undefined && write.mode !== 0o600) {
          fsSync.chmodSync(write.path, write.mode);
        }
        hooks?.afterRename?.();
        verifyPublishedFile(write.fd, write.path, "atomic batch write");
      } catch (error) {
        rollbackPriorTarget(
          write.path,
          write.backupPath,
          publishedIdentity,
        );
        throw error;
      }
      fsSync.closeSync(write.fd);
      write.fd = null;
      removeBackup(write.backupPath);
      write.backupPath = null;
      renamedDirectories.add(write.dir);
    }

    for (const dir of renamedDirectories) {
      try {
        const dirFd = fsSync.openSync(dir, "r");
        try {
          fsSync.fsyncSync(dirFd);
        } finally {
          fsSync.closeSync(dirFd);
        }
      } catch {
        // Some platforms do not support directory fsync.
      }
    }
  } finally {
    for (const write of pending) {
      if (write.fd !== null) {
        try {
          fsSync.closeSync(write.fd);
        } catch {
          // Best effort descriptor cleanup.
        }
        write.fd = null;
      }
      removeBackup(write.backupPath);
      write.backupPath = null;
      try {
        fsSync.unlinkSync(write.tempPath);
      } catch {
        // The temp file was renamed or could not be created.
      }
    }
  }
}

export async function safeReadJson<T>(filePath: string): Promise<T | null> {
  try {
    // Check if file exists
    await fs.access(filePath);

    // Read file content
    const content = await fs.readFile(filePath, "utf-8");

    // Parse JSON
    return JSON.parse(content) as T;
  } catch (err) {
    const error = err as NodeJS.ErrnoException;

    // File doesn't exist - return null
    if (error.code === "ENOENT") {
      return null;
    }

    // Parse error or read error - return null
    // In production, you might want to log these errors
    return null;
  }
}
