/**
 * Reads the entry list of an archive and the bytes of one entry, for archive_read. The header checks follow the
 * gajae-code archive reader (packages/coding-agent/src/tools/archive-reader.ts, MIT). That reader unpacks every
 * entry when the archive is opened. This one does not: a zip is read from its central directory only, and an entry
 * is inflated in the tool worker when it is read.
 */
import { open, readFile, stat, type FileHandle } from 'fs/promises';
import { runInWorker } from './run-in-worker.js';

export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
/** The tar container, after gunzip. A plain tar file is bounded by MAX_ARCHIVE_BYTES only. */
export const MAX_TAR_CONTAINER_BYTES = 64 * 1024 * 1024;
export const MAX_ENTRY_COUNT = 8192;
export const MAX_PATH_DEPTH = 48;
export const INFLATE_TIMEOUT_MS = 20_000;

const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP_CENTRAL_DIRECTORY_FILE = 0x02014b50;
const ZIP_LOCAL_FILE = 0x04034b50;
const ZIP_MAX_COMMENT_BYTES = 0xffff;
const ZIP_FLAG_ENCRYPTED = 0x0001;
const ZIP_FLAG_UTF8_NAME = 0x0800;

export type ArchiveFormat = 'zip' | 'tar' | 'tar.gz';

/** One entry of an archive. `read` returns the bytes of a file entry. */
export interface ArchiveEntry {
  path: string;
  isDirectory: boolean;
  size: number;
  read(): Promise<Uint8Array>;
}

/** An opened archive. `entries` holds the explicit entries; parent directories are implied by their paths. */
export interface OpenArchive {
  format: ArchiveFormat;
  entries: Map<string, ArchiveEntry>;
  close(): Promise<void>;
}

export interface ArchiveNode {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
}

type InflateResult = { data: Uint8Array } | { overLimit: true };

/**
 * Normalizes an entry path to '/'-separated parts without '.' or empty parts. A path that is absolute or climbs out
 * with '..' is refused. The empty string is the archive root.
 */
export function normalizeEntryPath(raw: string): string {
  const slashed = raw.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) {
    throw new Error(`Archive path is absolute: ${raw}`);
  }
  const parts: string[] = [];
  for (const part of slashed.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new Error(`Archive path climbs out of the archive: ${raw}`);
    parts.push(part);
  }
  return parts.join('/');
}

function checkDepth(path: string): void {
  if (path.split('/').length > MAX_PATH_DEPTH) {
    throw new Error(`Archive entry is nested too deeply (limit ${MAX_PATH_DEPTH}): ${path.slice(0, 120)}`);
  }
}

/** The node at `path` (a file, a directory listed in the archive, or a directory implied by its entries). */
export function findArchiveNode(archive: OpenArchive, path: string): ArchiveNode | undefined {
  if (path === '') return { name: '', path, isDirectory: true, size: 0 };
  const entry = archive.entries.get(path);
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (entry) return { name, path, isDirectory: entry.isDirectory, size: entry.size };
  const prefix = `${path}/`;
  for (const key of archive.entries.keys()) {
    if (key.startsWith(prefix)) return { name, path, isDirectory: true, size: 0 };
  }
  return undefined;
}

