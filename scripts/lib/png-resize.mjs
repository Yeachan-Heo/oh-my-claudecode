// PNG codec for the image gates, in plain JavaScript on node:zlib (no dependency).
//
// decodePng reads an 8-bit, non-interlaced PNG (gray, gray with alpha, RGB, RGBA or palette) into RGBA pixels. Any other PNG, a PNG with a tRNS
// chunk (transparency), and any file that is not a PNG, decodes to null, so a caller leaves it as it is. encodePng writes RGBA pixels back as an
// 8-bit PNG. resizeRgba shrinks pixels by box averaging, so a downscaled screenshot keeps its text readable.

import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { deflateSync, inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Samples per pixel by PNG colour type (the palette index is one sample).
const SAMPLES = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// A decoded image is capped so that a hostile header cannot ask for a huge buffer.
const MAX_PIXELS = 40_000_000;
// A source file above this size is never read for a downscaled copy.
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
// The longer side a downscaled screenshot gets (OMC_IMAGE_MAX_PX). The default stays until the image probe decides it.
const DEFAULT_MAX_PX = 768;
const MIN_MAX_PX = 64;
const MAX_MAX_PX = 8000;
// Copies are named by their hash; a copy being written has a temporary name of its own (see writeCopy). When a new copy is written, copies and
// temporary files of this module older than COPY_MAX_AGE_MS are removed.
const COPY_NAME = /^[0-9a-f]{12}\.png$/;
const COPY_TEMP_NAME = /^[0-9a-f]{12}\.png\.[0-9a-f]{12}\.tmp$/;
// The source path of one downscaled Read, beside its copy (see rememberDownscaledSource).
const COPY_SOURCE_NAME = /^[0-9a-f]{12}\.png\.[0-9a-f]{12}\.source$/;
const COPY_SOURCE_TEMP_NAME = /^[0-9a-f]{12}\.png\.[0-9a-f]{12}\.source\.[0-9a-f]{12}\.tmp$/;
const COPY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// The copies are kept in this directory of the state directory.
const IMAGES_DIR = 'images';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

/** The CRC-32 of the bytes, as PNG chunks need it. */
export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** The width and height of a PNG from its IHDR chunk, or null when the bytes do not start with one. */
export function pngSize(bytes) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(SIGNATURE) || bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0);
  return Buffer.concat([head, data, tail]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Undoes the per-row filters of the scanlines (PNG filter types 0 to 4). Returns null for a filter type that does not exist.
function unfilter(raw, width, height, samples) {
  const stride = width * samples;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const value = raw[src + x];
      const a = x >= samples ? out[dst + x - samples] : 0;
      const b = y > 0 ? out[dst - stride + x] : 0;
      const c = x >= samples && y > 0 ? out[dst - stride + x - samples] : 0;
      let v;
      if (filter === 0) v = value;
      else if (filter === 1) v = value + a;
      else if (filter === 2) v = value + b;
      else if (filter === 3) v = value + ((a + b) >> 1);
      else if (filter === 4) v = value + paeth(a, b, c);
      else return null;
      out[dst + x] = v & 0xff;
    }
  }
  return out;
}

/**
 * The RGBA pixels of a PNG: { width, height, data } with data a Uint8Array of width * height * 4 bytes. Null when the bytes are not a PNG
 * this module reads (a bit depth other than 8, an interlaced image, a tRNS chunk, a corrupt stream, a stream that inflates past the size its
 * header declares, or too many pixels).
 */
