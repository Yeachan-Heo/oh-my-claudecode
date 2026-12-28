/**
 * Memory guard MCP tools. Registered only with OMC_MEMORY_GUARD=1.
 *
 * memory_conflicts lists the conflicts the write guard flagged and settles one of them.
 */
import { z } from 'zod';
import { ToolDefinition } from './types.js';
export declare const memoryConflictsTool: ToolDefinition<{
    action: z.ZodEnum<['list', 'resolve']>;
    id: z.ZodOptional<z.ZodString>;
    other: z.ZodOptional<z.ZodString>;
    resolution: z.ZodOptional<z.ZodEnum<['revise', 'contract', 'allow', 'confirm']>>;
    title: z.ZodOptional<z.ZodString>;
    content: z.ZodOptional<z.ZodString>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
export declare const memoryBlacklistTool: ToolDefinition<{
    action: z.ZodEnum<['add', 'list', 'remove']>;
    pattern: z.ZodOptional<z.ZodString>;
    kind: z.ZodOptional<z.ZodEnum<['substring', 'regex']>>;
    reason: z.ZodOptional<z.ZodString>;
    id: z.ZodOptional<z.ZodString>;
    sweep: z.ZodOptional<z.ZodBoolean>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
/** The memory guard tools, for the server surface when OMC_MEMORY_GUARD=1. */
export declare const memoryGuardTools: (ToolDefinition<{
    action: z.ZodEnum<["list", "resolve"]>;
    id: z.ZodOptional<z.ZodString>;
    other: z.ZodOptional<z.ZodString>;
    resolution: z.ZodOptional<z.ZodEnum<["revise", "contract", "allow", "confirm"]>>;
    title: z.ZodOptional<z.ZodString>;
    content: z.ZodOptional<z.ZodString>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    action: z.ZodEnum<["add", "list", "remove"]>;
    pattern: z.ZodOptional<z.ZodString>;
    kind: z.ZodOptional<z.ZodEnum<["substring", "regex"]>>;
    reason: z.ZodOptional<z.ZodString>;
    id: z.ZodOptional<z.ZodString>;
    sweep: z.ZodOptional<z.ZodBoolean>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>)[];
