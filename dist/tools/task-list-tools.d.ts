/**
 * Task List Tool
 *
 * MCP tool `task_list`: the task list of this agent. Registered only when OMC_TASK_LIST=1, in the standalone registry
 * (tool-registry.ts), in the in-process server (omc-tools-server.ts) and in the public aggregate `allCustomTools` (index.ts), which
 * `omc capabilities` reads.
 * The server does not know which agent calls it, so the tool checks the shape of the call and confirms it; the PostToolUse hook
 * scripts/post-tool-verifier.mjs saves the list per agent_id.
 */
import { z } from 'zod';
export declare const taskListTool: {
    name: string;
    description: string;
    schema: {
        items: z.ZodOptional<z.ZodArray<z.ZodObject<{
            content: z.ZodString;
            status: z.ZodEnum<["pending", "in_progress", "completed", "abandoned"]>;
            note: z.ZodOptional<z.ZodString>;
            phase: z.ZodOptional<z.ZodString>;
        }, "strip", z.ZodTypeAny, {
            status: "completed" | "pending" | "in_progress" | "abandoned";
            content: string;
            phase?: string | undefined;
            note?: string | undefined;
        }, {
            status: "completed" | "pending" | "in_progress" | "abandoned";
            content: string;
            phase?: string | undefined;
            note?: string | undefined;
        }>, "many">>;
        advance: z.ZodOptional<z.ZodBoolean>;
        done: z.ZodOptional<z.ZodArray<z.ZodUnion<[z.ZodNumber, z.ZodString]>, "many">>;
        drop: z.ZodOptional<z.ZodArray<z.ZodUnion<[z.ZodNumber, z.ZodString]>, "many">>;
        start: z.ZodOptional<z.ZodUnion<[z.ZodNumber, z.ZodString]>>;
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
    }>;
};
