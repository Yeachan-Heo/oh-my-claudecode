/**
 * The mem tool group (OMC_ENABLE_TOOLS=mem): search prior transcripts in three steps. mem_search returns row ids and titles,
 * mem_timeline the rows around one id, mem_get the whole rows that were chosen. The index of the project is updated before
 * each call. Every output is framed as untrusted text, since transcripts hold outside content.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
/** The three mem tools. Without a directory they index the host's project; with one, the project of that session. */
export declare function createMemTools(workingDirectory?: string): (ToolDefinition<{
    query: z.ZodString;
    since: z.ZodOptional<z.ZodString>;
    limit: z.ZodOptional<z.ZodNumber>;
    layer: z.ZodOptional<z.ZodEnum<["observation", "summary"]>>;
}> | ToolDefinition<{
    id: z.ZodString;
    before: z.ZodOptional<z.ZodNumber>;
    after: z.ZodOptional<z.ZodNumber>;
}> | ToolDefinition<{
    ids: z.ZodArray<z.ZodString, "many">;
}>)[];
export declare const memTools: (ToolDefinition<{
    query: z.ZodString;
    since: z.ZodOptional<z.ZodString>;
    limit: z.ZodOptional<z.ZodNumber>;
    layer: z.ZodOptional<z.ZodEnum<["observation", "summary"]>>;
}> | ToolDefinition<{
    id: z.ZodString;
    before: z.ZodOptional<z.ZodNumber>;
    after: z.ZodOptional<z.ZodNumber>;
}> | ToolDefinition<{
    ids: z.ZodArray<z.ZodString, "many">;
}>)[];
