/**
 * MCP tool `oc_path`: resolve, find, set and validate one value in a JSON, JSONC, JSONL, YAML or Markdown file by its oc:// address.
 * Registered in the opt-in `path` group (OMC_ENABLE_TOOLS=path). The parsers load on the first call of the tool, not at server
 * start (see ./oc-path/tool-run.ts). Reads and writes stay inside the project root when tool paths are restricted.
 */
import { z } from "zod";
type ToolResult = {
    content: Array<{
        type: "text";
        text: string;
    }>;
    isError?: boolean;
};
export declare const ocPathTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    schema: {
        action: z.ZodEnum<["resolve", "find", "set", "validate"]>;
        address: z.ZodString;
        value: z.ZodOptional<z.ZodString>;
        dryRun: z.ZodOptional<z.ZodBoolean>;
        valueJson: z.ZodOptional<z.ZodBoolean>;
    };
    handler: (args: unknown) => Promise<ToolResult>;
};
export {};
