/**
 * MCP tool `report_stuck` (OMC_REPORT_STUCK=1, registered in src/mcp/tool-registry.ts): an agent that is blocked and cannot get
 * out of it names a category and one factual sentence. The report is kept as one row in the session's stuck-reports.jsonl; it never
 * changes the work or a decision. The idea and the category list come from failproofai's self reports
 * (failproofai/docs/self-reports.mdx, MIT); the code is our own.
 */
import { z } from 'zod';
type StuckToolResult = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
/**
 * The detail cut to at most STUCK_DETAIL_MAX characters. A cut that lands inside a word drops that whole word; a single token
 * with no space before the limit is cut at the limit.
 */
export declare function cutStuckDetail(detail: string): string;
export declare const stuckReportTool: {
    name: string;
    description: string;
    schema: {
        category: z.ZodEnum<["looping", "cannot_do_request", "invalid_tool_or_credential", "missing_context", "repeated_tool_failure", "task_failure"]>;
        detail: z.ZodOptional<z.ZodString>;
    };
    handler: (args: unknown) => Promise<StuckToolResult>;
};
export {};