/** The children of a directory, sorted by name. `dir` is a normalized path ('' for the root). */
export function listArchiveDirectory(archive: OpenArchive, dir: string): ArchiveNode[] {
  const prefix = dir === '' ? '' : `${dir}/`;
  const children = new Map<string, ArchiveNode>();
  for (const entry of archive.entries.values()) {
    if (!entry.path.startsWith(prefix) || entry.path === dir) continue;
    const rest = entry.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    const name = slash < 0 ? rest : rest.slice(0, slash);
    const path = prefix + name;
    if (slash < 0) {
      children.set(path, { name, path, isDirectory: entry.isDirectory, size: entry.size });
    } else if (!children.has(path)) {
      children.set(path, { name, path, isDirectory: true, size: 0 });
    }
  }
  return [...children.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

function archiveFormat(path: string): ArchiveFormat {
  const lower = path.toLowerCase();
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar')) return 'tar';
  throw new Error(`Unsupported archive format: ${path}. Supported: .zip, .tar, .tar.gz, .tgz`);
}

/**
 * Opens an archive by its file name. A zip is read from its central directory only, and an entry's bytes are read on
 * demand. A tar is read into memory once, since its headers are spread through the file; a tar.gz is inflated once,
 * in the tool worker, up to MAX_TAR_CONTAINER_BYTES.
 */
export async function openArchive(path: string): Promise<OpenArchive> {
  const format = archiveFormat(path);
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
  if (info.size > MAX_ARCHIVE_BYTES) {
    throw new Error(
      `Archive too large to open: ${info.size} bytes (limit ${MAX_ARCHIVE_BYTES}). Extract a subset with a dedicated tool.`,
    );
  }
  const entries = new Map<string, ArchiveEntry>();
  if (format !== 'zip') {
    const file = await readFile(path);
    const container = format === 'tar.gz' ? await inflateTarContainer(file) : file;
    for (const record of parseTar(container)) {
      entries.set(record.path, {
        path: record.path,
        isDirectory: record.isDirectory,
        size: record.size,
        read: async () => {
          if (record.isDirectory) throw new Error(`Archive path is a directory: ${record.path}`);
          return container.subarray(record.dataStart, record.dataStart + record.size);
        },
      });
    }
    return { format, entries, close: async () => {} };
  }
  const handle = await open(path, 'r');
  try {
    const records = await readZipDirectory(handle, info.size);
    for (const record of records) addZipEntry(entries, handle, record);
    return { format, entries, close: () => handle.close() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// zip
// ---------------------------------------------------------------------------

interface ZipRecord {
  name: string;
  flags: number;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

function invalidZip(): Error {
  return new Error('Invalid ZIP archive');
}

/** Reads exactly `length` bytes at `position`; a short read means the archive is truncated. */
async function readExact(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw invalidZip();
  return buffer;
}

async function readZipDirectory(handle: FileHandle, size: number): Promise<ZipRecord[]> {
  // The end record is the last 22 bytes of the file, or earlier when a comment follows it (at most 65535 bytes).
  const tailLength = Math.min(size, 22 + ZIP_MAX_COMMENT_BYTES);
  const tail = await readExact(handle, size - tailLength, tailLength);
  let eocd = -1;
  for (let at = tailLength - 22; at >= 0 && eocd < 0; at--) {
    if (tail.readUInt32LE(at) === ZIP_END_OF_CENTRAL_DIRECTORY && at + 22 + tail.readUInt16LE(at + 20) === tailLength) {
      eocd = at;
    }
  }
  if (eocd < 0) throw invalidZip();

  const diskNumber = tail.readUInt16LE(eocd + 4);
  const centralDisk = tail.readUInt16LE(eocd + 6);
  const entriesOnDisk = tail.readUInt16LE(eocd + 8);
  const entryCount = tail.readUInt16LE(eocd + 10);
  const centralSize = tail.readUInt32LE(eocd + 12);
  const centralOffset = tail.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) throw invalidZip();
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported yet');
  }
  if (entryCount > MAX_ENTRY_COUNT) throw entryCountError();

  const endOffset = size - tailLength + eocd;
  if (centralSize > endOffset) throw invalidZip();
  const centralStart = endOffset - centralSize;
  // Data may come before the archive (a self-extracting prefix); the directory offsets then move by this amount.
  const offsetCorrection = centralStart - centralOffset;
  if (offsetCorrection < 0) throw invalidZip();

  const central = await readExact(handle, centralStart, centralSize);
  const records: ZipRecord[] = [];
  let at = 0;
  for (let index = 0; index < entryCount; index++) {
    if (at + 46 > central.length || central.readUInt32LE(at) !== ZIP_CENTRAL_DIRECTORY_FILE) throw invalidZip();
    const flags = central.readUInt16LE(at + 8);
    const method = central.readUInt16LE(at + 10);
    const compressedSize = central.readUInt32LE(at + 20);
    const uncompressedSize = central.readUInt32LE(at + 24);
    const nameLength = central.readUInt16LE(at + 28);
    const extraLength = central.readUInt16LE(at + 30);
    const commentLength = central.readUInt16LE(at + 32);
    const localOffset = central.readUInt32LE(at + 42);
    const nameStart = at + 46;
    const recordLength = 46 + nameLength + extraLength + commentLength;
    if (at + recordLength > central.length) throw invalidZip();
    const name = central
      .subarray(nameStart, nameStart + nameLength)
      .toString(flags & ZIP_FLAG_UTF8_NAME ? 'utf8' : 'latin1');
    records.push({
      name,
      flags,
      method,
      compressedSize,
      size: uncompressedSize,
      localOffset: localOffset + offsetCorrection,
    });
    at += recordLength;
  }
  return records;
}

function addZipEntry(entries: Map<string, ArchiveEntry>, handle: FileHandle, record: ZipRecord): void {
  const isDirectory = record.name.endsWith('/') || record.name.endsWith('\\');
  const path = normalizeEntryPath(record.name);
  if (path === '') return;
  checkDepth(path);
  entries.set(path, {
    path,
    isDirectory,
    size: isDirectory ? 0 : record.size,
    read: async () => {
      if (isDirectory) throw new Error(`Archive path is a directory: ${path}`);
      return readZipEntry(handle, record);
    },
  });
}

/** Reads one file entry: the local header is checked against the name, then the data is stored or inflated. */
async function readZipEntry(handle: FileHandle, record: ZipRecord): Promise<Uint8Array> {
  if (record.flags & ZIP_FLAG_ENCRYPTED) {
    throw new Error(`Archive entry is encrypted and cannot be read: ${record.name}`);
  }
  if (record.size > MAX_ENTRY_BYTES) throw entryLimitError(record.name);

  const local = await readExact(handle, record.localOffset, 30);
  if (local.readUInt32LE(0) !== ZIP_LOCAL_FILE) throw invalidZip();
  const nameLength = local.readUInt16LE(26);
  const extraLength = local.readUInt16LE(28);
  const dataStart = record.localOffset + 30 + nameLength + extraLength;
  const packed = await readExact(handle, dataStart, record.compressedSize);

  if (record.method === 0) {
    if (record.compressedSize !== record.size) throw sizeMismatch(record.name);
    return packed;
  }
  if (record.method !== 8) {
    throw new Error(`Archive entry uses an unsupported compression method (${record.method}): ${record.name}`);
  }
  const result = (await runInWorker(
    'inflate',
    { data: packed, gzip: false, maxOutputLength: MAX_ENTRY_BYTES },
    INFLATE_TIMEOUT_MS,
  )) as InflateResult;
  if ('overLimit' in result) throw entryLimitError(record.name);
  if (result.data.length !== record.size) throw sizeMismatch(record.name);
  return result.data;
}

function entryCountError(): Error {
  return new Error(
    `Archive has too many entries (limit ${MAX_ENTRY_COUNT}). Extract a subset with a dedicated tool.`,
  );
}

function entryLimitError(name: string): Error {
  return new Error(
    `Archive entry '${name.slice(0, 120)}' expands past the per-entry limit (${MAX_ENTRY_BYTES} bytes). Extract a subset with a dedicated tool.`,
  );
}

function sizeMismatch(name: string): Error {
  return new Error(`Archive entry does not match its size in the archive directory: ${name.slice(0, 120)}`);
}

// ---------------------------------------------------------------------------
// tar and tar.gz
// ---------------------------------------------------------------------------

const TAR_BLOCK_BYTES = 512;
const TAR_TYPE_REGULAR = 0x30; // '0'
const TAR_TYPE_REGULAR_OLD = 0x00;
const TAR_TYPE_DIRECTORY = 0x35; // '5'
const TAR_TYPE_PAX_NEXT = 0x78; // 'x'
const TAR_TYPE_PAX_GLOBAL = 0x67; // 'g'
const TAR_TYPE_GNU_LONG_NAME = 0x4c; // 'L'

interface TarRecord {
  path: string;
  isDirectory: boolean;
  size: number;
  dataStart: number;
}

/** The fields a pax header can replace for the entries after it. */
interface PaxOverrides {
  path?: string;
  size?: number;
}

async function inflateTarContainer(file: Buffer): Promise<Buffer> {
  const result = (await runInWorker(
    'inflate',
    { data: file, gzip: true, maxOutputLength: MAX_TAR_CONTAINER_BYTES },
    INFLATE_TIMEOUT_MS,
  )) as InflateResult;
  if ('overLimit' in result) {
    throw new Error(
      `Archive expands past the container limit (${MAX_TAR_CONTAINER_BYTES} bytes). Extract a subset with a dedicated tool.`,
    );
  }
  return Buffer.from(result.data.buffer, result.data.byteOffset, result.data.byteLength);
}

function tarText(header: Buffer, start: number, length: number): string {
  const end = header.indexOf(0, start);
  const stop = end < 0 || end > start + length ? start + length : end;
  return header.subarray(start, stop).toString('utf8');
}

function tarOctal(header: Buffer, start: number, length: number): number {
  const text = tarText(header, start, length).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) return Number.NaN;
  return Number.parseInt(text, 8);
}

function tarEntryName(header: Buffer): string {
  const name = tarText(header, 0, 100);
  const isUstar = tarText(header, 257, 5) === 'ustar';
  const prefix = isUstar ? tarText(header, 345, 155) : '';
  return prefix === '' ? name : `${prefix}/${name}`;
}

/** The records of one pax header: `<length> <key>=<value>\n`, where <length> counts the whole record. */
function parsePaxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let index = 0;
  while (index < data.length) {
    const space = data.indexOf(0x20, index);
    const length = space < 0 ? Number.NaN : Number(data.subarray(index, space).toString('latin1'));
    if (!Number.isSafeInteger(length) || length <= 0 || index + length > data.length) {
      throw new Error('Unsupported tar pax header');
    }
    if (data[index + length - 1] !== 0x0a) throw new Error('Unsupported tar pax header');
    const record = data.subarray(space + 1, index + length - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq < 0) throw new Error('Unsupported tar pax header');
    records.set(record.slice(0, eq), record.slice(eq + 1));
    index += length;
  }
  return records;
}

function paxOverrides(records: Map<string, string>): PaxOverrides {
  const overrides: PaxOverrides = {};
  const path = records.get('path');
  if (path !== undefined) overrides.path = path;
  const size = records.get('size');
  if (size !== undefined) {
    if (!/^\d+$/.test(size) || !Number.isSafeInteger(Number(size))) throw new Error('Unsupported tar size encoding');
    overrides.size = Number(size);
  }
  return overrides;
}

/**
 * Reads the headers of a tar container. A pax header or a GNU long name sets the name or size of the entry that
 * follows it. Regular files and directories are kept; other types (links, devices) are skipped.
 */
function parseTar(container: Buffer): TarRecord[] {
  const byPath = new Map<string, TarRecord>();
  let offset = 0;
  let entryCount = 0;
  let longName: string | undefined;
  let nextPax: PaxOverrides | undefined;
  let globalPax: PaxOverrides = {};
  while (offset + TAR_BLOCK_BYTES <= container.length) {
    const header = container.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (header.every((byte) => byte === 0)) break;
    const headerSize = tarOctal(header, 124, 12);
    if (!Number.isSafeInteger(headerSize) || headerSize < 0) throw new Error('Unsupported tar size encoding');
    const typeFlag = header[156];
    let name = longName ?? tarEntryName(header);
    let size = headerSize;
    if (typeFlag !== TAR_TYPE_PAX_NEXT && typeFlag !== TAR_TYPE_PAX_GLOBAL && typeFlag !== TAR_TYPE_GNU_LONG_NAME) {
      name = nextPax?.path ?? globalPax.path ?? name;
      size = nextPax?.size ?? globalPax.size ?? size;
      nextPax = undefined;
    }
    entryCount += 1;
    if (entryCount > MAX_ENTRY_COUNT) throw entryCountError();

    const dataStart = offset + TAR_BLOCK_BYTES;
    const dataEnd = dataStart + size;
    if (dataEnd > container.length) throw new Error('Truncated tar entry');
    const data = container.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;

    if (typeFlag === TAR_TYPE_PAX_NEXT) {
      nextPax = paxOverrides(parsePaxRecords(data));
      continue;
    }
    if (typeFlag === TAR_TYPE_PAX_GLOBAL) {
      globalPax = { ...globalPax, ...paxOverrides(parsePaxRecords(data)) };
      continue;
    }
    if (typeFlag === TAR_TYPE_GNU_LONG_NAME) {
      longName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    longName = undefined;
    const isRegular = typeFlag === TAR_TYPE_REGULAR || typeFlag === TAR_TYPE_REGULAR_OLD;
    const isDirectory = typeFlag === TAR_TYPE_DIRECTORY;
    if (!isRegular && !isDirectory) continue;
    const path = normalizeEntryPath(name);
    if (path === '') continue;
    checkDepth(path);
    if (isRegular && size > MAX_ENTRY_BYTES) throw entryLimitError(path);
    byPath.set(path, { path, isDirectory, size: isDirectory ? 0 : size, dataStart });
  }
  return [...byPath.values()];
}
