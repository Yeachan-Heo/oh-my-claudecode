/**
 * File helpers shared by the remote host modules: the wire path rule, the check that keeps a path inside its area, the file
 * versions that delivered.json records, and atomic writes of state files. A refused path throws RemoteError with the code
 * bad_request, and nothing is created for it.
 */
import { createHash, randomUUID } from 'crypto';
import { closeSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { basename, dirname, join, relative, resolve } from 'path';
import { RemoteError, isInside } from '../../scripts/lib/remote-runs.mjs';

const SHA256_CHUNK_BYTES = 1024 * 1024;

/** Whether a path in the protocol is a wire path: names separated by `/`, none empty, `.` or `..`, with no `\`, `:` or NUL. */
export function isWirePath(path: string): boolean {
  if (/[\\:\0]/.test(path)) return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function bad(message: string): RemoteError {
  return new RemoteError('bad_request', message);
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
}

/** The stat of a path, or null when nothing is there. A parent that is a file means nothing is there either. */
function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

/**
 * The real location of `path` inside `root`, which must exist. The path must be a wire path. Refused when the path itself is a link,
 * when its real location leaves `root`, or when a part of it is a file. A part that does not exist yet is allowed: the location is
 * then under the real location of its nearest existing parent. Nothing is created.
 */
export function resolveInside(root: string, path: string): string {
  if (!isWirePath(path)) throw bad('a file path must be relative, with names separated by / and no empty, . or .. name');
  const rootReal = realpathSync.native(root);
  const target = resolve(rootReal, path);
  let existing = target;
  let stat = lstatOrNull(existing);
  while (stat === null) {
    existing = dirname(existing);
    stat = lstatOrNull(existing);
  }
  let real: string;
  try {
    real = realpathSync.native(existing);
  } catch {
    throw bad('a link on the path does not lead to a place that exists inside its area');
  }
  if (!isInside(rootReal, real)) throw bad('the path leads outside its area');
  if (existing === target) {
    if (stat.isSymbolicLink()) throw bad('the path is a link, which is neither written nor sent');
  } else if (!statSync(real).isDirectory()) {
    throw bad('a part of the path is not a directory');
  }
  return join(real, relative(existing, target));
}

export function sha256Of(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The sha256 of a file, read in pieces so that a large file is not held in memory. */
export function sha256OfFile(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(SHA256_CHUNK_BYTES);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * The version of one file as delivered.json records it: the sha256 of a regular file, or for a link the sha256 of `link:` and the
 * link target. A link is never followed. Null when nothing is there.
 */
export function fileVersion(path: string): string | null {
  const stat = lstatOrNull(path);
  if (stat === null) return null;
  if (stat.isSymbolicLink()) return sha256Of(`link:${readlinkSync(path)}`);
  if (stat.isFile()) return sha256OfFile(path);
  throw new RemoteError('not_a_file', 'the path is a directory, which has no file version');
}

/** Reads the JSON object of a state file, or null when the file does not exist. A file that is not a JSON object fails with `code`. */
export function readJsonObjectOrNull(path: string, code: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new RemoteError(code, `${basename(path)} is not valid JSON`);
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new RemoteError(code, `${basename(path)} must hold a JSON object`);
  }
  return data as Record<string, unknown>;
}

/** Writes a JSON state file through a temporary file in the same directory, so a reader sees the old text or the new one, never half. */
export function writeJsonAtomic(path: string, value: unknown): void {
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(staging, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(staging, path);
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
}
