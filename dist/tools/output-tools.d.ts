/**
 * Output tools: `output_search` and `output_fetch` read the `output` index (scripts/lib/fts-store.mjs), which keeps the originals
 * of compressed tool results. The marker of a compressed result names the sha12 that output_fetch reads back.
 * Registered only when OMC_OUTPUT_INDEX=1 is set when the server starts: in the standalone registry (tool-registry.ts), in the
 * in-process server (omc-tools-server.ts) and in the public aggregate `allCustomTools` (index.ts).
 */
import { z } from 'zod';
import { type FtsStore } from '../../scripts/lib/fts-store.mjs';
type Reply = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
/** The reply of a write to the index that is refused while the secret store cannot be read: the text would be kept unmasked. */
export declare const UNMASKABLE_REFUSAL = "nothing is stored and the content is not shown: the secret store cannot be read, so the stored values cannot be masked. Repair the store file (secrets/store.json) and run again.";
/**
 * Runs `action` on the output index of the project of `workingDirectory`, the root the hook writes to. The index is opened for
 * the call and closed after it; an index that is off, or a failure, answers with the reason as an error reply.
 */
export declare function withOutputIndex(action: (store: FtsStore) => Reply, workingDirectory?: string): Reply;
export declare const outputFetchTool: {
    name: string;
    description: string;
    schema: {
        sha: z.ZodString;
        offset: z.ZodOptional<z.ZodNumber>;
        limit: z.ZodOptional<z.ZodNumber>;
        pattern: z.ZodOptional<z.ZodString>;
        context_lines: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    annotations: {
        readOnlyHint: boolean;
        openWorldHint: boolean;
    };
    handler: (args: unknown) => Promise<Reply>;
};
/** The output tools, registered only with OMC_OUTPUT_INDEX=1. */
export declare const outputTools: ({
    name: string;
    description: string;
    schema: {
        query: z.ZodString;
        limit: z.ZodOptional<z.ZodNumber>;
        source: z.ZodOptional<z.ZodEnum<["tool:", "run:", "doc:"]>>;
        sort: z.ZodOptional<z.ZodEnum<["rank", "recent"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    annotations: {
        readOnlyHint: boolean;
        openWorldHint: boolean;
    };
    handler: (args: unknown) => Promise<Reply>;
} | {
    name: string;
    description: string;
    schema: {
        sha: z.ZodString;
        offset: z.ZodOptional<z.ZodNumber>;
        limit: z.ZodOptional<z.ZodNumber>;
        pattern: z.ZodOptional<z.ZodString>;
        context_lines: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    annotations: {
        readOnlyHint: boolean;
        openWorldHint: boolean;
    };
    handler: (args: unknown) => Promise<Reply>;
})[];
export {};
