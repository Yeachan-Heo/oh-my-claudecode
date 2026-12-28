/**
 * The code tools (opt-in group `code`, OMC_ENABLE_TOOLS=code): search and the structure of the project code, answered from
 * the code index (src/lib/code-index). Read-only: the index is refreshed from the files before each answer, and the
 * answers are framed as untrusted, because the code is written by anyone.
 */
import { z } from 'zod';
interface CodeToolResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}
export declare const codeIndexTools: ({
    name: string;
    description: string;
    schema: {
        query: z.ZodString;
        mode: z.ZodOptional<z.ZodEnum<["lexical", "semantic", "hybrid"]>>;
        limit: z.ZodOptional<z.ZodNumber>;
        path: z.ZodOptional<z.ZodString>;
    };
    annotations: {
        readOnlyHint: boolean;
    };
    handler: (args: unknown) => Promise<CodeToolResult>;
} | {
    name: string;
    description: string;
    schema: {
        file: z.ZodString;
        line: z.ZodNumber;
    };
    annotations: {
        readOnlyHint: boolean;
    };
    handler: (args: unknown) => Promise<CodeToolResult>;
} | {
    name: string;
    description: string;
    schema: {
        symbol: z.ZodString;
    };
    annotations: {
        readOnlyHint: boolean;
    };
    handler: (args: unknown) => Promise<CodeToolResult>;
} | {
    name: string;
    description: string;
    schema: {
        files: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    };
    annotations: {
        readOnlyHint: boolean;
    };
    handler: (args: unknown) => Promise<CodeToolResult>;
})[];
export {};
