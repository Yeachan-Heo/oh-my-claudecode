import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { deflateRawSync } from 'zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveTools } from '../archive-tools.js';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const archiveRead = archiveTools[0];

beforeAll(() => {
  // The tool worker bundle is rebuilt so that the inflate task of this checkout is the one that runs.
  execFileSync(process.execPath, ['scripts/build-tool-worker.mjs'], { cwd: REPO_ROOT, stdio: 'pipe', timeout: 60_000 });
}, 60_000);

// Created when the module loads: the describe blocks below write their archives while they are collected.
const sandbox = mkdtempSync(join(tmpdir(), 'omc-archive-read-'));

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Archive builders: small writers so that every test archive is spelled out in the test.
// ---------------------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipSpec {
  name: string;
  /** Raw name bytes, for a name that is not UTF-8 (the archive then leaves the UTF-8 flag clear). */
  nameBytes?: Buffer;
  data?: string;
  /** 0 = stored, 8 = deflate. Any other number is written through, for the unsupported-method check. */
  method?: number;
  /** General purpose flags; bit 0 marks the entry as encrypted. */
  flags?: number;
  /** Written in the central directory instead of the real uncompressed size. */
  centralSize?: number;
  /** Written in the ZIP64 extra field instead of the real compressed size (needs zip64Sizes). */
  centralCompressedSize?: number;
  /** Written in the local header instead of the real compressed size. */
  localCompressedSize?: number;
  /** Written in the central directory instead of the real method. */
  centralMethod?: number;
  /** Written in the local header instead of the name. */
  localName?: string;
  /** Written in the local header instead of the real CRC. */
  localCrc?: number;
  /** Written in the central directory instead of the real CRC. */
  centralCrc?: number;
  /** Written in the local header instead of the real uncompressed size. */
  localSize?: number;
  /** Sizes go into a ZIP64 extra field of the central record; the 32-bit fields hold 0xFFFFFFFF. */
  zip64Sizes?: boolean;
}

/** The ZIP64 end record, its locator, and an end record whose 16-bit and 32-bit fields are set to 0xFFFF / 0xFFFFFFFF. */
function buildZip(specs: ZipSpec[], options: { zip64?: boolean } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const spec of specs) {
    const raw = Buffer.from(spec.data ?? '', 'utf8');
    const method = spec.method ?? 0;
    const stored = method === 8 ? deflateRawSync(raw) : raw;
    const name = spec.nameBytes ?? Buffer.from(spec.name, 'utf8');
    const localName = spec.localName === undefined ? name : Buffer.from(spec.localName, 'utf8');
    const crc = crc32(raw);
    const flags = spec.flags ?? 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(spec.localCrc ?? spec.centralCrc ?? crc, 14);
    local.writeUInt32LE(spec.localCompressedSize ?? stored.length, 18);
    local.writeUInt32LE(spec.localSize ?? raw.length, 22);
    local.writeUInt16LE(localName.length, 26);
    locals.push(local, localName, stored);

    let extra = Buffer.alloc(0);
    if (spec.zip64Sizes) {
      extra = Buffer.alloc(20);
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(16, 2);
      extra.writeBigUInt64LE(BigInt(raw.length), 4);
      extra.writeBigUInt64LE(BigInt(spec.centralCompressedSize ?? stored.length), 12);
    }
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(spec.centralMethod ?? method, 10);
    central.writeUInt32LE(spec.centralCrc ?? crc, 16);
    central.writeUInt32LE(spec.zip64Sizes ? 0xffffffff : stored.length, 20);
    central.writeUInt32LE(spec.zip64Sizes ? 0xffffffff : (spec.centralSize ?? raw.length), 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name, extra);

    offset += 30 + localName.length + stored.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const count = specs.length;
  const tail: Buffer[] = [];
  if (options.zip64) {
    const zip64End = Buffer.alloc(56);
    zip64End.writeUInt32LE(0x06064b50, 0);
    zip64End.writeBigUInt64LE(44n, 4);
    zip64End.writeUInt16LE(20, 12);
    zip64End.writeUInt16LE(20, 14);
    zip64End.writeBigUInt64LE(BigInt(count), 24);
    zip64End.writeBigUInt64LE(BigInt(count), 32);
    zip64End.writeBigUInt64LE(BigInt(centralDirectory.length), 40);
    zip64End.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + centralDirectory.length), 8);
    locator.writeUInt32LE(1, 16);
    tail.push(zip64End, locator);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(options.zip64 ? 0xffff : count, 8);
  end.writeUInt16LE(options.zip64 ? 0xffff : count, 10);
  end.writeUInt32LE(options.zip64 ? 0xffffffff : centralDirectory.length, 12);
  end.writeUInt32LE(options.zip64 ? 0xffffffff : offset, 16);
  return Buffer.concat([...locals, centralDirectory, ...tail, end]);
}

