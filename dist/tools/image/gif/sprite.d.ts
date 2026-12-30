/**
 * The animated GIF of generate_image: the provider draws the frames as one PNG sprite sheet, a regular grid of equal
 * cells (the grid of gridFor), and each cell becomes one frame of the GIF.
 */
/** The instruction that asks the provider for a sprite sheet of frameCount cells in the grid of gridFor(frameCount). */
export declare function spriteSheetInstruction(frameCount: number): string;
/**
 * Refuses, before any request, a sheet of `size` (WxH) whose cells in the grid of frameCount would be over the side limit.
 * A tall sheet with a one-row grid is the case this catches: its cells keep the full height.
 */
export declare function checkSpriteSheetSize(size: string, frameCount: number, sizeOption: 'aspect_ratio' | 'image_size'): void;
/** The GIF made of the cells of a PNG sprite sheet, each cell one frame; the GIF loops forever. */
export declare function gifFromSpriteSheet(sheet: Uint8Array, frameCount: number, frameDurationMs: number): Buffer;
