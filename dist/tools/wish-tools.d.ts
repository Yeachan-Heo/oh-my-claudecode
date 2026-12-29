/**
 * wish_capture: records one wish for a person (a question, decision, review or idea). It never blocks work and never
 * notifies. ask_later: records a question with the working assumption the work goes on with; the answer returns to the
 * session or agent that asked (see scripts/lib/wishlist.mjs). Both are registered only when OMC_WISHLIST=1 is set when the
 * server starts.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
declare const schema: {
    wish_key: z.ZodString;
    kind: z.ZodEnum<[string, ...string[]]>;
    text: z.ZodEffects<z.ZodString, string, string>;
    evidence: z.ZodEffects<z.ZodString, string, string>;
    bound_agent: z.ZodOptional<z.ZodString>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
declare const askSchema: {
    question: z.ZodEffects<z.ZodString, string, string>;
    assumption: z.ZodEffects<z.ZodString, string, string>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
export declare const askLaterTool: ToolDefinition<typeof askSchema>;
export declare const wishCaptureTool: ToolDefinition<typeof schema>;
export {};
