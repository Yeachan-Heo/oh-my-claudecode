/**
 * wish_capture: records one wish for a person (a question, decision, review or idea). It never blocks work and never
 * notifies. Registered only when OMC_WISHLIST=1 is set when the server starts.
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
export declare const wishCaptureTool: ToolDefinition<typeof schema>;
export {};
