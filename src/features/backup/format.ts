import { createHash } from 'node:crypto';
import { BACKUP_FORMAT, MAX_ARCHIVE_BYTES, PART_BYTES } from './constants.js';
import type { BackupFile, BackupHeader, EncodedBackup, ParsedBackup } from './types.js';

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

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
export function encodeBackup(header: BackupHeader, files: BackupFile[], maxBytes = MAX_ARCHIVE_BYTES): EncodedBackup {
  const lines: string[] = [];
  let bytes = 0;
  const push = (line: string): void => {
    bytes += Buffer.byteLength(line) + 1; // the newline that ends each line
    if (bytes > maxBytes) {
      throw new Error(`the archive would be over the archive limit of ${maxBytes} bytes; back up less state, or back it up in parts`);
    }
    lines.push(line);
  };
  const headerLine = JSON.stringify({ format: BACKUP_FORMAT, ...header });
  push(headerLine);
  let prev = sha256Hex(headerLine);
  let records = 0;
  for (const file of files) {
    const parts = Math.max(1, Math.ceil(file.data.length / PART_BYTES));
    for (let part = 0; part < parts; part++) {
      const chunk = file.data.subarray(part * PART_BYTES, (part + 1) * PART_BYTES);
      const line = JSON.stringify({
        kind: 'file',
        path: file.path,
        mode: file.mode,
        size: chunk.length,
        sha256: sha256Hex(chunk),
        ...(parts > 1 ? { part, parts } : {}),
        data_b64: chunk.toString('base64'),
        prev,
      });
      push(line);
      prev = sha256Hex(line);
      records++;
    }
  }
  push(JSON.stringify({ kind: 'seal', records, chain_sha256: prev }));
  return { text: `${lines.join('\n')}\n`, archiveSha256: prev, records };
}

/**
 * A path an archive may name: relative, '/'-separated, with no empty, '.' or '..' segment, no
 * backslash, no NUL and no drive letter. Restore writes only under such paths.
 */
export function isSafeArchivePath(path: string): boolean {
  if (path === '' || path.includes('\\') || path.includes('\0') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    return false;
  }
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** An archive that fails a check. The message names the first failing record, or the seal. */
export class BackupFormatError extends Error {}

interface OpenFile {
  path: string;
  mode: number;
  parts: number;
  next: number;
  chunks: Buffer[];
}

function parseObject(line: string, label: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new BackupFormatError(`${label} unreadable`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new BackupFormatError(`${label} unreadable`);
  return value as Record<string, unknown>;
}

/**
 * Checks an archive and returns its files with parts joined. Checks run in archive order and stop
 * at the first failure: the header, then for each record its `prev` link, its content hash, its
 * path, its mode and its part order, then the seal's record count and chain hash. An archive
 * without a seal, or with data after it, fails.
 */
export function parseBackup(text: string): ParsedBackup {
  if (!text.endsWith('\n')) throw new BackupFormatError('archive is truncated: the last line has no newline');
  const lines = text.slice(0, -1).split('\n');
  const headerLine = lines[0] ?? '';
  const headerObject = parseObject(headerLine, 'header');
  if (headerObject.format !== BACKUP_FORMAT) throw new BackupFormatError('header has an unsupported format');
  const { createdAt, omcVersion, projectId, checkout, gitCommonDirSha256 } = headerObject;
  if (typeof createdAt !== 'string' || typeof omcVersion !== 'string' || typeof projectId !== 'string') {
    throw new BackupFormatError('header is incomplete');
  }
  if (checkout !== undefined && typeof checkout !== 'string') throw new BackupFormatError('header is incomplete');
  if (gitCommonDirSha256 !== undefined && typeof gitCommonDirSha256 !== 'string') throw new BackupFormatError('header is incomplete');
  const header: BackupHeader = {
    createdAt,
    omcVersion,
    projectId,
    ...(typeof checkout === 'string' ? { checkout } : {}),
    ...(typeof gitCommonDirSha256 === 'string' ? { gitCommonDirSha256 } : {}),
  };

  const files: BackupFile[] = [];
  const done = new Set<string>();
  let prev = sha256Hex(headerLine);
  let records = 0;
  let open: OpenFile | null = null;
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const entry = parseObject(line, `record ${records + 1}`);

    if (entry.kind === 'seal') {
      if (index !== lines.length - 1) throw new BackupFormatError('seal is not the last line');
      if (open !== null) throw new BackupFormatError(`file ${open.path} is missing parts`);
      if (entry.records !== records) throw new BackupFormatError('seal record count mismatch');
      if (entry.chain_sha256 !== prev) throw new BackupFormatError('seal chain mismatch');
      return { header, files, archiveSha256: prev };
    }

    records++;
    const number = records;
    if (entry.kind !== 'file') throw new BackupFormatError(`record ${number} has an unknown kind`);
    if (entry.prev !== prev) throw new BackupFormatError(`record ${number} prev mismatch`);
    const data = typeof entry.data_b64 === 'string' ? Buffer.from(entry.data_b64, 'base64') : null;
    if (data === null || entry.size !== data.length || entry.sha256 !== sha256Hex(data)) {
      throw new BackupFormatError(`record ${number} hash mismatch`);
    }
    const path = entry.path;
    if (typeof path !== 'string' || !isSafeArchivePath(path)) throw new BackupFormatError(`record ${number} has an unsafe path`);
    const mode = entry.mode;
    if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o777) {
      throw new BackupFormatError(`record ${number} has a bad mode`);
    }
    const part = entry.part ?? 0;
    const parts = entry.parts ?? 1;
    if (typeof part !== 'number' || typeof parts !== 'number' || !Number.isInteger(part) || !Number.isInteger(parts) ||
      part < 0 || parts < 1 || part >= parts) {
      throw new BackupFormatError(`record ${number} part order`);
    }

    if (open === null) {
      if (part !== 0) throw new BackupFormatError(`record ${number} part order`);
      if (done.has(path)) throw new BackupFormatError(`record ${number} repeats path ${path}`);
      open = { path, mode, parts, next: 0, chunks: [] };
    } else if (part !== open.next || path !== open.path || parts !== open.parts) {
      throw new BackupFormatError(`record ${number} part order`);
    }
    open.chunks.push(data);
    open.next++;
    if (open.next === open.parts) {
      files.push({ path: open.path, mode: open.mode, data: Buffer.concat(open.chunks) });
      done.add(open.path);
      open = null;
    }
    prev = sha256Hex(line);
  }
  throw new BackupFormatError('archive has no seal');
}
