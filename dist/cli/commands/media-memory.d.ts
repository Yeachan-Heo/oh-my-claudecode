/**
 * `omc media-memory add <path>` (OMC_MEDIA_MEMORY=1): records a media file in the session media memory, as the Read hook
 * does, and runs the policies of its kind: OCR for an image, probe and transcript for audio, probe for video. With
 * OMC_MEDIA_RECALL=side it also runs the side read for a new version.
 */
import type { Command } from "commander";
export declare function registerMediaMemoryCommand(program: Command): void;