export function decodePng(bytes) {
  const size = pngSize(bytes);
  if (!size || size.width === 0 || size.height === 0 || size.width * size.height > MAX_PIXELS) return null;
  let header;
  let palette;
  let transparent = false;
  const idat = [];
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(pos);
    const type = bytes.toString('latin1', pos + 4, pos + 8);
    const start = pos + 8;
    const end = start + length;
    if (end + 4 > bytes.length) return null;
    if (type === 'IHDR') {
      header = { bitDepth: bytes[start + 8], colorType: bytes[start + 9], compression: bytes[start + 10], filter: bytes[start + 11], interlace: bytes[start + 12] };
    } else if (type === 'PLTE') palette = bytes.subarray(start, end);
    else if (type === 'IDAT') idat.push(bytes.subarray(start, end));
    else if (type === 'tRNS') transparent = true;
    else if (type === 'IEND') break;
    pos = end + 4;
  }
  if (!header || transparent || header.bitDepth !== 8 || header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) return null;
  const samples = SAMPLES[header.colorType];
  if (!samples || idat.length === 0) return null;
  if (header.colorType === 3 && (!palette || palette.length < 3)) return null;
  const { width, height } = size;
  const rowBytes = width * samples + 1;
  let raw;
  try {
    // The stream may not inflate past the scanlines the header declares: a larger stream is a bomb, and the caller reads the original.
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: height * rowBytes });
  } catch {
    return null;
  }
  if (raw.length < height * rowBytes) return null;
  const plain = unfilter(raw, width, height, samples);
  if (!plain) return null;
  const data = new Uint8Array(width * height * 4);
  for (let p = 0, i = 0; p < width * height; p++, i += samples) {
    const o = p * 4;
    if (header.colorType === 6) {
      data[o] = plain[i]; data[o + 1] = plain[i + 1]; data[o + 2] = plain[i + 2]; data[o + 3] = plain[i + 3];
    } else if (header.colorType === 2) {
      data[o] = plain[i]; data[o + 1] = plain[i + 1]; data[o + 2] = plain[i + 2]; data[o + 3] = 255;
    } else if (header.colorType === 4) {
      data[o] = data[o + 1] = data[o + 2] = plain[i]; data[o + 3] = plain[i + 1];
    } else if (header.colorType === 0) {
      data[o] = data[o + 1] = data[o + 2] = plain[i]; data[o + 3] = 255;
    } else {
      const entry = plain[i] * 3;
      if (entry + 2 >= palette.length) return null;
      data[o] = palette[entry]; data[o + 1] = palette[entry + 1]; data[o + 2] = palette[entry + 2]; data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

/** An 8-bit RGBA PNG of `image` ({ width, height, data }). */
export function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * The image shrunk so that its longer side is `maxSide` (the shorter one scales with it, at least 1 pixel). Each output pixel is the average of the
 * source pixels it covers, the colour weighted by alpha (a transparent pixel adds no colour; a block of transparent pixels is black). An image
 * already within the bound is returned as it is.
 */
export function resizeRgba(image, maxSide) {
  const { width: w, height: h, data } = image;
  if (Math.max(w, h) <= maxSide) return image;
  const scale = maxSide / Math.max(w, h);
  const nw = w >= h ? maxSide : Math.max(1, Math.round(w * scale));
  const nh = h >= w ? maxSide : Math.max(1, Math.round(h * scale));
  const out = new Uint8Array(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const y0 = Math.floor((y * h) / nh);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / nh));
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor((x * w) / nw);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / nw));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * w + sx) * 4;
          const alpha = data[i + 3];
          r += data[i] * alpha; g += data[i + 1] * alpha; b += data[i + 2] * alpha; a += alpha;
          n++;
        }
      }
      const o = (y * nw + x) * 4;
      out[o + 3] = Math.round(a / n);
      if (a > 0) {
        out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a); out[o + 2] = Math.round(b / a);
      }
    }
  }
  return { width: nw, height: nh, data: out };
}

/** The longer side of a downscaled image from OMC_IMAGE_MAX_PX: an integer from 64 to 8000; any other value is the default, 768 px. */
export function imageMaxPx(raw) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) return DEFAULT_MAX_PX;
  const value = Number(text);
  return value >= MIN_MAX_PX && value <= MAX_MAX_PX ? value : DEFAULT_MAX_PX;
}

/**
 * The path of the copy of `bytes` at the bound `maxPx`: `<stateDir>/images/<sha12>.png`, sha12 the hash of the bound and the bytes. The copy of
 * one picture at one bound always has this path, so a copy is recognised by its path alone.
 */
export function downscaledCopyPath(stateDir, bytes, maxPx) {
  const sha12 = createHash('sha256').update(`${maxPx}\n`).update(bytes).digest('hex').slice(0, 12);
  return join(stateDir, IMAGES_DIR, `${sha12}.png`);
}

// The first 24 bytes of a file: the signature and the IHDR chunk, which is all the size needs.
function readPngHeader(path) {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(24);
    const read = readSync(fd, head, 0, 24, 0);
    return head.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** Whether a path can be the source of a downscaled copy: a regular file of at most MAX_SOURCE_BYTES. */
export function isDownscaleSource(path) {
  try {
    const stats = statSync(path);
    return stats.isFile() && stats.size <= MAX_SOURCE_BYTES;
  } catch {
    return false;
  }
}

function isRegularFile(path) {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

// Two source paths with the same bytes share one copy (its name hashes the bytes), and their Reads can run in parallel, so each downscaled Read
// keeps its source path in a file of its own beside the copy, named after the session and the tool call.
function copySourcePath(stateDir, copyPath, sessionId, toolUseId) {
  const name = basename(copyPath);
  const call = createHash('sha256').update(JSON.stringify([sessionId ?? '', toolUseId ?? ''])).digest('hex').slice(0, 12);
  return COPY_NAME.test(name) ? join(stateDir, IMAGES_DIR, `${name}.${call}.source`) : null;
}

/** Records that the Read `toolUseId` of `sessionId` gets `copyPath` in place of `source`, so PostToolUse can name the file it was made from. */
export function rememberDownscaledSource(stateDir, copyPath, source, sessionId, toolUseId) {
  const target = copySourcePath(stateDir, copyPath, sessionId, toolUseId);
  if (!target) return;
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, source, { mode: 0o600, flag: 'wx' });
  renameSync(temp, target);
}

/** The source path recorded for this copy and this Read, or null. */
export function downscaledSourceOf(stateDir, copyPath, sessionId, toolUseId) {
  try {
    const path = copySourcePath(stateDir, copyPath, sessionId, toolUseId);
    return path ? readFileSync(path, 'utf8') || null : null;
  } catch {
    return null;
  }
}

// The copies directory is a real directory or does not exist yet: a link at its place would send the copies, and the reads of them, elsewhere.
function isPlainDirectoryOrAbsent(path) {
  try {
    return lstatSync(path).isDirectory();
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

// The copy goes to a temporary file of its own and is renamed over the target, so a reader never sees half a copy and a link at the target
// is replaced, not followed. Copies and temporary files of this module in the directory older than COPY_MAX_AGE_MS go with it.
function writeCopy(dir, target, png) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, png, { mode: 0o600, flag: 'wx' });
  renameSync(temp, target);
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    if (!COPY_NAME.test(name) && !COPY_TEMP_NAME.test(name) && !COPY_SOURCE_NAME.test(name) && !COPY_SOURCE_TEMP_NAME.test(name)) continue;
    const path = join(dir, name);
    try {
      const stats = lstatSync(path);
      if (stats.isFile() && now - stats.mtimeMs > COPY_MAX_AGE_MS) unlinkSync(path);
    } catch {
      // A copy that another run removed, or one that cannot be removed, stays.
    }
  }
}

