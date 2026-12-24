/**
 * Zod to JSON Schema conversion for tool input schemas. The SDK tool format
 * (src/tools/index.ts) and the standalone MCP ListTools payload
 * (src/mcp/tool-registry.ts) both use this converter.
 */
import { z } from 'zod';
export declare function zodToJsonSchema(schema: z.ZodRawShape | z.ZodObject<z.ZodRawShape>): {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
};
