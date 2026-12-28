/**
 * The media_frame tool: one frame of a video as a PNG under .omc/artifacts/media. The frame helpers are in
 * media-frames.ts, which the media understanding hook loads without this module's zod import.
 *
 * media_frame is registered only while OMC_MEDIA_UNDERSTANDING=1 (see opt-in-tools.ts).
 * Source of the frame-by-position behaviour: oh-my-pi prompts/system/video-attachment.md (MIT).
 */
import type { ToolDef } from '../mcp/tool-registry.js';
export declare const mediaFrameTool: ToolDef;
