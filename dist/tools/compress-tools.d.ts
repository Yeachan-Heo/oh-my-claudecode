/**
 * Compress group tools (OMC_ENABLE_TOOLS=compress). `ctx_compress` cuts a project file or a text on the model's request with
 * the compression core of tool results (scripts/lib/tool-output-compress.mjs). The masked original is kept in the output index
 * and in the state root, so `output_fetch` reads it back by the hash. Savings are written to the savings log, which ctx_stats
 * sums. The cut text comes from outside the model's context, so the reply frames it as untrusted.
 */
import { z } from 'zod';
type Reply = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
/** The compress tools bound to a session's directory, or to the host's project when none is given. */
export declare function createCompressTools(sessionDirectory?: string): ({
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        path: z.ZodOptional<z.ZodString>;
        content: z.ZodOptional<z.ZodString>;
    };
    handler: (args: unknown) => Promise<Reply>;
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
        scope: z.ZodOptional<z.ZodEnum<["session", "all"]>>;
    };
    handler: (args: unknown) => Promise<Reply>;
})[];
export {};
