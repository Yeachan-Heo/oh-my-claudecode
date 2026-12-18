import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { deflateRawSync, gzipSync } from 'zlib';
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
  data?: string;
  /** 0 = stored, 8 = deflate. */
  method?: 0 | 8;
  /** General purpose flags; bit 0 marks the entry as encrypted. */
  flags?: number;
}

function buildZip(specs: ZipSpec[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const spec of specs) {
    const raw = Buffer.from(spec.data ?? '', 'utf8');
    const method = spec.method ?? 0;
    const stored = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(spec.name, 'utf8');
    const crc = crc32(raw);
    const flags = spec.flags ?? 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, stored);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += 30 + name.length + stored.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(specs.length, 8);
  end.writeUInt16LE(specs.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDirectory, end]);
}

function writeArchive(name: string, bytes: Buffer): string {
  const path = join(sandbox, name);
  writeFileSync(path, bytes);
  return path;
}

interface TarSpec {
  name: string;
  data?: string;
  /** '0' regular file (default), '5' directory, '2' symbolic link. */
  type?: '0' | '2' | '5';
  /** Bytes written for the data; defaults to the data length. */
  size?: number;
}

function tarHeader(name: string, size: number, type: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 100), 0, 'utf8');
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write(type, 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  return header;
}

/** A pax record `<len> path=<value>\n`, where <len> counts the whole record, its own digits included. */
function paxPathRecord(path: string): Buffer {
  const body = ` path=${path}\n`;
  for (let digits = 1; ; digits++) {
    const total = digits + body.length;
    if (String(total).length === digits) return Buffer.from(`${total}${body}`, 'utf8');
  }
}

function padToBlock(data: Buffer): Buffer {
  const padding = (512 - (data.length % 512)) % 512;
  return Buffer.concat([data, Buffer.alloc(padding)]);
}

/** Writes a ustar archive. A name longer than 100 bytes goes into a pax `path` record, as tar writes it. */
function buildTar(specs: TarSpec[]): Buffer {
  const parts: Buffer[] = [];
  for (const spec of specs) {
    const type = spec.type ?? '0';
    const data = Buffer.from(spec.data ?? '', 'utf8');
    const size = spec.size ?? data.length;
    if (Buffer.byteLength(spec.name) > 100) {
      const pax = paxPathRecord(spec.name);
      parts.push(tarHeader('././@PaxHeader', pax.length, 'x'), padToBlock(pax));
    }
    parts.push(tarHeader(spec.name, size, type));
    if (type === '0') parts.push(padToBlock(data));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

async function readTool(args: { path: string; entry?: string; offset?: number; limit?: number }) {
  const result = await archiveRead.handler(args);
  return { text: result.content.map((part) => part.text).join('\n'), isError: result.isError === true };
}

// ---------------------------------------------------------------------------
// C2-04a: zip, read from the central directory, with the entry checks.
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

// ---------------------------------------------------------------------------
// C2-04b: tar and tar.gz, with pax headers and the container limit.
// ---------------------------------------------------------------------------

describe('archive_read on tar and tar.gz archives', () => {
  const longName = `${'deep-directory-name/'.repeat(6)}report-with-a-long-name.txt`;

  it('returns the full name of an entry whose name is longer than 100 characters (pax path)', async () => {
    expect(longName.length).toBeGreaterThan(100);
    const tgz = writeArchive(
      'long-names.tar.gz',
      gzipSync(buildTar([{ name: longName, data: 'long name content\n' }, { name: 'short.txt', data: 'short\n' }])),
    );
    const listing = await readTool({ path: tgz });
    expect(listing.isError).toBe(false);
    expect(listing.text).toContain(longName.split('/')[0]);
    const content = await readTool({ path: tgz, entry: longName });
    expect(content.isError).toBe(false);
    expect(content.text).toContain('long name content');
  });

  it('reads a plain tar and a .tgz file', async () => {
    const tar = writeArchive('plain.tar', buildTar([{ name: 'notes/todo.txt', data: 'write tests\n' }]));
    const tgz = writeArchive('plain.tgz', gzipSync(buildTar([{ name: 'notes/todo.txt', data: 'write tests\n' }])));
    for (const path of [tar, tgz]) {
      const result = await readTool({ path, entry: 'notes/todo.txt' });
      expect(result.isError).toBe(false);
      expect(result.text).toContain('write tests');
    }
  });

  it('lists a directory entry from the tar headers', async () => {
    const tar = writeArchive(
      'dirs.tar',
      buildTar([{ name: 'src/', type: '5' }, { name: 'src/index.ts', data: 'export {};\n' }]),
    );
    const result = await readTool({ path: tar, entry: 'src' });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('index.ts');
  });

  it('refuses a tar with more than 8192 entries', async () => {
    const specs: TarSpec[] = Array.from({ length: 9000 }, (_, index) => ({ name: `f${index}.txt` }));
    const many = writeArchive('many.tar', buildTar(specs));
    const result = await readTool({ path: many });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/too many entries/);
  }, 30_000);

  it('refuses a tar.gz that expands past 64 MB', async () => {
    const fifteenMb = 15 * 1024 * 1024;
    const specs: TarSpec[] = Array.from({ length: 5 }, (_, index) => ({
      name: `zeros-${index}.bin`,
      data: '\0'.repeat(fifteenMb),
    }));
    const big = writeArchive('big.tar.gz', gzipSync(buildTar(specs)));
    const result = await readTool({ path: big });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/64 MB|limit/);
  }, 60_000);

  it('refuses a tar entry whose name climbs out with ..', async () => {
    const evil = writeArchive('traversal.tar', buildTar([{ name: '../escape.txt', data: 'x' }]));
    const result = await readTool({ path: evil });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/climbs out/);
  });
});
