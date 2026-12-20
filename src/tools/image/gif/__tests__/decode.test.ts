/**
 * The GIF decoder on bytes written by hand (a sub-rectangle, a transparent index and the frame delay) and on bytes from
 * the encoder, plus the refusals of a file that is not a GIF and of a file that ends early.
 */
import { describe, expect, it } from 'vitest';
import { decodeGif } from '../decode.js';
import { encodeGif } from '../encode.js';

// A 2x1 screen with a red and a green entry. Frame 1 paints pixel (1,0) with index 1 (green), 100 ms.
// Frame 2 is a 1x1 sub-rectangle at (1,0) with index 0 marked transparent, 200 ms: it leaves pixel (1,0) as it was.
// The LZW data was packed by hand with a 3-bit code width: clear, index, end-of-information.
const HAND_GIF = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
  0x02, 0x00, 0x01, 0x00, 0xf0, 0x00, 0x00, // screen 2x1, global table of 2 entries
  0xff, 0x00, 0x00, 0x00, 0xff, 0x00, // red, green
  0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, // frame 1: no transparency, delay 10
  0x2c, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // descriptor at (1,0), 1x1
  0x02, 0x02, 0x4c, 0x01, 0x00, // min code size 2, data 0x4c 0x01
  0x21, 0xf9, 0x04, 0x01, 0x14, 0x00, 0x00, 0x00, // frame 2: transparent index 0, delay 20
  0x2c, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // descriptor at (1,0), 1x1
  0x02, 0x02, 0x44, 0x01, 0x00, // min code size 2, data 0x44 0x01 (index 0)
  0x3b,
]);

