/**
 * document_read: reads the text of a document file without unpacking it to disk, one page at a time. The tool is in the
 * opt-in group `document`. The read runs in the tool worker, with a time limit: a conversion by LibreOffice has its own
 * limit inside it.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
export declare const documentReadTool: ToolDefinition<{
    path: z.ZodString;
    offset: z.ZodOptional<z.ZodNumber>;
    limit: z.ZodOptional<z.ZodNumber>;
}>;
export declare const documentTools: ToolDefinition<{
    path: z.ZodString;
    offset: z.ZodOptional<z.ZodNumber>;
    limit: z.ZodOptional<z.ZodNumber>;
}>[];
