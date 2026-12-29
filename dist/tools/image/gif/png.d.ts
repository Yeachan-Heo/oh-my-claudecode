/**
 * PNG codec for the GIF tools. The decoder reads 8-bit, non-interlaced PNG files of every colour type and inflates them
 * with zlib. The encoder writes RGBA with filter 0 on every row. Chunk checksums are checked on read.
 */
import type { RgbaImage } from './rgba.js';
/** Decodes a PNG file to RGBA. Palette alpha (tRNS) and a colour key on gray or RGB images are applied. */
/** The width and height of a PNG, read from its IHDR chunk without decoding the pixels; null when the bytes are not a PNG. */
export declare function pngSize(bytes: Uint8Array): {
    width: number;
    height: number;
} | null;
export declare function decodePng(bytes: Uint8Array): RgbaImage;
/** Encodes RGBA pixels as an 8-bit RGBA PNG with filter 0 on every row. */
export declare function encodePng(image: RgbaImage): Buffer;
