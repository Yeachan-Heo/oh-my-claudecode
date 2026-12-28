/**
 * research_start, research_exec and research_complete: a research run with a notebook. research_exec runs Python code in
 * a persistent interpreter outside the python_repl sandbox (see lib/research-runner.ts). Each run is one folder under
 * .omc/research/runs/<researchSessionID>/ (lib/research-notebook.ts). Registered with the research group
 * (OMC_ENABLE_TOOLS=research), in buildOptInTools.
 */
import { z } from 'zod';
type ToolResult = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
export declare const researchStartTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
    };
    schema: {
        researchSessionID: z.ZodString;
        title: z.ZodString;
        goal: z.ZodString;
        dataPath: z.ZodOptional<z.ZodString>;
    };
    handler: (args: unknown) => Promise<ToolResult>;
};
export declare const researchExecTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
    };
    schema: {
        researchSessionID: z.ZodString;
        code: z.ZodString;
        timeout: z.ZodDefault<z.ZodNumber>;
    };
    handler: (args: unknown) => Promise<ToolResult>;
};
export declare const researchCompleteTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
    };
    schema: {
        researchSessionID: z.ZodString;
        summary: z.ZodString;
        final: z.ZodDefault<z.ZodBoolean>;
    };
    handler: (args: unknown) => Promise<ToolResult>;
};
export {};
