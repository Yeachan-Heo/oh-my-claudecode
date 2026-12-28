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
export declare function splitSheet(sheet: RgbaImage, cols: number, rows: number): RgbaImage[];
/**
 * The grid of a sheet with one cell per frame: the rows are the largest divisor of the count that is at most its square
 * root, so every cell is used (9 frames make 3 by 3, 5 make 5 by 1).
 */
export declare function gridFor(frameCount: number): {
    cols: number;
    rows: number;
};
/** The frames, all of one size, laid out in reading order on a cols by rows grid. Cells past the last frame stay clear. */
export declare function joinSheet(frames: RgbaImage[], cols: number, rows: number): RgbaImage;
