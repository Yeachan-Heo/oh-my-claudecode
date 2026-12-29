/**
 * GIF89a encoder: a global palette (quantize.ts), one graphic control extension and one full-frame image block per
 * frame, a NETSCAPE loop extension, and LZW data. The LZW code width is fixed at minimum code size plus one: the table
 * is cleared before it reaches the width, so no decoder has to change width mid-stream.
 */
import type { RgbaImage } from './rgba.js';
export interface GifFrame {
    image: RgbaImage;
    delayMs: number;
}
/**
 * Encodes frames of one size as an animated GIF89a. Each frame's delay is rounded to hundredths of a second (GIF
 * units). `loop` is the NETSCAPE loop count: 0 repeats forever.
 */
export declare function encodeGif(frames: GifFrame[], loop: number): Buffer;
