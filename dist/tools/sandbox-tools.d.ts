/**
 * Sandbox tools (OMC_ENABLE_TOOLS=sandbox): snapshot the working tree, fork it into isolated worktrees, destroy them and release snapshots.
 *
 * Thin adapters over src/features/sandbox (local_worktree). Registered through buildOptInTools (opt-in-tools.ts).
 */
import { z } from 'zod';
type ToolResult = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
export declare const sandboxSnapshotTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {};
    handler: () => Promise<ToolResult>;
};
export declare const sandboxForkTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        snapshot_id: z.ZodString;
    };
    handler: (args: unknown) => Promise<ToolResult>;
};
export declare const sandboxDestroyTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        branch_id: z.ZodString;
    };
    handler: (args: unknown) => Promise<ToolResult>;
};
export declare const sandboxReleaseTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        snapshot_id: z.ZodString;
    };
    handler: (args: unknown) => Promise<ToolResult>;
};
export declare const sandboxListTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {};
    handler: () => Promise<ToolResult>;
};
export declare const sandboxTools: ({
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {};
    handler: () => Promise<ToolResult>;
} | {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        snapshot_id: z.ZodString;
    };
    handler: (args: unknown) => Promise<ToolResult>;
} | {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        branch_id: z.ZodString;
    };
    handler: (args: unknown) => Promise<ToolResult>;
})[];
export {};
