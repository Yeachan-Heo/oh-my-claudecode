#!/usr/bin/env node
/**
 * visual-qa helper for the visual-qa skill. Dependency-free; reads only the files it is given.
 *
 *   node visual-qa.mjs image-diff <a.png> <b.png> [--threshold N] [--json]
 *
 * image-diff compares two 8-bit, non-interlaced PNG files (colour types 0, 2, 4, 6) pixel by pixel.
 * Exit codes: 0 identical, 1 differing pixels or different sizes, 2 usage or input error.
 * CRCs of every chunk are checked; ancillary chunks are skipped.
 */
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };
const GRID = 8;
const TOP_HOTSPOTS = 5;
const IMAGE_DIFF_USAGE = 'usage: visual-qa.mjs image-diff <a.png> <b.png> [--threshold N] [--json]';
const TUI_CHECK_USAGE = 'usage: visual-qa.mjs tui-check <terminal.txt> [--cols N] [--json]';
const FRAME_CHARS = new Set(['│', '┃', '║']);
const CORNER_CHARS = new Set(['┌', '┐', '└', '┘', '├', '┤']);
const REPLACEMENT_CHAR = '\uFFFD';
// Combining marks, kana combining marks, Hangul jungseong and jongseong, zero-width spaces and joiners,
// variation selectors: no terminal cell each.
const ZERO_WIDTH_RANGES = [
  [0x0300, 0x036f],
  [0x3099, 0x309a],
  [0x1160, 0x11ff],
  [0x200b, 0x200f],
  [0x20d0, 0x20ff],
  [0xfe00, 0xfe0f],
];
// East Asian Wide and Fullwidth ranges, plus emoji blocks: two terminal cells each. Other emoji with the
// Emoji_Presentation property are two cells too; cellWidth checks that property.
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;
const WIDE_RANGES = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff],
  [0x20000, 0x3fffd],
];

class UsageError extends Error {}
class InputError extends Error {}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function predictor(type, a, b, c) {
  switch (type) {
    case 0:
      return 0;
    case 1:
      return a;
    case 2:
      return b;
    case 3:
      return (a + b) >> 1;
    default:
      return paeth(a, b, c);
  }
}

function parseHeader(data, label) {
  if (data.length !== 13) throw new InputError(`${label}: malformed IHDR chunk`);
  const width = data.readUInt32BE(0);
  const height = data.readUInt32BE(4);
  const bitDepth = data[8];
  const colorType = data[9];
  if (width === 0 || height === 0) throw new InputError(`${label}: empty image`);
  if (!(colorType in CHANNELS)) throw new InputError(`${label}: unsupported PNG colour type ${colorType}`);
  if (bitDepth !== 8) throw new InputError(`${label}: unsupported PNG bit depth ${bitDepth} (only 8 is compared)`);
  if (data[10] !== 0 || data[11] !== 0) throw new InputError(`${label}: unsupported PNG compression or filter method`);
  if (data[12] !== 0) throw new InputError(`${label}: interlaced PNG is not supported`);
  return { width, height, colorType };
}

// Undoes the per-row PNG filters. `raw` holds one filter byte before each row.
function unfilter(raw, width, height, channels) {
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  let prior = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const type = raw[y * (stride + 1)];
    if (type > 4) throw new InputError(`corrupt PNG: filter type ${type} on row ${y}`);
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = out.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? row[i - channels] : 0;
      const b = prior[i];
      const c = i >= channels ? prior[i - channels] : 0;
      row[i] = (src[i] + predictor(type, a, b, c)) & 0xff;
    }
    prior = row;
  }
  return out;
}

// Expands every colour type to RGBA so that two images compare channel by channel.
function toRgba(samples, width, height, colorType) {
  if (colorType === 6) return samples;
  const channels = CHANNELS[colorType];
  const out = Buffer.alloc(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    const s = p * channels;
    const d = p * 4;
    if (colorType === 0 || colorType === 4) {
      out[d] = samples[s];
      out[d + 1] = samples[s];
      out[d + 2] = samples[s];
      out[d + 3] = colorType === 4 ? samples[s + 1] : 255;
    } else {
      out[d] = samples[s];
      out[d + 1] = samples[s + 1];
      out[d + 2] = samples[s + 2];
      out[d + 3] = 255;
    }
  }
  return out;
}

