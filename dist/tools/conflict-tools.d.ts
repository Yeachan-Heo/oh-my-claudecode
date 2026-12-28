/**
 * Git merge-conflict tools of the opt-in `conflict` group (OMC_ENABLE_TOOLS=conflict): conflict_list numbers the blocks
 * of a file at each call, and conflict_resolve replaces one block, after a check that it still has the hash that
 * conflict_list reported.
 */
import { z } from 'zod';
declare const TAKES: readonly ["ours", "theirs", "base", "both"];
type Take = (typeof TAKES)[number];
type ConflictToolResult = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
export declare const conflictListTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
    };
    schema: {
        path: z.ZodString;
    };
    handler: (args: {
        path: string;
    }) => Promise<ConflictToolResult>;
};
export declare const conflictResolveTool: {
    name: string;
    description: string;
    annotations: {
        destructiveHint: boolean;
    };
    schema: {
        path: z.ZodString;
        block: z.ZodNumber;
        hash: z.ZodString;
        take: z.ZodOptional<z.ZodEnum<["ours", "theirs", "base", "both"]>>;
        content: z.ZodOptional<z.ZodString>;
    };
    handler: (args: {
        path: string;
        block: number;
        hash: string;
        take?: Take;
        content?: string;
    }) => Promise<ConflictToolResult>;
};
export declare const conflictTools: ({
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
    };
    schema: {
        path: z.ZodString;
    };
    handler: (args: {
        path: string;
    }) => Promise<ConflictToolResult>;
} | {
    name: string;
    description: string;
    annotations: {
        destructiveHint: boolean;
    };
    schema: {
        path: z.ZodString;
        block: z.ZodNumber;
        hash: z.ZodString;
        take: z.ZodOptional<z.ZodEnum<["ours", "theirs", "base", "both"]>>;
        content: z.ZodOptional<z.ZodString>;
    };
    handler: (args: {
        path: string;
        block: number;
        hash: string;
        take?: Take;
        content?: string;
    }) => Promise<ConflictToolResult>;
})[];
export {};
