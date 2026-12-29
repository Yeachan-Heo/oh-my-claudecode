/**
 * Wiki graph MCP tools (graph mode).
 *
 * Registered only when OMC_WIKI_GRAPH=1 is set when the MCP server starts.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
export declare const wikiGraphTool: ToolDefinition<{
    op: z.ZodEnum<['neighbors', 'backlinks', 'traverse', 'path', 'timeline', 'communities', 'export']>;
    node: z.ZodOptional<z.ZodString>;
    from: z.ZodOptional<z.ZodString>;
    to: z.ZodOptional<z.ZodString>;
    hops: z.ZodOptional<z.ZodNumber>;
    since: z.ZodOptional<z.ZodString>;
    format: z.ZodOptional<z.ZodEnum<['json', 'graphml', 'jsonld']>>;
    includeStale: z.ZodOptional<z.ZodBoolean>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
export declare const wikiRelationAuditTool: ToolDefinition<{
    verdicts: z.ZodOptional<z.ZodArray<z.ZodObject<{
        id: z.ZodString;
        correct: z.ZodBoolean;
    }>>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
export declare const wikiMergeTool: ToolDefinition<{
    op: z.ZodOptional<z.ZodEnum<['propose', 'apply']>>;
    approved: z.ZodOptional<z.ZodArray<z.ZodObject<{
        a: z.ZodString;
        b: z.ZodString;
    }>>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
/** Graph-mode tools, registered next to the wiki tools when OMC_WIKI_GRAPH=1. */
export declare const wikiGraphTools: (ToolDefinition<{
    op: z.ZodEnum<["neighbors", "backlinks", "traverse", "path", "timeline", "communities", "export"]>;
    node: z.ZodOptional<z.ZodString>;
    from: z.ZodOptional<z.ZodString>;
    to: z.ZodOptional<z.ZodString>;
    hops: z.ZodOptional<z.ZodNumber>;
    since: z.ZodOptional<z.ZodString>;
    format: z.ZodOptional<z.ZodEnum<["json", "graphml", "jsonld"]>>;
    includeStale: z.ZodOptional<z.ZodBoolean>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    verdicts: z.ZodOptional<z.ZodArray<z.ZodObject<{
        id: z.ZodString;
        correct: z.ZodBoolean;
    }>>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    op: z.ZodOptional<z.ZodEnum<["propose", "apply"]>>;
    approved: z.ZodOptional<z.ZodArray<z.ZodObject<{
        a: z.ZodString;
        b: z.ZodString;
    }>>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>)[];