describe('GIF decoder', () => {
  it('places sub-rectangles on the screen, keeps pixels under a transparent index and reads the delays', () => {
    const decoded = decodeGif(HAND_GIF);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(1);
    expect(decoded.frames.map((frame) => frame.delayMs)).toEqual([100, 200]);
    expect(Array.from(decoded.frames[0].image.data)).toEqual([0, 0, 0, 0, 0, 255, 0, 255]);
    expect(Array.from(decoded.frames[1].image.data)).toEqual([0, 0, 0, 0, 0, 255, 0, 255]);
  });

  it('reads back the frames and delays of the encoder', () => {
    const red = new Uint8Array([255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]);
    const blue = new Uint8Array([0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255]);
    const bytes = encodeGif(
      [
        { image: { width: 2, height: 2, data: red }, delayMs: 100 },
        { image: { width: 2, height: 2, data: blue }, delayMs: 300 },
      ],
      0,
    );
    const decoded = decodeGif(bytes);
    expect(decoded.frames.map((frame) => frame.delayMs)).toEqual([100, 300]);
    expect(Array.from(decoded.frames[0].image.data)).toEqual(Array.from(red));
    expect(Array.from(decoded.frames[1].image.data)).toEqual(Array.from(blue));
  });

  it('refuses bytes that are not a GIF', () => {
    expect(() => decodeGif(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toThrow('Not a GIF file.');
  });

  it('refuses a file that ends before its image data is complete', () => {
    const bytes = encodeGif(
      [{ image: { width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).fill(255) }, delayMs: 100 }],
      0,
    );
    expect(() => decodeGif(bytes.subarray(0, bytes.length - 6))).toThrow(/truncated/);
  });

  it('refuses a logical screen over 1024 pixels on a side before it allocates the canvas', () => {
    const screenOnly = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, // screen 65535x65535, no global table
      0x3b,
    ]);
    expect(() => decodeGif(screenOnly)).toThrow('1024 pixels on a side');
  });

  it('decodes exactly 16 frames, the most a GIF may have', () => {
    const tiny = { width: 1, height: 1, data: new Uint8Array([9, 9, 9, 255]) };
    const frames = decodeGif(encodeGif(Array.from({ length: 16 }, () => ({ image: tiny, delayMs: 100 })), 0)).frames;
    expect(frames).toHaveLength(16);
  });

  it('applies disposal method 2: the frame area is cleared, so a transparent pixel of the next frame shows the background', () => {
    const red = { width: 2, height: 2, data: Uint8Array.from({ length: 16 }, (_, i) => [255, 0, 0, 255][i % 4]) };
    const bytes = Buffer.from(encodeGif([{ image: red, delayMs: 100 }, { image: red, delayMs: 100 }], 0));
    // Frame 1 gets disposal 2 (packed 0x08). Frame 2 gets the transparent flag (packed 0x05) with index 0, its only index.
    const first = bytes.indexOf(Buffer.from([0x21, 0xf9, 0x04, 0x04]));
    const second = bytes.indexOf(Buffer.from([0x21, 0xf9, 0x04, 0x04]), first + 1);
    bytes[first + 3] = 0x08;
    bytes[second + 3] = 0x05;
    const frames = decodeGif(bytes).frames;
    expect(Array.from(frames[0].image.data)).toEqual(Array.from(red.data));
    expect(Array.from(frames[1].image.data)).toEqual(new Array(16).fill(0));
  });

  it('puts the rows of an interlaced frame back in their order', () => {
    const colours = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];
    // The stored rows are picture rows 0, 2, 1, 3 (the order of interlaceOrder for 4 rows), so the picture comes out as 0 to 3.
    const stored = [0, 2, 1, 3];
    const image = { width: 1, height: 4, data: Uint8Array.from(stored.flatMap((y) => [...colours[y], 255])) };
    const bytes = Buffer.from(encodeGif([{ image, delayMs: 100 }], 0));
    const descriptor = bytes.indexOf(Buffer.from([0x21, 0xf9, 0x04])) + 8;
    bytes[descriptor + 9] |= 0x40;
    const picture = Uint8Array.from([0, 1, 2, 3].flatMap((y) => [...colours[y], 255]));
    expect(Array.from(decodeGif(bytes).frames[0].image.data)).toEqual(Array.from(picture));
  });

  it('reads the colour table of a frame that has its own and no global table', () => {
    const image = { width: 1, height: 1, data: new Uint8Array([0, 255, 0, 255]) };
    const bytes = Buffer.from(encodeGif([{ image, delayMs: 100 }], 0));
    const size = 3 * (1 << ((bytes[10] & 7) + 1));
    const table = bytes.subarray(13, 13 + size);
    const rest = Buffer.from(bytes.subarray(13 + size));
    const descriptor = rest.indexOf(Buffer.from([0x21, 0xf9])) + 8;
    rest[descriptor + 9] |= 0x80;
    const header = Buffer.from(bytes.subarray(0, 13));
    header[10] &= 0x7f;
    const patched = Buffer.concat([header, rest.subarray(0, descriptor + 10), table, rest.subarray(descriptor + 10)]);
    expect(Array.from(decodeGif(patched).frames[0].image.data)).toEqual([0, 255, 0, 255]);
  });

  it('decodes exactly 16 frames, the most a GIF may have', () => {
    const tiny = { width: 1, height: 1, data: new Uint8Array([9, 9, 9, 255]) };
    const frames = decodeGif(encodeGif(Array.from({ length: 16 }, () => ({ image: tiny, delayMs: 100 })), 0)).frames;
    expect(frames).toHaveLength(16);
  });

  it('applies disposal method 2: the frame area is cleared, so a transparent pixel of the next frame shows the background', () => {
    const red = { width: 2, height: 2, data: Uint8Array.from({ length: 16 }, (_, i) => [255, 0, 0, 255][i % 4]) };
    const bytes = Buffer.from(encodeGif([{ image: red, delayMs: 100 }, { image: red, delayMs: 100 }], 0));
    // Frame 1 gets disposal 2 (packed 0x08). Frame 2 gets the transparent flag (packed 0x05) with index 0, its only index.
    const first = bytes.indexOf(Buffer.from([0x21, 0xf9, 0x04, 0x04]));
    const second = bytes.indexOf(Buffer.from([0x21, 0xf9, 0x04, 0x04]), first + 1);
    bytes[first + 3] = 0x08;
    bytes[second + 3] = 0x05;
    const frames = decodeGif(bytes).frames;
    expect(Array.from(frames[0].image.data)).toEqual(Array.from(red.data));
    expect(Array.from(frames[1].image.data)).toEqual(new Array(16).fill(0));
  });

  it('puts the rows of an interlaced frame back in their order', () => {
    const colours = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];
    // The stored rows are picture rows 0, 2, 1, 3 (the order of interlaceOrder for 4 rows), so the picture comes out as 0 to 3.
    const stored = [0, 2, 1, 3];
    const image = { width: 1, height: 4, data: Uint8Array.from(stored.flatMap((y) => [...colours[y], 255])) };
    const bytes = Buffer.from(encodeGif([{ image, delayMs: 100 }], 0));
    const descriptor = bytes.indexOf(Buffer.from([0x21, 0xf9, 0x04])) + 8;
    bytes[descriptor + 9] |= 0x40;
    const picture = Uint8Array.from([0, 1, 2, 3].flatMap((y) => [...colours[y], 255]));
    expect(Array.from(decodeGif(bytes).frames[0].image.data)).toEqual(Array.from(picture));
  });

  it('reads the colour table of a frame that has its own and no global table', () => {
    const image = { width: 1, height: 1, data: new Uint8Array([0, 255, 0, 255]) };
    const bytes = Buffer.from(encodeGif([{ image, delayMs: 100 }], 0));
    const size = 3 * (1 << ((bytes[10] & 7) + 1));
    const table = bytes.subarray(13, 13 + size);
    const rest = Buffer.from(bytes.subarray(13 + size));
    const descriptor = rest.indexOf(Buffer.from([0x21, 0xf9])) + 8;
    rest[descriptor + 9] |= 0x80;
    const header = Buffer.from(bytes.subarray(0, 13));
    header[10] &= 0x7f;
    const patched = Buffer.concat([header, rest.subarray(0, descriptor + 10), table, rest.subarray(descriptor + 10)]);
    expect(Array.from(decodeGif(patched).frames[0].image.data)).toEqual([0, 255, 0, 255]);
  });

  it('refuses a 17th frame while it decodes, before the other frames are kept', () => {
    const tiny = { width: 1, height: 1, data: new Uint8Array([9, 9, 9, 255]) };
    const bytes = encodeGif(
      Array.from({ length: 17 }, () => ({ image: tiny, delayMs: 100 })),
      0,
    );
    expect(() => decodeGif(bytes)).toThrow('2-16 frames');
  });

  it('refuses a frame over 1024 pixels on a side before it allocates the frame', () => {
    // A 1x1 screen with a frame descriptor 1025 pixels wide and no image data after it.
    const wideFrame = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      0x01, 0x00, 0x01, 0x00, 0xf0, 0x00, 0x00, // screen 1x1, global table of 2 entries
      0xff, 0x00, 0x00, 0x00, 0xff, 0x00, // red, green
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x00, 0x00, // descriptor at (0,0), 1025x1, no local table
      0x02, 0x00, // min code size 2, no data
      0x3b,
    ]);
    expect(() => decodeGif(wideFrame)).toThrow('1024 pixels on a side');
  });
});
