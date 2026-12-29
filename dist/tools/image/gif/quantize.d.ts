/**
 * Colour reduction for the GIF encoder. The palette holds every colour of the frames when there are at most 256 of
 * them. Otherwise it is built by median cut: the box with the most colours is split at the weighted median of its
 * widest channel until there are 256 boxes, and each box gives the average colour of its pixels.
 */
import type { RgbaImage } from './rgba.js';
export declare const MAX_PALETTE_COLORS = 256;
/** The RGB bytes of an image, alpha composited over white (a GIF has no partial transparency here). */
export declare function flattenOverWhite(image: RgbaImage): Uint8Array;
/** The palette (RGB bytes, at most 256 colours) for the frames, given as RGB bytes. */
export declare function buildPalette(frames: Uint8Array[]): Uint8Array;
/**
 * The palette index of every pixel: the exact colour when the palette has it, else the nearest colour by squared RGB
 * distance. `cache` maps a packed colour to its index, so each colour is searched once across the frames.
 */
export declare function indexPixels(rgb: Uint8Array, palette: Uint8Array, cache: Map<number, number>): Uint8Array;