function writeArchive(name: string, bytes: Buffer): string {
  const path = join(sandbox, name);
  writeFileSync(path, bytes);
  return path;
}

async function readTool(args: { path: string; entry?: string; offset?: number; limit?: number }) {
  const result = await archiveRead.handler(args);
  return { text: result.content.map((part) => part.text).join('\n'), isError: result.isError === true };
}

// ---------------------------------------------------------------------------
// Zip: listing and reading from the central directory, with the entry checks.
// ---------------------------------------------------------------------------

describe('archive_read on a zip archive', () => {
  const zip = writeArchive(
    'basic.zip',
    buildZip([
      { name: 'a.txt', data: 'alpha\nbeta\n' },
      { name: 'dir/b.txt', data: 'gamma delta\n', method: 8 },
    ]),
  );

  it('lists the root: the file a.txt and the directory dir', async () => {
    const result = await readTool({ path: zip });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('a.txt');
    expect(result.text).toContain('dir/');
  });

  it('reads a stored file', async () => {
    const result = await readTool({ path: zip, entry: 'a.txt' });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('alpha');
    expect(result.text).toContain('beta');
  });

  it('reads a deflated file inside a directory', async () => {
    const result = await readTool({ path: zip, entry: 'dir/b.txt' });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('gamma delta');
  });

  it('lists a directory by its path', async () => {
    const result = await readTool({ path: zip, entry: 'dir' });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('b.txt');
  });

  it('returns isError for an entry that does not exist', async () => {
    const result = await readTool({ path: zip, entry: 'missing.txt' });
    expect(result.isError).toBe(true);
  });

  it('returns isError for an entry path that climbs out with ..', async () => {
    const result = await readTool({ path: zip, entry: '../a.txt' });
    expect(result.isError).toBe(true);
  });

  it('refuses an archive whose entry name is an absolute path', async () => {
    const evil = writeArchive('absolute.zip', buildZip([{ name: '/etc/hostname', data: 'x' }]));
    const result = await readTool({ path: evil });
    expect(result.isError).toBe(true);
  });

  it('refuses an archive whose entry name climbs out with ..', async () => {
    const evil = writeArchive('traversal.zip', buildZip([{ name: '../escape.txt', data: 'x' }]));
    const result = await readTool({ path: evil });
    expect(result.isError).toBe(true);
  });

  it('refuses to read an encrypted entry', async () => {
    const locked = writeArchive('locked.zip', buildZip([{ name: 'secret.txt', data: 'hidden', flags: 1 }]));
    const result = await readTool({ path: locked, entry: 'secret.txt' });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain('hidden');
  });

  it('refuses an unsupported compression method before it reads the entry data', async () => {
    // The method is checked before the data: with a huge advertised compressed size, reading first would end in
    // 'Invalid ZIP archive' (the data does not fit the file), not in the unsupported-method error.
    const bzip = writeArchive(
      'bzip.zip',
      buildZip([
        {
          name: 'data.bin',
          data: 'x',
          method: 12,
          flags: 8,
          localCrc: 0,
          localSize: 0,
          localCompressedSize: 0,
          zip64Sizes: true,
          centralCompressedSize: 2 ** 50,
        },
      ]),
    );
    const result = await readTool({ path: bzip, entry: 'data.bin' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/unsupported compression method \(12\)/);
    expect(result.text).not.toMatch(/Invalid ZIP archive/);
  });

  it('refuses a stored entry whose bytes do not match the CRC in the directory', async () => {
    const bad = writeArchive('bad-crc-stored.zip', buildZip([{ name: 'a.txt', data: 'alpha', centralCrc: 0x12345678 }]));
    const result = await readTool({ path: bad, entry: 'a.txt' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/checksum/i);
  });

  it('refuses a deflated entry whose bytes do not match the CRC in the directory', async () => {
    const bad = writeArchive(
      'bad-crc-deflated.zip',
      buildZip([{ name: 'a.txt', data: 'alpha', method: 8, centralCrc: 0x12345678 }]),
    );
    const result = await readTool({ path: bad, entry: 'a.txt' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/checksum/i);
  });

  it('returns an entry whose bytes match the CRC in the directory', async () => {
    const good = writeArchive('good-crc.zip', buildZip([{ name: 'a.txt', data: 'alpha', method: 8 }]));
    const result = await readTool({ path: good, entry: 'a.txt' });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('alpha');
  });

  it('refuses a ZIP64 compressed size the archive cannot hold, before it allocates a buffer for it', async () => {
    // The data descriptor flag lets the local header leave the sizes at zero, so the central size is the only claim.
    const oversized = writeArchive(
      'oversized-compressed.zip',
      buildZip([
        {
          name: 'data.bin',
          data: 'x'.repeat(10),
          method: 8,
          flags: 8,
          localCrc: 0,
          localSize: 0,
          localCompressedSize: 0,
          zip64Sizes: true,
          centralCompressedSize: 2 ** 50,
        },
      ]),
    );
    const result = await readTool({ path: oversized, entry: 'data.bin' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Invalid ZIP archive/);
  });

  it('cuts an archive-controlled name to 120 characters in the error text', async () => {
    const long = `../${'A'.repeat(5000)}`;
    const climbing = writeArchive('long-climb.zip', buildZip([{ name: long, data: 'x' }]));
    const result = await readTool({ path: climbing });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/climbs out of the archive/);
    expect(result.text).not.toContain('A'.repeat(121));
  });

  it('returns only the size and the type of a binary entry', async () => {
    const bin = writeArchive(
      'binary.zip',
      buildZip([{ name: 'image.bin', data: 'PK\u0000\u0001 not text', method: 8 }]),
    );
    const result = await readTool({ path: bin, entry: 'image.bin' });
    expect(result.isError).toBe(false);
    expect(result.text).toMatch(/binary/i);
    expect(result.text).not.toContain('not text');
  });

  it('refuses an entry that declares more than the 16 MiB entry limit', async () => {
    const declared = writeArchive(
      'declared-too-big.zip',
      buildZip([{ name: 'big.txt', data: 'x', centralSize: 16 * 1024 * 1024 + 1 }]),
    );
    const result = await readTool({ path: declared, entry: 'big.txt' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/per-entry limit/);
  });

  it('refuses a deflated entry whose output passes the 16 MiB entry limit', async () => {
    const bomb = writeArchive(
      'inflate-bomb.zip',
      buildZip([
        {
          name: 'bomb.txt',
          // The directory advertises one byte; the deflate stream actually holds more than the limit.
          data: 'x'.repeat(16 * 1024 * 1024 + 1),
          method: 8,
          flags: 8,
          localCrc: 0,
          localSize: 0,
          localCompressedSize: 0,
          centralSize: 1,
        },
      ]),
    );
    const result = await readTool({ path: bomb, entry: 'bomb.txt' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/per-entry limit/);
  });

  it('refuses an archive with more than 8192 entries', async () => {
    const many = writeArchive(
      'many-entries.zip',
      buildZip(Array.from({ length: 8193 }, (_, index) => ({ name: `f${index}.txt`, data: 'x' }))),
    );
    const result = await readTool({ path: many });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/too many entries/);
  });

  it('refuses a stored entry whose compressed size differs before it reads the payload', async () => {
    const mismatched = writeArchive(
      'stored-size.zip',
      buildZip([
        {
          name: 'data.bin',
          data: 'x',
          flags: 8,
          localCrc: 0,
          localSize: 0,
          localCompressedSize: 0,
          zip64Sizes: true,
          centralCompressedSize: 64 * 1024 * 1024,
        },
      ]),
    );
    const result = await readTool({ path: mismatched, entry: 'data.bin' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/does not match its size/);
  });

  it('reads a ZIP64 archive with a prepended prefix', async () => {
    const prefixed = writeArchive(
      'prefixed-zip64.zip',
      Buffer.concat([Buffer.from('PREFIX'), buildZip([{ name: 'a.txt', data: 'zip64 body', method: 8 }], { zip64: true })]),
    );
    const listing = await readTool({ path: prefixed });
    expect(listing.isError).toBe(false);
    expect(listing.text).toContain('a.txt');
    const entry = await readTool({ path: prefixed, entry: 'a.txt' });
    expect(entry.isError).toBe(false);
    expect(entry.text).toContain('zip64 body');
  });

  it('decodes an entry name without the UTF-8 flag as CP437', async () => {
    const nameBytes = Buffer.from([0x82, 0x2e, 0x74, 0x78, 0x74]); // 'é.txt' in CP437
    const cp437 = writeArchive('cp437.zip', buildZip([{ name: 'é.txt', nameBytes, data: 'cp437 body' }]));
    const listing = await readTool({ path: cp437 });
    expect(listing.isError).toBe(false);
    expect(listing.text).toContain('é.txt');
    const entry = await readTool({ path: cp437, entry: 'é.txt' });
    expect(entry.isError).toBe(false);
    expect(entry.text).toContain('cp437 body');
  });

  it('refuses a file over the 256 MB archive limit before reading it', async () => {
    const huge = join(sandbox, 'huge.zip');
    writeFileSync(huge, '');
    truncateSync(huge, 256 * 1024 * 1024 + 1);
    const result = await readTool({ path: huge });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/too large/i);
  });

  it('returns isError for a file that is not a supported archive', async () => {
    const plain = writeArchive('notes.rar', Buffer.from('not an archive'));
    const result = await readTool({ path: plain });
    expect(result.isError).toBe(true);
  });
});

describe('archive_read paging', () => {
  it('pages a newline-heavy entry without splitting the whole file', async () => {
    const blank = writeArchive('blank-lines.zip', buildZip([{ name: 'blank.txt', data: '\n'.repeat(200_000) }]));
    const first = await readTool({ path: blank, entry: 'blank.txt' });
    expect(first.isError).toBe(false);
    // One byte per line: the page stops at PAGE_BYTES and names the line it reached, of the real line count.
    expect(first.text).toContain('of 200000]');
    expect(first.text).toContain('next offset 31744');
    expect(Buffer.byteLength(first.text)).toBeLessThan(32 * 1024);

    const late = await readTool({ path: blank, entry: 'blank.txt', offset: 199_998, limit: 5 });
    expect(late.isError).toBe(false);
    expect(late.text).not.toContain('[more:');
  });

  it('pages lines by offset and limit and strips CRLF', async () => {
    const lines = writeArchive(
      'lines.zip',
      buildZip([{ name: 'lines.txt', data: Array.from({ length: 11 }, (_, i) => `line${i}\r`).join('\n') }]),
    );
    const page = await readTool({ path: lines, entry: 'lines.txt', offset: 8, limit: 2 });
    expect(page.isError).toBe(false);
    expect(page.text).toContain('line8');
    expect(page.text).toContain('line9');
    expect(page.text).not.toContain('line10');
    expect(page.text).toContain('[more: next offset 10 of 11]');
    const last = await readTool({ path: lines, entry: 'lines.txt', offset: 10 });
    expect(last.text).toContain('line10');
    expect(last.text).not.toContain('[more:');
    const past = await readTool({ path: lines, entry: 'lines.txt', offset: 11 });
    expect(past.isError).toBe(false);
    expect(past.text).not.toContain('line10');
    expect(past.text).not.toContain('[more:');
  });

  it('cuts a single line longer than a page and moves on past it', async () => {
    const long = writeArchive(
      'long-line.zip',
      buildZip([{ name: 'long.txt', data: `${'A'.repeat(40_000)}\nend\n` }]),
    );
    const first = await readTool({ path: long, entry: 'long.txt' });
    expect(first.isError).toBe(false);
    expect(first.text).toContain('A'.repeat(1000));
    expect(first.text).toContain('bytes cut]');
    expect(first.text).toContain('[more: next offset 1 of 2]');
    const second = await readTool({ path: long, entry: 'long.txt', offset: 1 });
    expect(second.text).toContain('end');
  });
});

describe('archive_read arguments', () => {
  const zip = writeArchive('arguments.zip', buildZip([{ name: 'a.txt', data: 'a\n' }]));

  it('refuses an offset below zero and a path that is not text, with the schema message, before it reads the archive', async () => {
    const offset = await readTool({ path: zip, offset: -1 });
    expect(offset.isError).toBe(true);
    expect(offset.text).toMatch(/Invalid arguments/);
    const path = await archiveRead.handler({ path: 42 } as never);
    expect(path.isError).toBe(true);
    expect(path.content[0].text).toMatch(/Invalid arguments/);
  });
});
