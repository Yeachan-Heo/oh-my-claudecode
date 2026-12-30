/**
 * memory_feedback MCP tool. Registered only with OMC_MEMORY_UTILITY=1.
 *
 * It records the owner's verdict on one memory item as an owner_correction observation. Nothing is deleted: a harmful
 * verdict lowers the item in wiki_query and keeps it out of automatic recall (see wiki_lint low-utility).
 */
import { z } from 'zod';
import { ToolDefinition } from './types.js';
declare const memoryFeedbackSchema: {
    id: z.ZodString;
    verdict: z.ZodEnum<["helpful", "harmful", "outdated"]>;
    note: z.ZodOptional<z.ZodString>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
export declare const memoryFeedbackTool: ToolDefinition<typeof memoryFeedbackSchema>;
/** The memory utility tools, for the server surface when OMC_MEMORY_UTILITY=1. */
export declare const memoryUtilityTools: ToolDefinition<{
    id: z.ZodString;
    verdict: z.ZodEnum<["helpful", "harmful", "outdated"]>;
    note: z.ZodOptional<z.ZodString>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>[];
export {};
