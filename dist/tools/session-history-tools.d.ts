import { z } from 'zod';
import { ToolDefinition } from './types.js';
export declare const sessionSearchTool: ToolDefinition<{
    query: z.ZodString;
    limit: z.ZodOptional<z.ZodNumber>;
    sessionId: z.ZodOptional<z.ZodString>;
    excludeSessionId: z.ZodOptional<z.ZodString>;
    since: z.ZodOptional<z.ZodString>;
    project: z.ZodOptional<z.ZodString>;
    caseSensitive: z.ZodOptional<z.ZodBoolean>;
    contextChars: z.ZodOptional<z.ZodNumber>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
export declare const sessionHistoryTools: ToolDefinition<{
    query: z.ZodString;
    limit: z.ZodOptional<z.ZodNumber>;
    sessionId: z.ZodOptional<z.ZodString>;
    excludeSessionId: z.ZodOptional<z.ZodString>;
    since: z.ZodOptional<z.ZodString>;
    project: z.ZodOptional<z.ZodString>;
    caseSensitive: z.ZodOptional<z.ZodBoolean>;
    contextChars: z.ZodOptional<z.ZodNumber>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>[];
/**
 * session_resume: reads the session journal (scripts/lib/session-journal.mjs) of this project. Registered in the standalone registry
 * (tool-registry.ts) only when OMC_COMPACT_STATE=1 is set when the server starts, so it is not part of sessionHistoryTools.
 */
export declare const sessionResumeTool: {
    name: string;
    description: string;
    schema: {
        session_id: z.ZodString;
        agent_id: z.ZodOptional<z.ZodString>;
        seq: z.ZodOptional<z.ZodNumber>;
    };
    handler: (args: unknown) => Promise<{
        content: {
            type: "text";
            text: string;
        }[];
        isError: boolean;
    } | {
        content: {
            type: "text";
            text: string;
        }[];
        isError?: undefined;
    }>;
};
