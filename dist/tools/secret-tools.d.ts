/**
 * Secret MCP tools (group `secrets`, OMC_ENABLE_TOOLS=secrets). They ask for a secret, list the stored ones and delete one.
 * No tool takes a value or returns one: the value is typed by the person on a terminal (`omc secret set NAME`).
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
export declare const secretRequestTool: ToolDefinition<{
    name: z.ZodString;
    reason: z.ZodString;
    allowedHosts: z.ZodOptional<z.ZodArray<z.ZodString>>;
}>;
export declare const secretListTool: ToolDefinition<Record<string, never>>;
export declare const secretDeleteTool: ToolDefinition<{
    name: z.ZodString;
}>;
/** The secret tools, registered by buildOptInTools while the secrets group is enabled. */
export declare const secretTools: (ToolDefinition<Record<string, never>> | ToolDefinition<{
    name: z.ZodString;
    reason: z.ZodString;
    allowedHosts: z.ZodOptional<z.ZodArray<z.ZodString>>;
}> | ToolDefinition<{
    name: z.ZodString;
}>)[];
