/**
 * Tools of the patch group (OMC_ENABLE_TOOLS=patch): apply_patch edits several project files in one call, and
 * apply_patch_undo puts them back. The grammar follows letta-code's ApplyPatch description (Apache-2.0) and the
 * apply_patch prompt of oh-my-pi (MIT); see patch/parser.ts.
 */
import { z } from 'zod';
/** What a tool returns: one text part, and isError for a failed call. */
interface ToolResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}
export declare const applyPatchTool: {
    name: string;
    description: string;
    schema: {
        input: z.ZodString;
    };
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    handler: ({ input }: {
        input: string;
    }) => Promise<ToolResult>;
};
export declare const applyPatchUndoTool: {
    name: string;
    description: string;
    schema: {
        id: z.ZodString;
    };
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    handler: ({ id }: {
        id: string;
    }) => Promise<ToolResult>;
};
export declare const patchTools: ({
    name: string;
    description: string;
    schema: {
        input: z.ZodString;
    };
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    handler: ({ input }: {
        input: string;
    }) => Promise<ToolResult>;
} | {
    name: string;
    description: string;
    schema: {
        id: z.ZodString;
    };
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    handler: ({ id }: {
        id: string;
    }) => Promise<ToolResult>;
})[];
export {};
