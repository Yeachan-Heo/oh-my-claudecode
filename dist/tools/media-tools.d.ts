/**
 * The media tools. media_frame writes one frame of a video as a PNG under .omc/artifacts/media. media_read writes the
 * contact sheet of a video, and with speech on, the transcript of its audio as untrusted text. The frame and sheet helpers
 * are in media-frames.ts, which the media understanding hook loads without this module's zod import.
 *
 * media_frame is registered only while OMC_MEDIA_UNDERSTANDING=1; media_read also needs OMC_MEDIA_VIDEO_SPEECH=1 (see
 * opt-in-tools.ts).
 * Source of the frame-by-position behaviour: oh-my-pi prompts/system/video-attachment.md (MIT).
 */
import type { ToolDef } from '../mcp/tool-registry.js';
export declare const mediaFrameTool: ToolDef;
export declare const mediaReadTool: ToolDef;
