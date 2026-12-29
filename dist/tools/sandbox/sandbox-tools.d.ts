/**
 * Sandbox tools. `sandbox_run` runs python, node or bash code in a child process of the project; `sandbox_batch` runs bash
 * commands in order and answers with the hits of its queries. The output of a large run, and every output of a batch, is kept
 * in the output index (`output`, source `run:`), so the reply holds only the best chunks and the sha of each output.
 * Registered only with OMC_ENABLE_TOOLS=sandbox-run (opt-in-tools.ts).
 */
import { z } from 'zod';
type Reply = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
/** The sandbox-run tools bound to a project: the session's working directory, or the host's project when none is given. */
export declare function createSandboxTools(workingDirectory?: string): ({
    name: string;
    description: string;
    schema: {
        path: z.ZodOptional<z.ZodString>;
        url: z.ZodOptional<z.ZodString>;
        label: z.ZodString;
    };
    annotations: {
        destructiveHint: boolean;
    };
    handler: (args: unknown) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
} | {
    name: string;
    description: string;
    schema: {
        source?: z.ZodOptional<z.ZodString> | undefined;
        language: z.ZodEnum<["python", "node", "bash"]>;
        code: z.ZodString;
        intent: z.ZodOptional<z.ZodString>;
    };
    annotations: {
        destructiveHint: boolean;
    };
    handler: (args: unknown) => Promise<Reply>;
} | {
    name: string;
    description: string;
    schema: {
        commands: z.ZodArray<z.ZodString, "many">;
        queries: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    };
    annotations: {
        destructiveHint: boolean;
    };
    handler: (args: unknown) => Promise<Reply>;
})[];
/** The sandbox-run tools, registered only with OMC_ENABLE_TOOLS=sandbox-run. */
export declare const sandboxTools: ({
    name: string;
    description: string;
    schema: {
        path: z.ZodOptional<z.ZodString>;
        url: z.ZodOptional<z.ZodString>;
        label: z.ZodString;
    };
    annotations: {
        destructiveHint: boolean;
    };
    handler: (args: unknown) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
} | {
    name: string;
    description: string;
    schema: {
        source?: z.ZodOptional<z.ZodString> | undefined;
        language: z.ZodEnum<["python", "node", "bash"]>;
        code: z.ZodString;
        intent: z.ZodOptional<z.ZodString>;
    };
    annotations: {
        destructiveHint: boolean;
    };
    handler: (args: unknown) => Promise<Reply>;
} | {
    name: string;
    description: string;
    schema: {
        commands: z.ZodArray<z.ZodString, "many">;
        queries: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    };
    annotations: {
        destructiveHint: boolean;
    };
    handler: (args: unknown) => Promise<Reply>;
})[];
export {};
