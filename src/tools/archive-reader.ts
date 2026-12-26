/**
 * Reads the entry list of an archive and the bytes of one entry, for archive_read. The header checks follow the
 * gajae-code archive reader (packages/coding-agent/src/tools/archive-reader.ts, MIT). That reader unpacks every
 * entry when the archive is opened. This one does not: a zip is read from its central directory only, a tar from its
 * headers, and an entry is read, or inflated in the tool worker, when it is read.
 */
import { open, readFile, stat, type FileHandle } from 'fs/promises';
import { runInWorker } from './run-in-worker.js';

export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
/** The tar container, after gunzip. A plain tar file is bounded by MAX_ARCHIVE_BYTES only. */
export const MAX_TAR_CONTAINER_BYTES = 64 * 1024 * 1024;
/**
 * A tar.gz file: its container plus the gzip framing. Deflate adds at most 5 bytes per 64 KB stored block, so 1 MB of
 * slack is ample. A larger file cannot hold a container within MAX_TAR_CONTAINER_BYTES: it is refused before it is read.
 */
const MAX_TAR_GZ_FILE_BYTES = MAX_TAR_CONTAINER_BYTES + 1024 * 1024;
export const MAX_ENTRY_COUNT = 8192;
export const MAX_PATH_DEPTH = 48;
export const INFLATE_TIMEOUT_MS = 20_000;

const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP_CENTRAL_DIRECTORY_FILE = 0x02014b50;
const ZIP_LOCAL_FILE = 0x04034b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY = 0x06064b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR = 0x07064b50;
const ZIP64_EXTRA_FIELD = 0x0001;
const ZIP_UNICODE_PATH_EXTRA_FIELD = 0x7075;
const ZIP_MAX_COMMENT_BYTES = 0xffff;
const ZIP_UINT16_MAX = 0xffff;
const ZIP_UINT32_MAX = 0xffffffff;
const ZIP_FLAG_ENCRYPTED = 0x0001;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
const ZIP_FLAG_UTF8_NAME = 0x0800;

// CP437 (IBM PC) bytes 0x80-0xFF. Legacy ZIP names without the UTF-8 flag use this code page.
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅ' +
  'ÉæÆôöòûùÿÖÜ¢£¥₧ƒ' +
  'áíóúñÑªº¿⌐¬½¼¡«»' +
  '░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧' +
  '╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩' +
  '≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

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
    throw new Error(`Archive path is absolute: ${shortName(raw)}`);
  }
  const parts: string[] = [];
  for (const part of slashed.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new Error(`Archive path climbs out of the archive: ${shortName(raw)}`);
    parts.push(part);
  }
  return parts.join('/');
}

/** An entry name from the archive, cut for an error message: archive-controlled text is never printed whole. */
function shortName(name: string): string {
  return name.length > 120 ? `${name.slice(0, 120)}…` : name;
}

