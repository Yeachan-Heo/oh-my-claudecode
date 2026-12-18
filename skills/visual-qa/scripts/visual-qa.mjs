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

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };
const GRID = 8;
const TOP_HOTSPOTS = 5;
const USAGE = 'usage: visual-qa.mjs image-diff <a.png> <b.png> [--threshold N] [--json]';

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
  if (positional.length !== 2) throw new UsageError(USAGE);
  const report = compareImages(loadPng(positional[0]), loadPng(positional[1]), options.threshold);
  process.stdout.write(options.json ? `${JSON.stringify(report)}\n` : formatDiff(report));
  return report.dimensionsMatch && report.diffPixels === 0 ? 0 : 1;
}

const COMMANDS = new Map([['image-diff', imageDiffCommand]]);

function main(argv) {
  const [command, ...rest] = argv;
  try {
    const run = COMMANDS.get(command);
    if (!run) throw new UsageError(USAGE);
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
