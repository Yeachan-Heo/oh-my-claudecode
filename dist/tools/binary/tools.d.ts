/**
 * The binary analysis tools (OMC_ENABLE_TOOLS=binary): binary_open analyzes a file with Ghidra and makes it the current binary.
 * Every text they return comes from the binary, so it is framed as untrusted data and capped to BINARY_OUTPUT_MAX bytes.
 */
import { z } from 'zod';
import { GhidraWorker } from './worker.js';
/** The bytes of one tool answer, the untrusted frame included. */
export declare const BINARY_OUTPUT_MAX = 8000;
export type ToolResult = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
export declare function createBinaryTools(worker: GhidraWorker): ({
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        path: z.ZodString;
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
        kind: z.ZodEnum<["functions", "strings", "imports", "xrefs"]>;
        addr: z.ZodOptional<z.ZodString>;
        name: z.ZodOptional<z.ZodString>;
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
        addr: z.ZodOptional<z.ZodString>;
        name: z.ZodOptional<z.ZodString>;
        view: z.ZodOptional<z.ZodEnum<["decompile", "disasm"]>>;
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
        addr: z.ZodOptional<z.ZodString>;
        name: z.ZodOptional<z.ZodString>;
        rename: z.ZodOptional<z.ZodString>;
        comment: z.ZodOptional<z.ZodString>;
        retype: z.ZodOptional<z.ZodEnum<["void", "char", "uchar", "byte", "short", "ushort", "int", "uint", "long", "ulong"]>>;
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
        code: z.ZodString;
    };
    handler: (args: unknown) => Promise<ToolResult>;
})[];
/** The binary tools on the default worker: the Ghidra install from GHIDRA_INSTALL_DIR, the worker script of this package. */
export declare const binaryTools: ({
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        path: z.ZodString;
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
        kind: z.ZodEnum<["functions", "strings", "imports", "xrefs"]>;
        addr: z.ZodOptional<z.ZodString>;
        name: z.ZodOptional<z.ZodString>;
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
        addr: z.ZodOptional<z.ZodString>;
        name: z.ZodOptional<z.ZodString>;
        view: z.ZodOptional<z.ZodEnum<["decompile", "disasm"]>>;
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
        addr: z.ZodOptional<z.ZodString>;
        name: z.ZodOptional<z.ZodString>;
        rename: z.ZodOptional<z.ZodString>;
        comment: z.ZodOptional<z.ZodString>;
        retype: z.ZodOptional<z.ZodEnum<["void", "char", "uchar", "byte", "short", "ushort", "int", "uint", "long", "ulong"]>>;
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
        code: z.ZodString;
    };
    handler: (args: unknown) => Promise<ToolResult>;
})[];
