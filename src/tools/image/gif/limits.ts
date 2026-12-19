/**
 * Limits of the GIF tools. The frame count (2 to 16) and the defaults follow the GIF guidelines of codex
 * (codex-rs/ext/image-generation/imagegen_gif_description.md, Apache-2.0). The 1024 pixel side is this tool's own cap.
 */

export const GIF_MIN_FRAMES = 2;
export const GIF_MAX_FRAMES = 16;
export const GIF_MAX_SIDE = 1024;
export const GIF_MIN_DELAY_MS = 20;
/** The largest GIF delay: 65535 hundredths of a second. */
export const GIF_MAX_DELAY_MS = 655350;
export const GIF_MAX_LOOP = 65535;

/** Refuses a GIF whose frame count is outside 2 to 16. */
export function checkFrameCount(count: number): void {
  if (count < GIF_MIN_FRAMES || count > GIF_MAX_FRAMES) {
    throw new Error(`A GIF has 2-16 frames; this one has ${count}.`);
  }
}

/** Refuses a frame, or a screen, with a side over 1024 pixels. */
export function checkSide(width: number, height: number): void {
  if (width > GIF_MAX_SIDE || height > GIF_MAX_SIDE) {
    throw new Error(`A GIF frame is at most 1024 pixels on a side; this one is ${width} by ${height}.`);
  }
}
