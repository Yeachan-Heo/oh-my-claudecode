/**
 * The GIF89a encoder: the file layout (header, one image block per frame, the 200 ms delay as 20 hundredths of a second)
 * and the colours it keeps. The decoder is checked on the same bytes.
 */
import { describe, expect, it } from 'vitest';
import { encodeGif } from '../encode.js';
import { decodeGif } from '../decode.js';
import type { RgbaImage } from '../rgba.js';

function solid(width: number, height: number, rgb: [number, number, number]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([rgb[0], rgb[1], rgb[2], 255], i * 4);
  return { width, height, data };
}

function skipSubBlocks(bytes: Buffer, start: number): number {
  let pos = start;
  while (bytes[pos] !== 0) pos += bytes[pos] + 1;
  return pos + 1;
}

/** Walks the blocks of a GIF: the number of image blocks and the delay of each graphic control extension. */
function walkGif(bytes: Buffer): { imageBlocks: number; delays: number[] } {
  const packed = bytes[10];
  let pos = 13 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);
  let imageBlocks = 0;
  const delays: number[] = [];
  while (bytes[pos] !== 0x3b) {
    if (bytes[pos] === 0x21) {
      if (bytes[pos + 1] === 0xf9) delays.push(bytes.readUInt16LE(pos + 4));
      pos = skipSubBlocks(bytes, pos + 2);
    } else if (bytes[pos] === 0x2c) {
      imageBlocks++;
      const framePacked = bytes[pos + 9];
      pos += 10 + (framePacked & 0x80 ? 3 * (1 << ((framePacked & 7) + 1)) : 0);
      pos = skipSubBlocks(bytes, pos + 1);
    } else {
      throw new Error(`unexpected block at ${pos}`);
    }
  }
  return { imageBlocks, delays };
}

describe('GIF encoder', () => {
  it('writes three 4x4 frames as a GIF89a animation with a 200 ms delay on every frame', () => {
    const frames = [solid(4, 4, [255, 0, 0]), solid(4, 4, [0, 255, 0]), solid(4, 4, [0, 0, 255])].map((image) => ({
      image,
      delayMs: 200,
    }));
    const bytes = encodeGif(frames, 0);
    expect(bytes.subarray(0, 6).toString('ascii')).toBe('GIF89a');
    expect(walkGif(bytes)).toEqual({ imageBlocks: 3, delays: [20, 20, 20] });
  });

  it('decodes back the colour of each frame', () => {
    const frames = [solid(4, 4, [255, 0, 0]), solid(4, 4, [0, 255, 0]), solid(4, 4, [0, 0, 255])].map((image) => ({
      image,
      delayMs: 200,
    }));
    const decoded = decodeGif(encodeGif(frames, 0));
    expect(decoded.frames.map((frame) => Array.from(frame.image.data.subarray(0, 4)))).toEqual([
      [255, 0, 0, 255],
      [0, 255, 0, 255],
      [0, 0, 255, 255],
    ]);
  });

  it('keeps every pixel exactly when the frames have at most 256 colours', () => {
    const data = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < 256; i++) data.set([i, 255 - i, (i * 7) & 255, 255], i * 4);
    const decoded = decodeGif(encodeGif([{ image: { width: 16, height: 16, data }, delayMs: 100 }], 0));
    expect(Array.from(decoded.frames[0].image.data)).toEqual(Array.from(data));
  });

  it('reduces more than 256 colours to a palette of at most 256 colours and keeps the size', () => {
    const data = new Uint8Array(32 * 32 * 4);
    for (let i = 0; i < 1024; i++) data.set([i & 255, (i * 3) & 255, (i >> 2) & 255, 255], i * 4);
    const decoded = decodeGif(encodeGif([{ image: { width: 32, height: 32, data }, delayMs: 100 }], 0));
    expect(decoded.width).toBe(32);
    expect(decoded.height).toBe(32);
    const colours = new Set<number>();
    const pixels = decoded.frames[0].image.data;
    for (let i = 0; i < pixels.length; i += 4) colours.add((pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2]);
    expect(colours.size).toBeLessThanOrEqual(256);
  });

  it('round-trips every pixel of a frame with many repeats, with 4 and with 256 colours, through the LZW table clear', () => {
    for (const colours of [4, 256]) {
      const width = 64;
      const data = new Uint8Array(width * width * 4);
      for (let p = 0; p < width * width; p++) {
        const x = p % width;
        const y = Math.floor(p / width);
        const value = ((x * 7 + y * 13) ^ (x * y)) % colours;
        data.set([value, 255 - value, (value * 3) % 256, 255], p * 4);
      }
      const decoded = decodeGif(encodeGif([{ image: { width, height: width, data }, delayMs: 100 }], 0));
      expect(Array.from(decoded.frames[0].image.data)).toEqual(Array.from(data));
    }
  });

  it('keeps the colours of a frame with more than 256 colours close, when half of it is white', () => {
    // 1024 pixels: 600 white and 424 other colours, each used once. The median cut must not split off the white alone.
    const width = 32;
    const data = new Uint8Array(width * width * 4);
    for (let p = 0; p < width * width; p++) {
      const k = p - 600;
      const rgb = p < 600 ? [255, 255, 255] : [k % 20, Math.floor(k / 20), 0];
      data.set([...rgb, 255], p * 4);
    }
    const decoded = decodeGif(encodeGif([{ image: { width, height: width, data }, delayMs: 100 }], 0));
    const pixels = decoded.frames[0].image.data;
    let worst = 0;
    for (let i = 0; i < data.length; i += 4) {
      for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(pixels[i + c] - data[i + c]));
    }
    expect(worst).toBeLessThanOrEqual(20);
  });

  it('writes the loop count of the NETSCAPE extension', () => {
    const bytes = encodeGif([{ image: solid(2, 2, [1, 2, 3]), delayMs: 100 }], 3);
    const at = bytes.indexOf(Buffer.from('NETSCAPE2.0', 'ascii'));
    expect(at).toBeGreaterThan(0);
    expect(bytes[at + 12]).toBe(0x01);
    expect(bytes.readUInt16LE(at + 13)).toBe(3);
  });
});
