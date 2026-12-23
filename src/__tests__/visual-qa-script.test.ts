import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(process.cwd(), 'skills', 'visual-qa', 'scripts', 'visual-qa.mjs');
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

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
  const typeBytes = Buffer.from(type, 'latin1');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, crc]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type: number, row: Buffer, prior: Buffer, bpp: number): Buffer {
  const out = Buffer.alloc(row.length);
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prior[i];
    const c = i >= bpp ? prior[i - bpp] : 0;
    const predictor = [0, a, b, (a + b) >> 1, paeth(a, b, c)][type];
    out[i] = (row[i] - predictor) & 0xff;
  }
  return out;
}

interface PngSpec {
  width: number;
  height: number;
  colorType: number;
  bitDepth?: number;
  interlace?: number;
  pixel: (x: number, y: number) => number[];
  filters?: (y: number) => number;
}

function makePng(spec: PngSpec): Buffer {
  const bpp = CHANNELS[spec.colorType];
  const rowLength = spec.width * bpp;
  let prior = Buffer.alloc(rowLength);
  const rows: Buffer[] = [];
  for (let y = 0; y < spec.height; y++) {
    const row = Buffer.alloc(rowLength);
    for (let x = 0; x < spec.width; x++) {
      spec.pixel(x, y).forEach((value, channel) => {
        row[x * bpp + channel] = value;
      });
    }
    const type = spec.filters ? spec.filters(y) : 0;
    rows.push(Buffer.concat([Buffer.from([type]), filterRow(type, row, prior, bpp)]));
    prior = row;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(spec.width, 0);
  header.writeUInt32BE(spec.height, 4);
  header[8] = spec.bitDepth ?? 8;
  header[9] = spec.colorType;
  header[12] = spec.interlace ?? 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const gradient = (x: number, y: number): number[] => [(x * 31 + y * 17) & 255, (x * 7) & 255, (y * 50) & 255, 255];

let dir = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-visual-qa-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: Buffer | string): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

function run(args: string[]): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf-8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('visual-qa image-diff', () => {
  it('counts differing pixels and puts the top-left cell first', () => {
    const a = write('diff-a.png', makePng({ width: 4, height: 4, colorType: 6, pixel: gradient }));
    const b = write(
      'diff-b.png',
      makePng({
        width: 4,
        height: 4,
        colorType: 6,
        pixel: (x, y) => {
          const p = gradient(x, y);
          if ((x === 0 && y === 0) || (x === 1 && y === 0) || (x === 0 && y === 1)) p[0] = (p[0] + 10) & 255;
          return p;
        },
      })
    );
    const result = run(['image-diff', a, b, '--json']);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ dimensionsMatch: true, diffPixels: 3, diffRatio: 3 / 16 });
    expect(report.hotspots[0]).toEqual({ cell: 0, diffPixels: 1 });
  });

  it.each([0, 1, 2, 3])('counts a difference in channel %i of an RGBA image', (channel) => {
    const a = write(`chan-a-${channel}.png`, makePng({ width: 2, height: 2, colorType: 6, pixel: () => [10, 10, 10, 255] }));
    const b = write(
      `chan-b-${channel}.png`,
      makePng({
        width: 2,
        height: 2,
        colorType: 6,
        pixel: (x, y) => {
          const p = [10, 10, 10, 255];
          if (x === 0 && y === 0) p[channel] = 20;
          return p;
        },
      })
    );
    expect(JSON.parse(run(['image-diff', a, b, '--json']).stdout)).toMatchObject({ diffPixels: 1 });
  });

  it('counts a difference in the alpha channel of a grey-alpha image', () => {
    const a = write('ga-a.png', makePng({ width: 2, height: 2, colorType: 4, pixel: () => [10, 255] }));
    const b = write(
      'ga-b.png',
      makePng({ width: 2, height: 2, colorType: 4, pixel: (x, y) => [10, x === 0 && y === 0 ? 200 : 255] })
    );
    expect(JSON.parse(run(['image-diff', a, b, '--json']).stdout)).toMatchObject({ diffPixels: 1 });
  });

  it('orders hotspots by differing pixels, not by cell, and keeps at most five', () => {
    const a = write('hot-a.png', makePng({ width: 16, height: 16, colorType: 6, pixel: gradient }));
    const changed = (points: Array<[number, number]>) =>
      write(
        `hot-${points.length}.png`,
        makePng({
          width: 16,
          height: 16,
          colorType: 6,
          pixel: (x, y) => {
            const p = gradient(x, y);
            if (points.some(([px, py]) => px === x && py === y)) p[0] = (p[0] + 10) & 255;
            return p;
          },
        })
      );
    // Cell 0 has one differing pixel; cell 36 has three, so it must come first.
    const first = run(['image-diff', a, changed([[0, 0], [8, 8], [9, 8], [8, 9]]), '--json']);
    expect(JSON.parse(first.stdout).hotspots).toEqual([
      { cell: 36, diffPixels: 3 },
      { cell: 0, diffPixels: 1 },
    ]);
    // Six differing cells in one row: the report keeps the five first ones.
    const capped = run(['image-diff', a, changed([[0, 0], [2, 0], [4, 0], [6, 0], [8, 0], [10, 0]]), '--json']);
    const report = JSON.parse(capped.stdout);
    expect(report.diffPixels).toBe(6);
    expect(report.hotspots).toHaveLength(5);
  });

  it('rejects a PNG whose IDAT chunk fails its CRC', () => {
    const png = makePng({ width: 4, height: 4, colorType: 6, pixel: gradient });
    png[41] ^= 0xff; // first byte of the IDAT data: the IHDR chunk ends at byte 33, IDAT data starts at 41
    const file = write('crc.png', png);
    const result = run(['image-diff', file, file]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('CRC mismatch in IDAT');
  });

  it('rejects a PNG truncated inside its IDAT chunk', () => {
    const png = makePng({ width: 4, height: 4, colorType: 6, pixel: gradient });
    const file = write('truncated.png', png.subarray(0, 46));
    const result = run(['image-diff', file, file]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('truncated IDAT chunk');
  });

  it('rejects an interlaced PNG by name', () => {
    const file = write('interlaced.png', makePng({ width: 4, height: 4, colorType: 6, interlace: 1, pixel: gradient }));
    const result = run(['image-diff', file, file]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('interlaced PNG is not supported');
  });

  it('rejects a palette PNG (colour type 3) by name', () => {
    const png = Buffer.from(makePng({ width: 2, height: 2, colorType: 2, pixel: () => [1, 2, 3] }));
    png[25] = 3; // colour type byte: IHDR data starts at 16, colour type is its ninth byte
    png.writeUInt32BE(crc32(png.subarray(12, 29)), 29);
    const file = write('palette.png', png);
    const result = run(['image-diff', file, file]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('unsupported PNG colour type 3');
  });

  it('exits 0 with zero differing pixels for identical images', () => {
    const a = write('same-a.png', makePng({ width: 4, height: 4, colorType: 6, pixel: gradient }));
    const b = write('same-b.png', makePng({ width: 4, height: 4, colorType: 6, pixel: gradient }));
    const result = run(['image-diff', a, b, '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ dimensionsMatch: true, diffPixels: 0 });
  });

  it('reports a size mismatch as dimensionsMatch false and exits 1', () => {
    const a = write('size-a.png', makePng({ width: 4, height: 4, colorType: 6, pixel: gradient }));
    const b = write('size-b.png', makePng({ width: 5, height: 5, colorType: 6, pixel: gradient }));
    const result = run(['image-diff', a, b, '--json']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ dimensionsMatch: false, diffPixels: null });
  });

  it('rejects a non-PNG input with exit 2', () => {
    const text = write('note.txt', 'not an image\n');
    const result = run(['image-diff', text, text]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('not a PNG');
  });

  it('names an unsupported bit depth and exits 2', () => {
    const deep = write('deep.png', makePng({ width: 2, height: 2, colorType: 2, bitDepth: 16, pixel: () => [1, 2, 3] }));
    const result = run(['image-diff', deep, deep]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('bit depth 16');
  });

  it.each([0, 2, 4, 6])('decodes every PNG filter type for colour type %i', (colorType) => {
    const pixel = (x: number, y: number): number[] => gradient(x, y).slice(0, CHANNELS[colorType]);
    const plain = write(`plain-${colorType}.png`, makePng({ width: 7, height: 5, colorType, pixel }));
    const filtered = write(
      `filtered-${colorType}.png`,
      makePng({ width: 7, height: 5, colorType, pixel, filters: (y) => y % 5 })
    );
    const result = run(['image-diff', plain, filtered, '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ dimensionsMatch: true, diffPixels: 0 });
  });

  it('treats opaque RGB and RGBA pixels of one colour as equal', () => {
    const rgb = write('rgb.png', makePng({ width: 2, height: 2, colorType: 2, pixel: (x, y) => [x * 100, y * 100, 7] }));
    const rgba = write(
      'rgba.png',
      makePng({ width: 2, height: 2, colorType: 6, pixel: (x, y) => [x * 100, y * 100, 7, 255] })
    );
    expect(run(['image-diff', rgb, rgba, '--json']).code).toBe(0);
  });

  it('ignores channel deltas at or below --threshold', () => {
    const base = write('thr-a.png', makePng({ width: 2, height: 2, colorType: 6, pixel: () => [10, 10, 10, 255] }));
    const near = write(
      'thr-b.png',
      makePng({
        width: 2,
        height: 2,
        colorType: 6,
        pixel: (x, y) => (x === 1 && y === 1 ? [15, 10, 10, 255] : [10, 10, 10, 255]),
      })
    );
    expect(JSON.parse(run(['image-diff', base, near, '--json', '--threshold', '5']).stdout)).toMatchObject({
      diffPixels: 0,
    });
    expect(JSON.parse(run(['image-diff', base, near, '--json', '--threshold', '4']).stdout)).toMatchObject({
      diffPixels: 1,
    });
  });
});

describe('visual-qa tui-check', () => {
  it('reports only the line whose right border left the frame', () => {
    const file = write('frame.txt', ['┌────┐', '│ ab │', '│ ab│', '└────┘', ''].join('\n'));
    const result = run(['tui-check', file, '--json']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ findings: [{ line: 3, rule: 'border-misaligned' }] });
  });

  it('reports a line whose right border moved by more than one cell', () => {
    const file = write('wide-shift.txt', ['│ ab   │', '│ cd   │', '│ 한글   │', ''].join('\n'));
    const result = run(['tui-check', file, '--json']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ findings: [{ line: 3, rule: 'border-misaligned' }] });
  });

  it('counts CJK characters as two columns against --cols', () => {
    const file = write('cjk.txt', '│ 日本語 │\n');
    expect(run(['tui-check', file, '--cols', '10', '--json']).code).toBe(0);
    const narrow = run(['tui-check', file, '--cols', '9', '--json']);
    expect(narrow.code).toBe(1);
    expect(JSON.parse(narrow.stdout)).toEqual({ findings: [{ line: 1, rule: 'overflow' }] });
  });

  it('reports only the line whose right border left the frame, not the rows after it', () => {
    const file = write('cascade.txt', ['┌────┐', '│ ab │', '│ ab│', '│ ab │', '└────┘', ''].join('\n'));
    expect(JSON.parse(run(['tui-check', file, '--json']).stdout)).toEqual({
      findings: [{ line: 3, rule: 'border-misaligned' }],
    });
  });

  it('flags a bad framed row that comes right after the top border', () => {
    const file = write('top-bad.txt', ['┌────┐', '│ ab│', '│ ab │', '│ ab │', '└────┘', ''].join('\n'));
    expect(JSON.parse(run(['tui-check', file, '--json']).stdout)).toEqual({
      findings: [{ line: 2, rule: 'border-misaligned' }],
    });
  });

  it('counts combining kana marks and variation selectors as zero columns', () => {
    const file = write('zero-width.txt', ['│ か\u3099 │', '│ \u{1F600}\uFE0F │', ''].join('\n'));
    const result = run(['tui-check', file, '--cols', '6', '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ findings: [] });
  });

  it('flags U+FFFD replacement characters', () => {
    const file = write('replacement.txt', 'ok \uFFFD\n');
    const result = run(['tui-check', file, '--json']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ findings: [{ line: 1, rule: 'replacement-char' }] });
  });

  it('counts Emoji_Presentation characters outside the wide ranges as two columns', () => {
    const file = write('emoji.txt', ['│ ✅ │', '│ 🚀 │', '│ ab │', ''].join('\n'));
    expect(JSON.parse(run(['tui-check', file, '--json']).stdout)).toEqual({ findings: [] });
  });

  it('accepts a shorter panel beside a longer one when a corner marks the inner edge', () => {
    const file = write(
      'short-panel.txt',
      ['│ a   │ │ long │', '│ a   │ │ long │', '└─────┘ │ long │', '┌───┐   │ long │', '│ b │   │ long │', ''].join('\n'),
    );
    expect(JSON.parse(run(['tui-check', file, '--json']).stdout)).toEqual({ findings: [] });
  });

  it('accepts a modal over a divider whose edges are corners in the rows above and below', () => {
    const plain = `│${' one'.padEnd(12)}│${' two'.padEnd(12)}│`;
    const top = `│   ┌${'─'.repeat(14)}┐${' '.repeat(6)}│`;
    const prompt = `│   │${' Confirm?'.padEnd(14)}│${' '.repeat(6)}│`;
    const bottom = `│   └${'─'.repeat(14)}┘${' '.repeat(6)}│`;
    const file = write('modal.txt', [plain, plain, top, prompt, bottom, plain, ''].join('\n'));
    expect(JSON.parse(run(['tui-check', file, '--json']).stdout)).toEqual({ findings: [] });
  });

  it('reports a border that text overwrote next to another border', () => {
    const file = write('overwrite.txt', ['│ abcdefgh ││ x │', '│ abcdefghij│ x │', '│ abcdefgh ││ x │', ''].join('\n'));
    expect(JSON.parse(run(['tui-check', file, '--json']).stdout)).toEqual({
      findings: [{ line: 2, rule: 'border-misaligned' }],
    });
  });

  it('does not flag an inner frame that ends above the outer-only rows', () => {
    const file = write('nested.txt', ['│ │ a │ │', '│ │ b │ │', '│ │ c │ │', '│       │', ''].join('\n'));
    expect(JSON.parse(run(['tui-check', file, '--json']).stdout)).toEqual({ findings: [] });
  });
});

describe('visual-qa command line', () => {
  it('exits 2 for an unknown command or a missing argument', () => {
    expect(run(['bogus']).code).toBe(2);
    expect(run(['image-diff']).code).toBe(2);
    expect(run(['tui-check', 'a.txt', '--threshold', '3']).code).toBe(2);
  });
});
