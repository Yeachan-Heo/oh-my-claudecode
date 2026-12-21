/**
 * The image type of the GIF tools: RGBA bytes, four per pixel, rows from the top. A spritesheet is a grid of equal
 * cells, read left to right and then top to bottom.
 */

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/** The cells of a sheet, in reading order. The cell size is the sheet size divided by the grid, rounded down. */
export function splitSheet(sheet: RgbaImage, cols: number, rows: number): RgbaImage[] {
  const cellWidth = Math.floor(sheet.width / cols);
  const cellHeight = Math.floor(sheet.height / rows);
  const rowBytes = cellWidth * 4;
  const cells: RgbaImage[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const data = new Uint8Array(rowBytes * cellHeight);
      for (let y = 0; y < cellHeight; y++) {
        const from = ((row * cellHeight + y) * sheet.width + col * cellWidth) * 4;
        data.set(sheet.data.subarray(from, from + rowBytes), y * rowBytes);
      }
      cells.push({ width: cellWidth, height: cellHeight, data });
    }
  }
  return cells;
}

/**
 * The grid of a sheet with one cell per frame: the rows are the largest divisor of the count that is at most its square
 * root, so every cell is used (9 frames make 3 by 3, 5 make 5 by 1).
 */
export function gridFor(frameCount: number): { cols: number; rows: number } {
  let rows = 1;
  for (let r = 2; r * r <= frameCount; r++) {
    if (frameCount % r === 0) rows = r;
  }
  return { cols: frameCount / rows, rows };
}

/** The frames, all of one size, laid out in reading order on a cols by rows grid. Cells past the last frame stay clear. */
export function joinSheet(frames: RgbaImage[], cols: number, rows: number): RgbaImage {
  const { width, height } = frames[0];
  const sheetWidth = width * cols;
  const rowBytes = sheetWidth * 4;
  const data = new Uint8Array(rowBytes * height * rows);
  frames.forEach((frame, index) => {
    const x0 = (index % cols) * width;
    const y0 = Math.floor(index / cols) * height;
    for (let y = 0; y < height; y++) {
      data.set(frame.data.subarray(y * width * 4, (y + 1) * width * 4), (y0 + y) * rowBytes + x0 * 4);
    }
  });
  return { width: sheetWidth, height: height * rows, data };
}