function decodePng(buffer, label) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new InputError(`${label}: not a PNG file`);
  }
  let header = null;
  const idat = [];
  let offset = 8;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) throw new InputError(`${label}: truncated ${type} chunk`);
    if (crc32(buffer.subarray(offset + 4, dataEnd)) !== buffer.readUInt32BE(dataEnd)) {
      throw new InputError(`${label}: CRC mismatch in ${type} chunk`);
    }
    if (type === 'IHDR') header = parseHeader(buffer.subarray(dataStart, dataEnd), label);
    else if (type === 'IDAT') idat.push(buffer.subarray(dataStart, dataEnd));
    else if (type === 'IEND') break;
    offset = dataEnd + 4;
  }
  if (!header) throw new InputError(`${label}: missing IHDR chunk`);
  const { width, height, colorType } = header;
  const channels = CHANNELS[colorType];
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    throw new InputError(`${label}: corrupt image data`);
  }
  const expected = height * (width * channels + 1);
  if (raw.length !== expected) throw new InputError(`${label}: image data is ${raw.length} bytes, expected ${expected}`);
  const samples = unfilter(raw, width, height, channels);
  return { width, height, rgba: toRgba(samples, width, height, colorType) };
}

function loadPng(path) {
  let buffer;
  try {
    buffer = readFileSync(path);
  } catch (error) {
    throw new InputError(`${path}: ${error.code ?? error.message}`);
  }
  return decodePng(buffer, path);
}

function compareImages(a, b, threshold) {
  const dimensionsMatch = a.width === b.width && a.height === b.height;
  const base = {
    dimensionsMatch,
    a: { width: a.width, height: a.height },
    b: { width: b.width, height: b.height },
    threshold,
  };
  if (!dimensionsMatch) return { ...base, diffPixels: null, diffRatio: null, hotspots: [] };

  const counts = new Array(GRID * GRID).fill(0);
  let diffPixels = 0;
  for (let y = 0; y < a.height; y++) {
    const cellRow = Math.floor((y * GRID) / a.height) * GRID;
    for (let x = 0; x < a.width; x++) {
      const i = (y * a.width + x) * 4;
      let delta = 0;
      for (let k = 0; k < 4; k++) delta = Math.max(delta, Math.abs(a.rgba[i + k] - b.rgba[i + k]));
      if (delta > threshold) {
        diffPixels += 1;
        counts[cellRow + Math.floor((x * GRID) / a.width)] += 1;
      }
    }
  }
  const hotspots = counts
    .map((count, cell) => ({ cell, diffPixels: count }))
    .filter((spot) => spot.diffPixels > 0)
    .sort((p, q) => q.diffPixels - p.diffPixels || p.cell - q.cell)
    .slice(0, TOP_HOTSPOTS);
  return { ...base, diffPixels, diffRatio: diffPixels / (a.width * a.height), hotspots };
}

function formatDiff(report) {
  if (!report.dimensionsMatch) {
    return `dimensions differ: ${report.a.width}x${report.a.height} vs ${report.b.width}x${report.b.height}\n`;
  }
  const total = report.a.width * report.a.height;
  let text = `differing pixels: ${report.diffPixels} of ${total} (ratio ${report.diffRatio})\n`;
  if (report.hotspots.length > 0) {
    text += `hotspots: ${report.hotspots.map((spot) => `cell ${spot.cell} (${spot.diffPixels})`).join(', ')}\n`;
  }
  return text;
}

function parseIntOption(name, value, min, max) {
  if (value === undefined || !/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new UsageError(`${name} needs an integer from ${min} to ${max}`);
  }
  return Number(value);
}

function parseArgs(argv, valueOptions) {
  const options = { json: false, threshold: 0, cols: null };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      options.json = true;
    } else if (valueOptions.includes(arg)) {
      i += 1;
      if (arg === '--threshold') options.threshold = parseIntOption(arg, argv[i], 0, 255);
      else options.cols = parseIntOption(arg, argv[i], 1, 10000);
    } else if (arg.startsWith('--')) {
      throw new UsageError(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, options };
}

function imageDiffCommand(argv) {
  const { positional, options } = parseArgs(argv, ['--threshold']);
  if (positional.length !== 2) throw new UsageError(IMAGE_DIFF_USAGE);
  const report = compareImages(loadPng(positional[0]), loadPng(positional[1]), options.threshold);
  process.stdout.write(options.json ? `${JSON.stringify(report)}\n` : formatDiff(report));
  return report.dimensionsMatch && report.diffPixels === 0 ? 0 : 1;
}

// Terminal cell width: 0 for zero-width characters, 2 for wide characters, 1 otherwise. The zero-width
// check runs first because some of these code points lie inside a wide range.
function cellWidth(codePoint) {
  if (ZERO_WIDTH_RANGES.some(([low, high]) => codePoint >= low && codePoint <= high)) return 0;
  if (WIDE_RANGES.some(([low, high]) => codePoint >= low && codePoint <= high)) return 2;
  return EMOJI_PRESENTATION.test(String.fromCodePoint(codePoint)) ? 2 : 1;
}

