/**
 * The GIF tools of the image group. make_gif writes an animated GIF from PNG frames or from one PNG spritesheet cut
 * into equal cells. gif_frames writes the frames of a GIF as PNG files and as one sheet. Every file the tools read or
 * write is inside the project.
 */
import type { ToolDef } from '../../../mcp/tool-registry.js';
export declare const makeGifTool: ToolDef;
export declare const gifFramesTool: ToolDef;
/** The GIF tools of the image group, in registration order. */
export declare const gifTools: ToolDef[];
