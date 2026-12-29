/**
 * GIF decoder for gif_frames. It reads GIF87a and GIF89a. Each frame is drawn on a canvas that starts clear: a frame's
 * sub-rectangle is placed at its offset, a pixel with the transparent index keeps what was drawn before, and interlaced
 * rows are put back in order. Disposal method 2 clears the frame's area and 3 restores the canvas from before the frame; 0 and 1 leave the canvas as it is.
 */
import type { RgbaImage } from './rgba.js';
export interface DecodedGifFrame {
    image: RgbaImage;
    delayMs: number;
}
export interface DecodedGif {
    width: number;
    height: number;
    frames: DecodedGifFrame[];
}
/**
 * Decodes every frame of a GIF to RGBA on the logical screen. The side and frame limits of the GIF tools are checked
 * while decoding, before the canvas and the frames are allocated from sizes the file gives.
 */
export declare function decodeGif(bytes: Uint8Array): DecodedGif;
