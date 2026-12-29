/**
 * The media memory tool (OMC_MEDIA_MEMORY=1): media_memory_recall returns what the session media memory holds for one
 * handle (media:<8 hex>) that a Read of the media file issued in a session of this project. It takes no path. OCR and transcript text
 * comes from outside the session, so it is framed as untrusted data.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
declare const recallSchema: {
    handle: z.ZodString;
    session: z.ZodOptional<z.ZodString>;
    includeHistory: z.ZodOptional<z.ZodBoolean>;
};
export declare const mediaMemoryRecallTool: ToolDefinition<typeof recallSchema>;
export declare const mediaMemoryTools: ToolDefinition<{
    handle: z.ZodString;
    session: z.ZodOptional<z.ZodString>;
    includeHistory: z.ZodOptional<z.ZodBoolean>;
}>[];
export {};