function decodeCp437(bytes: Buffer): string {
  let out = '';
  for (const byte of bytes) {
    out += byte < 0x80 ? String.fromCharCode(byte) : CP437_HIGH[byte - 0x80];
  }
  return out;
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function findExtraField(extra: Buffer, id: number): Buffer | undefined {
  for (let at = 0; at + 4 <= extra.length; ) {
    const fieldId = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    if (at + 4 + length > extra.length) throw invalidZip();
    if (fieldId === id) return extra.subarray(at + 4, at + 4 + length);
    at += 4 + length;
  }
  return undefined;
}

function decodeZipName(nameBytes: Buffer, flags: number, extra: Buffer): string {
  if (flags & ZIP_FLAG_UTF8_NAME) return nameBytes.toString('utf8');
  const unicodePath = findExtraField(extra, ZIP_UNICODE_PATH_EXTRA_FIELD);
  if (
    unicodePath !== undefined &&
    unicodePath.length >= 5 &&
    unicodePath[0] === 1 &&
    unicodePath.readUInt32LE(1) === crc32(nameBytes)
  ) {
    return unicodePath.subarray(5).toString('utf8');
  }
  return decodeCp437(nameBytes);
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
 * Opens an archive by its file name. A zip is read from its central directory only. A tar is read from its headers,
 * and an entry's bytes are read from the file when the entry is read. A tar.gz file over MAX_TAR_GZ_FILE_BYTES is
 * refused before it is read. A tar.gz is inflated in the tool worker on each call, up to MAX_TAR_CONTAINER_BYTES, and
 * its entries are read from the inflated buffer.
 */
export async function openArchive(path: string): Promise<OpenArchive> {
  const format = archiveFormat(path);
  if (format === 'zip') return openZip(path);
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
  const limit = format === 'tar.gz' ? MAX_TAR_GZ_FILE_BYTES : MAX_ARCHIVE_BYTES;
  if (info.size > limit) {
    throw new Error(
      `Archive too large to open: ${info.size} bytes (limit ${limit}). Extract a subset with a dedicated tool.`,
    );
  }
  if (format === 'tar.gz') {
    const container = await inflateTarContainer(await readFile(path));
    const source: TarSource = { size: container.length, read: async (at, length) => container.subarray(at, at + length) };
    return { format, entries: await openTarEntries(source), close: async () => {} };
  }
  const handle = await open(path, 'r');
  try {
    const source: TarSource = { size: info.size, read: (at, length) => readTarBytes(handle, at, length) };
    return { format, entries: await openTarEntries(source), close: () => handle.close() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * Opens a zip by its file name, whatever the extension: a .docx, .xlsx or .pptx file is a zip package too. The entries
 * are read on demand, as in openArchive.
 */
export async function openZip(path: string): Promise<OpenArchive> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
  if (info.size > MAX_ARCHIVE_BYTES) {
    throw new Error(
      `Archive too large to open: ${info.size} bytes (limit ${MAX_ARCHIVE_BYTES}). Extract a subset with a dedicated tool.`,
    );
  }
  const handle = await open(path, 'r');
  try {
    const entries = new Map<string, ArchiveEntry>();
    const records = await readZipDirectory(handle, info.size);
    for (const record of records) addZipEntry(entries, handle, record);
    return { format: 'zip', entries, close: () => handle.close() };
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
  nameBytes: Buffer;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

function invalidZip(): Error {
  return new Error('Invalid ZIP archive');
}

function headerMismatch(name: string): Error {
  return new Error(`Archive entry does not match its local header: ${name.slice(0, 120)}`);
}

function readUint64(buffer: Buffer, at: number): number {
  if (at < 0 || at + 8 > buffer.length) throw invalidZip();
  const value = buffer.readBigUInt64LE(at);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw invalidZip();
  return Number(value);
}

/**
 * The ZIP64 extra field (id 0x0001) of a central record. It holds the 64-bit values of the fields that are 0xFFFFFFFF
 * in the record, in the order size, compressed size, offset. Other fields keep their 32-bit values.
 */
function resolveZip64Fields(
  extra: Buffer,
  values: { size: number; compressed: number; offset: number },
): { size: number; compressed: number; offset: number } {
  const needsSize = values.size === ZIP_UINT32_MAX;
  const needsCompressed = values.compressed === ZIP_UINT32_MAX;
  const needsOffset = values.offset === ZIP_UINT32_MAX;
  if (!needsSize && !needsCompressed && !needsOffset) return values;
  const field = findExtraField(extra, ZIP64_EXTRA_FIELD);
  if (field === undefined) throw invalidZip();
  const resolved = { ...values };
  let at = 0;
  if (needsSize) {
    resolved.size = readUint64(field, at);
    at += 8;
  }
  if (needsCompressed) {
    resolved.compressed = readUint64(field, at);
    at += 8;
  }
  if (needsOffset) resolved.offset = readUint64(field, at);
  return resolved;
}

/** Reads exactly `length` bytes at `position`; a short read means the archive is truncated. */
async function readExact(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw invalidZip();
  return buffer;
}

const ZIP64_END_RECORD_FIELDS_BYTES = 44;
const ZIP64_END_RECORD_MIN_BYTES = 12 + ZIP64_END_RECORD_FIELDS_BYTES;
/** How far before the locator the ZIP64 end record may start (its extensible data sector is capped here). */
const ZIP64_END_RECORD_SEARCH_BYTES = 64 * 1024;

/**
 * The ZIP64 end record, and its physical offset, from the locator that follows it. The record ends where the locator
 * begins; the size in its own header gives its start, so a prefix before a self-extracting archive is no obstacle.
 */
async function findZip64EndRecord(
  handle: FileHandle,
  locatorPosition: number,
): Promise<{ start: number; record: Buffer }> {
  const windowStart = Math.max(0, locatorPosition - ZIP64_END_RECORD_MIN_BYTES - ZIP64_END_RECORD_SEARCH_BYTES);
  const window = await readExact(handle, windowStart, locatorPosition - windowStart);
  for (let at = window.length - ZIP64_END_RECORD_MIN_BYTES; at >= 0; at--) {
    if (window.readUInt32LE(at) !== ZIP64_END_OF_CENTRAL_DIRECTORY) continue;
    const size = readUint64(window, at + 4);
    if (size < ZIP64_END_RECORD_FIELDS_BYTES || windowStart + at + 12 + size !== locatorPosition) continue;
    return { start: windowStart + at, record: window.subarray(at, at + ZIP64_END_RECORD_MIN_BYTES) };
  }
  throw invalidZip();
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
  const entriesOnDisk16 = tail.readUInt16LE(eocd + 8);
  const entryCount16 = tail.readUInt16LE(eocd + 10);
  const centralSize32 = tail.readUInt32LE(eocd + 12);
  const centralOffset32 = tail.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || centralDisk !== 0) throw invalidZip();
  if (entriesOnDisk16 !== ZIP_UINT16_MAX && entriesOnDisk16 !== entryCount16) throw invalidZip();

  const endOffset = size - tailLength + eocd;
  const needsZip64 =
    entryCount16 === ZIP_UINT16_MAX || centralSize32 === ZIP_UINT32_MAX || centralOffset32 === ZIP_UINT32_MAX;
  const locator = endOffset >= 20 ? await readExact(handle, endOffset - 20, 20) : undefined;
  const hasLocator = locator !== undefined && locator.readUInt32LE(0) === ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR;
  if (needsZip64 && !hasLocator) throw invalidZip();

  let entryCount = entryCount16;
  let centralSize = centralSize32;
  let centralOffset = centralOffset32;
  let centralEnd = endOffset;
  if (locator && hasLocator) {
    // The ZIP64 end record sits right before the locator. The locator stores its offset from the start of the archive,
    // so an archive with a prepended prefix records an offset that is smaller than the physical one; the record is
    // located from the end instead.
    const locatorDisk = locator.readUInt32LE(4);
    const recordedOffset = readUint64(locator, 8);
    const totalDisks = locator.readUInt32LE(16);
    if (locatorDisk !== 0 || totalDisks !== 1) throw invalidZip();
    const { start: zip64EndOffset, record } = await findZip64EndRecord(handle, endOffset - 20);
    if (zip64EndOffset < recordedOffset) throw invalidZip();
    const recordSize = readUint64(record, 4);
    if (recordSize < 44) throw invalidZip();
    if (record.readUInt32LE(16) !== 0 || record.readUInt32LE(20) !== 0) throw invalidZip();
    const entriesOnDisk = readUint64(record, 24);
    entryCount = readUint64(record, 32);
    centralSize = readUint64(record, 40);
    centralOffset = readUint64(record, 48);
    if (entriesOnDisk !== entryCount) throw invalidZip();
    if (
      (entryCount16 !== ZIP_UINT16_MAX && entryCount16 !== entryCount) ||
      (centralSize32 !== ZIP_UINT32_MAX && centralSize32 !== centralSize) ||
      (centralOffset32 !== ZIP_UINT32_MAX && centralOffset32 !== centralOffset)
    ) {
      throw invalidZip();
    }
    centralEnd = zip64EndOffset;
  }
  if (entryCount > MAX_ENTRY_COUNT) throw entryCountError();

  if (centralSize > centralEnd) throw invalidZip();
  const centralStart = centralEnd - centralSize;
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
    const crc32 = central.readUInt32LE(at + 16);
    const compressed32 = central.readUInt32LE(at + 20);
    const uncompressed32 = central.readUInt32LE(at + 24);
    const nameLength = central.readUInt16LE(at + 28);
    const extraLength = central.readUInt16LE(at + 30);
    const commentLength = central.readUInt16LE(at + 32);
    const disk16 = central.readUInt16LE(at + 34);
    const localOffset32 = central.readUInt32LE(at + 42);
    const nameStart = at + 46;
    const extraStart = nameStart + nameLength;
    const recordLength = 46 + nameLength + extraLength + commentLength;
    if (at + recordLength > central.length || disk16 !== 0) throw invalidZip();
    const nameBytes = central.subarray(nameStart, extraStart);
    const extra = central.subarray(extraStart, extraStart + extraLength);
    const fields = resolveZip64Fields(extra, {
      size: uncompressed32,
      compressed: compressed32,
      offset: localOffset32,
    });
    records.push({
      name: decodeZipName(nameBytes, flags, extra),
      nameBytes,
      flags,
      method,
      crc32,
      compressedSize: fields.compressed,
      size: fields.size,
      localOffset: fields.offset + offsetCorrection,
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
    throw new Error(`Archive entry is encrypted and cannot be read: ${shortName(record.name)}`);
  }
  if (record.size > MAX_ENTRY_BYTES) throw entryLimitError(record.name);
  // The method is checked before any of the data is read: a stub entry may advertise a compressed size near the
  // archive limit, and allocating it only to refuse the method would waste the whole buffer.
  if (record.method !== 0 && record.method !== 8) {
    throw new Error(`Archive entry uses an unsupported compression method (${record.method}): ${shortName(record.name)}`);
  }

  const local = await readExact(handle, record.localOffset, 30);
  if (local.readUInt32LE(0) !== ZIP_LOCAL_FILE) throw invalidZip();
  const nameLength = local.readUInt16LE(26);
  const extraLength = local.readUInt16LE(28);
  const localName = await readExact(handle, record.localOffset + 30, nameLength);
  if (
    local.readUInt16LE(6) !== record.flags ||
    local.readUInt16LE(8) !== record.method ||
    !localName.equals(record.nameBytes)
  ) {
    throw headerMismatch(record.name);
  }
  // A data descriptor (flag 0x0008) lets the local header leave the CRC and sizes at zero; a zip64 writer may put
  // 0xFFFFFFFF there and the real values in an extra field. Any other value must equal the central record.
  const hasDescriptor = (record.flags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0;
  const agrees = (local: number, expected: number): boolean =>
    local === expected || local === ZIP_UINT32_MAX || (hasDescriptor && local === 0);
  if (
    !agrees(local.readUInt32LE(14), record.crc32) ||
    !agrees(local.readUInt32LE(18), record.compressedSize) ||
    !agrees(local.readUInt32LE(22), record.size)
  ) {
    throw headerMismatch(record.name);
  }
  const dataStart = record.localOffset + 30 + nameLength + extraLength;
  // The size comes from the central directory, which the archive controls. The data must lie inside the file, and the
  // buffer for it is capped, before anything is allocated. A stored entry is checked for its stored size first, so a
  // mismatched pair never allocates the advertised compressed size.
  if (record.method === 0 && record.compressedSize !== record.size) throw sizeMismatch(record.name);
  const { size: fileSize } = await handle.stat();
  if (record.compressedSize > MAX_ARCHIVE_BYTES || dataStart + record.compressedSize > fileSize) throw invalidZip();
  const packed = await readExact(handle, dataStart, record.compressedSize);

  if (record.method === 0) {
    if (record.compressedSize !== record.size) throw sizeMismatch(record.name);
    if (crc32(packed) !== record.crc32) throw crcMismatch(record.name);
    return packed;
  }
  const result = (await runInWorker(
    'inflate',
    { data: packed, gzip: false, maxOutputLength: MAX_ENTRY_BYTES },
    INFLATE_TIMEOUT_MS,
  )) as InflateResult;
  if ('overLimit' in result) throw entryLimitError(record.name);
  if (result.data.length !== record.size) throw sizeMismatch(record.name);
  if (crc32(result.data) !== record.crc32) throw crcMismatch(record.name);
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
/** The largest pax or GNU long-name record. Those records are read whole, so they are capped before any read. */
const MAX_TAR_META_BYTES = 1024 * 1024;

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

/**
 * The bytes of a tar container. A plain tar is read from its file, a tar.gz from the buffer it inflates to. `read` is
 * only called for a range inside `size`.
 */
interface TarSource {
  size: number;
  read(at: number, length: number): Promise<Buffer>;
}

function truncatedTar(): Error {
  return new Error('Truncated tar entry');
}

function metaRecordTooLarge(): Error {
  return new Error(`Archive header record is too large (limit ${MAX_TAR_META_BYTES} bytes)`);
}

/** Reads `length` bytes of a plain tar at `position`; a short read means the file was cut while it was read. */
async function readTarBytes(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  if (length === 0) return buffer;
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw truncatedTar();
  return buffer;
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
  // POSIX ustar is 'ustar\0' then version '00'. A GNU header ('ustar  \0') has no prefix: 345-376 hold atime and ctime.
  const isUstar = header.toString('latin1', 257, 263) === 'ustar\0' && header.toString('latin1', 263, 265) === '00';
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

/** The entries of a tar container. Only headers are read here; an entry's bytes are read by its `read`. */
async function openTarEntries(source: TarSource): Promise<Map<string, ArchiveEntry>> {
  const entries = new Map<string, ArchiveEntry>();
  for (const record of await parseTar(source)) {
    entries.set(record.path, {
      path: record.path,
      isDirectory: record.isDirectory,
      size: record.size,
      read: async () => {
        if (record.isDirectory) throw new Error(`Archive path is a directory: ${record.path}`);
        // The limit is checked when the entry is read, as for zip, so the listing and the other entries still work.
        if (record.size > MAX_ENTRY_BYTES) throw entryLimitError(record.path);
        return source.read(record.dataStart, record.size);
      },
    });
  }
  return entries;
}

/**
 * Walks the headers of a tar container. A pax header or a GNU long name sets the name or size of the entry that
 * follows it; those records are read whole. Regular files and directories are kept, other types (links, devices) are
 * skipped, and the bodies of kept entries are not read.
 */
async function parseTar(source: TarSource): Promise<TarRecord[]> {
  const byPath = new Map<string, TarRecord>();
  let offset = 0;
  let entryCount = 0;
  let longName: string | undefined;
  let nextPax: PaxOverrides | undefined;
  let globalPax: PaxOverrides = {};
  while (offset < source.size) {
    if (source.size - offset < TAR_BLOCK_BYTES) {
      // Zero bytes after the last entry are padding. Any other byte is a header cut short.
      const tail = await source.read(offset, source.size - offset);
      if (tail.some((byte) => byte !== 0)) throw truncatedTar();
      break;
    }
    const header = await source.read(offset, TAR_BLOCK_BYTES);
    if (header.every((byte) => byte === 0)) break;
    const headerSize = tarOctal(header, 124, 12);
    if (!Number.isSafeInteger(headerSize) || headerSize < 0) throw new Error('Unsupported tar size encoding');
    const typeFlag = header[156];
    const isMetaRecord =
      typeFlag === TAR_TYPE_PAX_NEXT || typeFlag === TAR_TYPE_PAX_GLOBAL || typeFlag === TAR_TYPE_GNU_LONG_NAME;
    let name = longName ?? tarEntryName(header);
    let size = headerSize;
    if (!isMetaRecord) {
      name = nextPax?.path ?? globalPax.path ?? name;
      size = nextPax?.size ?? globalPax.size ?? size;
      nextPax = undefined;
    }
    entryCount += 1;
    if (entryCount > MAX_ENTRY_COUNT) throw entryCountError();

    if (isMetaRecord && size > MAX_TAR_META_BYTES) throw metaRecordTooLarge();

    const dataStart = offset + TAR_BLOCK_BYTES;
    const dataEnd = dataStart + size;
    if (dataEnd > source.size) throw truncatedTar();
    offset = dataStart + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;

    if (typeFlag === TAR_TYPE_PAX_NEXT) {
      nextPax = paxOverrides(parsePaxRecords(await source.read(dataStart, size)));
      continue;
    }
    if (typeFlag === TAR_TYPE_PAX_GLOBAL) {
      globalPax = { ...globalPax, ...paxOverrides(parsePaxRecords(await source.read(dataStart, size))) };
      continue;
    }
    if (typeFlag === TAR_TYPE_GNU_LONG_NAME) {
      longName = tarText(await source.read(dataStart, size), 0, size);
      continue;
    }
    longName = undefined;
    const isRegular = typeFlag === TAR_TYPE_REGULAR || typeFlag === TAR_TYPE_REGULAR_OLD;
    // Older writers mark a directory as a regular entry whose name ends in '/', as zip does.
    const trailingSlash = name.endsWith('/') || name.endsWith('\\');
    const isDirectory = typeFlag === TAR_TYPE_DIRECTORY || (isRegular && trailingSlash);
    if (!isRegular && !isDirectory) continue;
    const path = normalizeEntryPath(name);
    if (path === '') continue;
    checkDepth(path);
    byPath.set(path, { path, isDirectory, size: isDirectory ? 0 : size, dataStart });
  }
  return [...byPath.values()];
}

function crcMismatch(name: string): Error {
  return new Error(`Archive entry does not match its CRC in the archive directory: ${name.slice(0, 120)}`);
}
