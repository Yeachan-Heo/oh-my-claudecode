/**
 * The animated GIF of generate_image: the provider draws the frames as one PNG sprite sheet, a regular grid of equal
 * cells (the grid of gridFor), and each cell becomes one frame of the GIF.
 */

import { encodeGif } from './encode.js';
import { GIF_MAX_SIDE, checkSide } from './limits.js';
import { decodePng } from './png.js';
import { gridFor, splitSheet } from './rgba.js';

const noun = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/** The instruction that asks the provider for a sprite sheet of frameCount cells in the grid of gridFor(frameCount). */
export function spriteSheetInstruction(frameCount: number): string {
  const { cols, rows } = gridFor(frameCount);
  return `Draw a sprite sheet of ${frameCount} animation frames: ${noun(cols, 'column')} and ${noun(rows, 'row')} of equal-sized cells, one frame per cell in reading order, the same subject in every cell with a small change of pose, on one plain background.`;
}

/**
 * Refuses, before any request, a sheet of `size` (WxH) whose cells in the grid of frameCount would be over the side limit.
 * A tall sheet with a one-row grid is the case this catches: its cells keep the full height.
 */
export function checkSpriteSheetSize(
  size: string,
  frameCount: number,
  sizeOption: 'aspect_ratio' | 'image_size',
): void {
  const [width, height] = size.split('x').map(Number);
  const { cols, rows } = gridFor(frameCount);
  const cellWidth = Math.floor(width / cols);
  const cellHeight = Math.floor(height / rows);
  if (cellWidth > GIF_MAX_SIDE || cellHeight > GIF_MAX_SIDE) {
    throw new Error(
      `A ${size} sheet of ${frameCount} frames in a ${cols} by ${rows} grid has ${cellWidth} by ${cellHeight} cells, over the ${GIF_MAX_SIDE} pixel side limit. Choose a frame_count or an ${sizeOption} whose grid fits.`,
    );
  }
}

/** The GIF made of the cells of a PNG sprite sheet, each cell one frame; the GIF loops forever. */
export function gifFromSpriteSheet(sheet: Uint8Array, frameCount: number, frameDurationMs: number): Buffer {
  const { cols, rows } = gridFor(frameCount);
  const image = decodePng(sheet);
  if (image.width < cols || image.height < rows) throw new Error('The sprite sheet is smaller than its grid.');
  const cells = splitSheet(image, cols, rows);
  checkSide(cells[0].width, cells[0].height);
  return encodeGif(
    cells.map((cell) => ({ image: cell, delayMs: frameDurationMs })),
    0,
  );
}
