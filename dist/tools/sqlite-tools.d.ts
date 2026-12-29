/**
 * sqlite_read: read-only access to SQLite database files (opt-in group `sqlite`). The database work runs in a child
 * process of the tool worker bundle, killed at the time limit (run-in-worker.ts). This module checks the input, the path and the file header, and formats
 * the result for the model.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
import type { SqliteEngine } from './worker/sqlite-task.js';
declare const sqliteReadSchema: {
    path: z.ZodString;
    table: z.ZodOptional<z.ZodString>;
    key: z.ZodOptional<z.ZodString>;
    where: z.ZodOptional<z.ZodString>;
    order: z.ZodOptional<z.ZodString>;
    limit: z.ZodOptional<z.ZodNumber>;
    offset: z.ZodOptional<z.ZodNumber>;
    query: z.ZodOptional<z.ZodString>;
};
export interface SqliteReadOptions {
    /** Time limit of the database work, in milliseconds. */
    timeoutMs?: number;
    /** Engines to try, in order. Unset means the default order. */
    engines?: readonly SqliteEngine[];
}
type ToolResult = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
/**
 * Runs sqlite_read. Errors come back as `isError: true` results, so the server keeps answering. `options` is for tests:
 * a shorter time limit, or one engine.
 */
export declare function sqliteRead(args: unknown, options?: SqliteReadOptions): Promise<ToolResult>;
export declare const sqliteReadTool: ToolDefinition<typeof sqliteReadSchema>;
export declare const sqliteTools: ToolDefinition<{
    path: z.ZodString;
    table: z.ZodOptional<z.ZodString>;
    key: z.ZodOptional<z.ZodString>;
    where: z.ZodOptional<z.ZodString>;
    order: z.ZodOptional<z.ZodString>;
    limit: z.ZodOptional<z.ZodNumber>;
    offset: z.ZodOptional<z.ZodNumber>;
    query: z.ZodOptional<z.ZodString>;
}>[];
export {};