// Width of one line in terminal cells, the starting cell of every frame character on it, and the character
// that covers each cell.
function scanLine(line) {
  let width = 0;
  const frame = new Set();
  const cells = new Map();
  for (const char of line) {
    if (FRAME_CHARS.has(char)) frame.add(width);
    const cols = cellWidth(char.codePointAt(0));
    for (let k = 0; k < cols; k++) cells.set(width + k, char);
    width += cols;
  }
  return { width, frame, cells };
}

// The reference frame of each framed line: the most common frame column set of its block, where a block
// is a run of consecutive lines that all have a frame character. One bad row therefore cannot make its
// neighbours bad, and a bad row right after a border is compared with the rows that follow it.
function blockReferences(scans) {
  const references = new Array(scans.length).fill(null);
  let start = 0;
  while (start < scans.length) {
    if (scans[start].frame.size === 0) {
      start += 1;
      continue;
    }
    let end = start;
    while (end < scans.length && scans[end].frame.size > 0) end += 1;
    const votes = new Map();
    for (let i = start; i < end; i++) {
      const key = [...scans[i].frame].sort((p, q) => p - q).join(',');
      const vote = votes.get(key) ?? { count: 0, frame: scans[i].frame };
      vote.count += 1;
      votes.set(key, vote);
    }
    const reference = [...votes.values()].reduce((best, vote) => (vote.count > best.count ? vote : best)).frame;
    for (let i = start; i < end; i++) references[i] = reference;
    start = end;
  }
  return references;
}

// An extra frame column is an inner box edge when a neighbouring line has a corner or junction in that cell.
function cornerNextTo(scans, index, column) {
  return [scans[index - 1], scans[index + 1]].some(
    (scan) => scan !== undefined && CORNER_CHARS.has(scan.cells.get(column)),
  );
}

// A cell that holds visible text: not blank and not box drawing (U+2500 to U+257F).
function isTextCell(char) {
  if (char === undefined || char.trim() === '') return false;
  const code = char.codePointAt(0);
  return code < 0x2500 || code > 0x257f;
}

// Heuristic checks for a saved TUI pane. A framed line is compared with the reference of its block. It is reported
// as a misaligned border when it has a column the reference lacks that is no inner box edge, or when a reference border
// was overwritten by text next to another border. A reference column on blank space or box drawing is normal: a shorter
// panel, or an inner frame that ends above the line.
function tuiFindings(text, cols) {
  const findings = [];
  const lines = text.split('\n').map((raw) => (raw.endsWith('\r') ? raw.slice(0, -1) : raw));
  const scans = lines.map(scanLine);
  const references = blockReferences(scans);
  lines.forEach((line, index) => {
    const number = index + 1;
    const { width, frame, cells } = scans[index];
    if (cols !== null && width > cols) findings.push({ line: number, rule: 'overflow' });
    if (line.includes(REPLACEMENT_CHAR)) findings.push({ line: number, rule: 'replacement-char' });
    const reference = references[index];
    if (reference) {
      const missing = [...reference].filter((column) => !frame.has(column));
      const unexplained = [...frame].filter(
        (column) => !reference.has(column) && !cornerNextTo(scans, index, column),
      );
      const overwritten = missing.some(
        (column) => isTextCell(cells.get(column)) && (frame.has(column - 1) || frame.has(column + 1)),
      );
      if ((missing.length > 0 && unexplained.length > 0) || overwritten) {
        findings.push({ line: number, rule: 'border-misaligned' });
      }
    }
  });
  return findings;
}

function tuiCheckCommand(argv) {
  const { positional, options } = parseArgs(argv, ['--cols']);
  if (positional.length !== 1) throw new UsageError(TUI_CHECK_USAGE);
  let text;
  try {
    text = readFileSync(positional[0], 'utf-8');
  } catch (error) {
    throw new InputError(`${positional[0]}: ${error.code ?? error.message}`);
  }
  const findings = tuiFindings(text, options.cols);
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ findings })}\n`);
  } else if (findings.length === 0) {
    process.stdout.write('no findings\n');
  } else {
    findings.forEach((finding) => process.stdout.write(`line ${finding.line}: ${finding.rule}\n`));
  }
  return findings.length === 0 ? 0 : 1;
}

const COMMANDS = new Map([
  ['image-diff', imageDiffCommand],
  ['tui-check', tuiCheckCommand],
]);

function main(argv) {
  const [command, ...rest] = argv;
  try {
    const run = COMMANDS.get(command);
    if (!run) throw new UsageError(`${IMAGE_DIFF_USAGE}\n${TUI_CHECK_USAGE}`);
    return run(rest);
  } catch (error) {
    if (error instanceof UsageError || error instanceof InputError) {
      process.stderr.write(`visual-qa: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

process.exitCode = main(process.argv.slice(2));
