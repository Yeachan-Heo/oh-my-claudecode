/**
 * archive_read: lists and reads an archive without unpacking it to disk. The tool is in the opt-in group `archive`.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
declare const archiveShape: {
    path: z.ZodString;
    entry: z.ZodOptional<z.ZodString>;
    offset: z.ZodOptional<z.ZodNumber>;
    limit: z.ZodOptional<z.ZodNumber>;
};
export declare const archiveReadTool: ToolDefinition<typeof archiveShape>;
export declare const archiveTools: ToolDefinition<{
    path: z.ZodString;
    entry: z.ZodOptional<z.ZodString>;
    offset: z.ZodOptional<z.ZodNumber>;
    limit: z.ZodOptional<z.ZodNumber>;
}>[];
export {};
