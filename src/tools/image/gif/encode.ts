/**
 * GIF89a encoder: a global palette (quantize.ts), one graphic control extension and one full-frame image block per
 * frame, a NETSCAPE loop extension, and LZW data. The LZW code width is fixed at minimum code size plus one: the table
 * is cleared before it reaches the width, so no decoder has to change width mid-stream.
 */

import { buildPalette, flattenOverWhite, indexPixels } from './quantize.js';
import type { RgbaImage } from './rgba.js';

export interface GifFrame {
  image: RgbaImage;
  delayMs: number;
}

/** LZW-compresses palette indices. The result is the raw code bytes, least significant bit first. */
function lzwEncode(indices: Uint8Array, minCodeSize: number): Uint8Array {
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  const firstFree = end + 1;
  const width = minCodeSize + 1;
  // The table is cleared when its next free code reaches this limit, one below the width's capacity.
  const limit = (1 << width) - 1;
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  const emit = (code: number): void => {
    buffer |= code << bits;
    bits += width;
    while (bits >= 8) {
      out.push(buffer & 0xff);
      buffer >>>= 8;
      bits -= 8;
    }
  };

  let table = new Map<number, number>();
  let next = firstFree;
  emit(clear);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const key = prefix * 256 + indices[i];
    const found = table.get(key);
    if (found !== undefined) {
      prefix = found;
      continue;
    }
    emit(prefix);
    table.set(key, next++);
    if (next >= limit) {
      emit(clear);
      table = new Map<number, number>();
      next = firstFree;
    }
    prefix = indices[i];
  }
  emit(prefix);
  emit(end);
  if (bits > 0) out.push(buffer & 0xff);
  return Uint8Array.from(out);
}

/** The bytes of data as GIF sub-blocks (each at most 255 bytes, with a length byte) and the terminating zero block. */
function subBlocks(data: Uint8Array): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i < data.length; i += 255) {
    const chunk = data.subarray(i, i + 255);
    parts.push(Buffer.from([chunk.length]), Buffer.from(chunk));
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/**
 * Encodes frames of one size as an animated GIF89a. Each frame's delay is rounded to hundredths of a second (GIF
 * units). `loop` is the NETSCAPE loop count: 0 repeats forever.
 */
export function encodeGif(frames: GifFrame[], loop: number): Buffer {
  const { width, height } = frames[0].image;
  const rgb = frames.map((frame) => flattenOverWhite(frame.image));
  const palette = buildPalette(rgb);
  const colors = palette.length / 3;
  const bits = Math.max(1, Math.ceil(Math.log2(colors)));
  const table = new Uint8Array(2 ** bits * 3);
  table.set(palette);
  const minCodeSize = Math.max(2, bits);
  const cache = new Map<number, number>();

  const parts: Buffer[] = [];
  const screen = Buffer.alloc(7);
  screen.writeUInt16LE(width, 0);
  screen.writeUInt16LE(height, 2);
  screen[4] = 0x80 | 0x70 | (bits - 1);
  parts.push(Buffer.from('GIF89a', 'ascii'), screen, Buffer.from(table));
  parts.push(
    Buffer.from([0x21, 0xff, 0x0b]),
    Buffer.from('NETSCAPE2.0', 'ascii'),
    Buffer.from([0x03, 0x01, loop & 0xff, (loop >> 8) & 0xff, 0x00]),
  );

  frames.forEach((frame, index) => {
    const delay = Math.round(frame.delayMs / 10);
    // Disposal 1 (leave the frame in place); no transparent index.
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x04, delay & 0xff, (delay >> 8) & 0xff, 0x00, 0x00]));
    parts.push(Buffer.from([0x2c, 0, 0, 0, 0, width & 0xff, width >> 8, height & 0xff, height >> 8, 0x00]));
    parts.push(Buffer.from([minCodeSize]));
    parts.push(subBlocks(lzwEncode(indexPixels(rgb[index], palette, cache), minCodeSize)));
  });
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
