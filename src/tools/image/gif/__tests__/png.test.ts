/**
 * The PNG codec of the GIF tools: a round trip through encodePng and decodePng, the refusals of bytes that are not a
 * PNG and of a chunk whose checksum does not match, and PNG files written by hand with the filters 0 to 4 on every row
 * and the colour types 0, 2, 3 and 4, with tRNS keys on types 0, 2 and 3.
 */
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodePng, encodePng } from '../png.js';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2 };
const WIDTH = 4;
// One filter per row, so the five rows use filters 1, 2, 3, 4 and 0.
const FILTERS = [1, 2, 3, 4, 0];

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typed.copy(out, 4);
  out.writeUInt32BE(crc32(typed), 8 + data.length);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** One row of samples under `filter`, as a PNG encoder writes it. `prior` is the row above, zeros for the first row. */
function filterRow(filter: number, row: number[], prior: number[], channels: number): number[] {
  return row.map((value, x) => {
    const a = x >= channels ? row[x - channels] : 0;
    const b = prior[x];
    const c = x >= channels ? prior[x - channels] : 0;
    let predicted = 0;
    if (filter === 1) predicted = a;
    else if (filter === 2) predicted = b;
    else if (filter === 3) predicted = (a + b) >> 1;
    else if (filter === 4) predicted = paeth(a, b, c);
    return (value - predicted) & 0xff;
  });
}

/** A PNG of 8-bit samples: rows[y] holds the samples of row y, filtered with FILTERS[y]; `extra` goes before IDAT. */
function pngOf(colorType: number, rows: number[][], extra: Buffer[]): Buffer {
  const channels = CHANNELS[colorType];
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(rows.length, 4);
  header[8] = 8;
  header[9] = colorType;
  const zeros = new Array<number>(WIDTH * channels).fill(0);
  const raw: number[] = [];
  rows.forEach((row, y) => {
    raw.push(FILTERS[y], ...filterRow(FILTERS[y], row, y > 0 ? rows[y - 1] : zeros, channels));
  });
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    ...extra,
    chunk('IDAT', deflateSync(Buffer.from(raw))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const sample = (x: number, y: number, k: number): number => (x * 53 + y * 97 + k * 29 + 11) & 0xff;

describe('PNG codec', () => {
  it('reads back the pixels it wrote, alpha included', () => {
    const data = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 0, 9, 8, 7, 255, 1, 2, 3, 4, 5, 6, 7, 8]);
    const decoded = decodePng(encodePng({ width: 3, height: 2, data }));
    expect(decoded.width).toBe(3);
    expect(decoded.height).toBe(2);
    expect(Array.from(decoded.data)).toEqual(Array.from(data));
  });

  it('refuses bytes that do not start with the PNG signature', () => {
    expect(() => decodePng(Buffer.from('GIF89a'))).toThrow('Not a PNG file.');
  });

  it('refuses a chunk whose checksum does not match', () => {
    const bytes = encodePng({ width: 1, height: 1, data: new Uint8Array([1, 2, 3, 4]) });
    // Byte 41 is the first byte of the IDAT data: the signature (8), the IHDR chunk (25) and the IDAT length and type (8).
    bytes[41] ^= 0xff;
    expect(() => decodePng(bytes)).toThrow(/checksum/);
  });

  it('decodes gray rows filtered with 1 to 4, and a tRNS colour key', () => {
    const rows = Array.from({ length: 5 }, (_, y) => Array.from({ length: WIDTH }, (_, x) => sample(x, y, 0)));
    rows[2][1] = 64;
    const bytes = pngOf(0, rows, [chunk('tRNS', Buffer.from([0, 64]))]);
    const expected = rows.flatMap((row) => row.flatMap((g) => [g, g, g, g === 64 ? 0 : 255]));
    expect(Array.from(decodePng(bytes).data)).toEqual(expected);
  });

  it('decodes RGB rows filtered with 1 to 4, and a tRNS colour key that is not every channel', () => {
    const rows = Array.from({ length: 5 }, (_, y) =>
      Array.from({ length: WIDTH }, (_, x) => [sample(x, y, 0), sample(x, y, 1), sample(x, y, 2)]).flat(),
    );
    rows[1].splice(2 * 3, 3, 10, 20, 30);
    rows[3].splice(3 * 3, 3, 10, 20, 31);
    const bytes = pngOf(2, rows, [chunk('tRNS', Buffer.from([0, 10, 0, 20, 0, 30]))]);
    const expected = rows.flatMap((row) => {
      const out: number[] = [];
      for (let x = 0; x < WIDTH; x++) {
        const [r, g, b] = row.slice(x * 3, x * 3 + 3);
        out.push(r, g, b, r === 10 && g === 20 && b === 30 ? 0 : 255);
      }
      return out;
    });
    expect(Array.from(decodePng(bytes).data)).toEqual(expected);
  });

  it('decodes palette rows filtered with 1 to 4, with the alpha of each entry from tRNS', () => {
    const palette = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]);
    const rows = Array.from({ length: 5 }, (_, y) => Array.from({ length: WIDTH }, (_, x) => (x + y * 2) & 3));
    // tRNS gives the alpha of entries 0 and 1; entries 2 and 3 have none and stay opaque.
    const alpha = [0, 128, 255, 255];
    const bytes = pngOf(3, rows, [chunk('PLTE', palette), chunk('tRNS', Buffer.from([0, 128]))]);
    const expected = rows.flatMap((row) =>
      row.flatMap((index) => [palette[index * 3], palette[index * 3 + 1], palette[index * 3 + 2], alpha[index]]),
    );
    expect(Array.from(decodePng(bytes).data)).toEqual(expected);
  });

  it('decodes gray and alpha rows filtered with 1 to 4', () => {
    const rows = Array.from({ length: 5 }, (_, y) => Array.from({ length: WIDTH * 2 }, (_, i) => sample(i, y, 3)));
    const bytes = pngOf(4, rows, []);
    const expected = rows.flatMap((row) =>
      Array.from({ length: WIDTH }, (_, x) => [row[2 * x], row[2 * x], row[2 * x], row[2 * x + 1]]).flat(),
    );
    expect(Array.from(decodePng(bytes).data)).toEqual(expected);
  });
});