/**
 * Whether downscaledReadInput would copy this Read: the same tests up to the decode, with nothing written and no pixels decoded. The hook asks it before the
 * organization policy check, so that check runs only for a PNG above the bound by its header. A PNG that the decode then refuses (interlaced, 16-bit, tRNS)
 * still gets the check and no copy. False for everything else, and on any error.
 */
export function isDownscaleCandidate({ toolName, toolInput, cwd, env = process.env }) {
  if (env.OMC_IMAGE_DOWNSCALE !== '1' || toolName !== 'Read') return false;
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (typeof input.file_path !== 'string' || input.file_path === '' || input.offset !== undefined || input.limit !== undefined) return false;
  const original = isAbsolute(input.file_path) ? input.file_path : resolve(cwd || process.cwd(), input.file_path);
  try {
    if (!isDownscaleSource(original)) return false;
    const size = pngSize(readPngHeader(original));
    return Boolean(size) && Math.max(size.width, size.height) > imageMaxPx(env.OMC_IMAGE_MAX_PX);
  } catch {
    return false;
  }
}
/**
 * The input of a full Read of a PNG whose longer side is above OMC_IMAGE_MAX_PX: the copy with that bound is written under
 * `<stateDir>/images/<sha12>.png` (sha12 of the bound and the bytes; a regular file already there is reused). Returns
 * { toolInput, original, from, to }: toolInput is the Read input with `file_path` pointing at the copy, original the resolved source path, from and to
 * the { width, height } before and after. Null for everything else: the switch (OMC_IMAGE_DOWNSCALE=1) is off, the tool is not Read, the read is
 * targeted (offset or limit), the file is not a regular file of at most MAX_SOURCE_BYTES, it is not a PNG this module reads, it is within the bound,
 * the copies directory is a link or another non-directory, or it cannot be read or written. Other formats are never changed.
 */
export function downscaledReadInput({ toolName, toolInput, cwd, stateDir, env = process.env }) {
  if (env.OMC_IMAGE_DOWNSCALE !== '1' || toolName !== 'Read' || !stateDir) return null;
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (typeof input.file_path !== 'string' || input.file_path === '' || input.offset !== undefined || input.limit !== undefined) return null;
  const original = isAbsolute(input.file_path) ? input.file_path : resolve(cwd || process.cwd(), input.file_path);
  try {
    // The file is judged before it is opened: opening a FIFO waits for a writer, and a directory or a large file is not read at all.
    if (!isDownscaleSource(original)) return null;
    const maxPx = imageMaxPx(env.OMC_IMAGE_MAX_PX);
    const size = pngSize(readPngHeader(original));
    if (!size || Math.max(size.width, size.height) <= maxPx) return null;
    const bytes = readFileSync(original);
    const image = decodePng(bytes);
    if (!image) return null;
    const copy = resizeRgba(image, maxPx);
    const dir = join(stateDir, IMAGES_DIR);
    if (!isPlainDirectoryOrAbsent(dir)) return null;
    const target = downscaledCopyPath(stateDir, bytes, maxPx);
    if (isRegularFile(target)) {
      // A reused copy gets a fresh mtime, so the cleanup of writeCopy (copies older than COPY_MAX_AGE_MS) cannot remove it before the host reads it.
      const now = new Date();
      utimesSync(target, now, now);
    } else {
      writeCopy(dir, target, encodePng(copy));
    }
    return {
      toolInput: { ...input, file_path: target },
      original,
      from: { width: image.width, height: image.height },
      to: { width: copy.width, height: copy.height },
    };
  } catch {
    return null;
  }
}
