/**
 * The PNG codec of the GIF tools: a round trip through encodePng and decodePng, and the refusals of bytes that are not a
 * PNG and of a chunk whose checksum does not match.
 */
import { describe, expect, it } from 'vitest';
import { decodePng, encodePng } from '../png.js';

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
});
