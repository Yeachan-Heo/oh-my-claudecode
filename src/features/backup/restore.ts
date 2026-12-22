import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { RESTORE_FORMAT, RESTORE_INTENT_FILE, RESTORE_RECEIPT_FILE } from './constants.js';
import { sha256Hex } from './format.js';
import type { BackupFile, ParsedBackup } from './types.js';

/** `verified`: the receipt exists. `incomplete`: a restore began and left no receipt. `absent`: no restore began here. */
export type RestoreState = 'verified' | 'incomplete' | 'absent';

/** Whether `path` is `root` or lies inside it, after both are resolved. */
export function isSameOrInside(path: string, root: string): boolean {
  const target = resolve(path);
  const base = resolve(root);
  return target === base || target.startsWith(`${base}${sep}`);
}

function existsNoFollow(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The absolute path with its symbolic links resolved, for a path that may not exist yet: the nearest
 * existing ancestor is resolved and the rest of the path is appended. A dangling link is not
 * skipped, so its resolution fails rather than letting a write follow it.
 */
export function resolveThroughLinks(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  while (!existsNoFollow(existing) && dirname(existing) !== existing) existing = dirname(existing);
  return join(realpathSync(existing), relative(existing, absolute));
}

/**
 * Refuses a restore destination that is the active state root or inside it, or that exists
 * and is not an empty directory. A destination that does not exist yet is allowed.
 */
export function checkRestoreDestination(destination: string, activeRoot: string): void {
  if (isSameOrInside(resolveThroughLinks(destination), resolveThroughLinks(activeRoot))) {
    throw new Error('destination is the active state root or inside it');
  }
  if (!existsSync(destination)) return;
  if (!statSync(destination).isDirectory()) throw new Error('destination exists and is not a directory');
  if (readdirSync(destination).length > 0) throw new Error('destination is not empty');
}

function targetPath(destination: string, file: BackupFile): string {
  return join(destination, ...file.path.split('/'));
}

function jsonLine(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Writes the files of a checked archive under `destination`. The intent file is written before the
 * first file, so a restore that stops part way is reported as incomplete. Every file is read back
 * and its SHA-256 compared with the archive before any mode is applied; only then is the receipt
 * written.
 */
export function restoreBackupFiles(destination: string, parsed: ParsedBackup): void {
  const reserved = new Set<string>([RESTORE_INTENT_FILE, RESTORE_RECEIPT_FILE]);
  for (const file of parsed.files) {
    if (reserved.has(file.path)) throw new Error(`${file.path} uses a name reserved for restore bookkeeping`);
  }

  mkdirSync(destination, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(destination, RESTORE_INTENT_FILE),
    jsonLine({
      format: RESTORE_FORMAT,
      archive_sha256: parsed.archiveSha256,
      startedAt: new Date().toISOString(),
      files: parsed.files.length,
    }),
    { flag: 'wx' },
  );
  for (const file of parsed.files) {
    const target = targetPath(destination, file);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, file.data, { flag: 'wx', mode: file.mode });
  }
  for (const file of parsed.files) {
    const actual = readFileSync(targetPath(destination, file));
    if (sha256Hex(actual) !== sha256Hex(file.data)) throw new Error(`${file.path} differs from the archive after writing`);
  }
  for (const file of parsed.files) chmodSync(targetPath(destination, file), file.mode);
  writeFileSync(
    join(destination, RESTORE_RECEIPT_FILE),
    jsonLine({
      format: RESTORE_FORMAT,
      archive_sha256: parsed.archiveSha256,
      files: parsed.files.length,
      verifiedAt: new Date().toISOString(),
    }),
    { flag: 'wx' },
  );
}

/** The state of the restore that wrote `directory`, read from its intent and receipt files. */
export function restoreState(directory: string): RestoreState {
  const receipt = join(directory, RESTORE_RECEIPT_FILE);
  if (existsSync(receipt)) {
    try {
      if ((JSON.parse(readFileSync(receipt, 'utf8')) as { format?: unknown }).format === RESTORE_FORMAT) return 'verified';
    } catch {
      // An unreadable receipt does not verify the restore.
    }
    return 'incomplete';
  }
  return existsSync(join(directory, RESTORE_INTENT_FILE)) ? 'incomplete' : 'absent';
}
