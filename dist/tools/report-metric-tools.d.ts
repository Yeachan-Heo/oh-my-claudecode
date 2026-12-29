/**
 * MCP tool `report_metric`: a chart of this agent's progress for the HUD. Registered only when OMC_REPORT_METRIC=1, in the
 * standalone registry (tool-registry.ts), in the in-process server (omc-tools-server.ts) and in the public aggregate
 * `allCustomTools` (index.ts), which `omc capabilities` reads.
 * The tool checks the shape of the call and the cleaning the hook applies (sanitizeChart), and confirms it without echoing the
 * chart. The PostToolUse hook (scripts/post-tool-verifier.mjs, recordReportMetric in scripts/lib/report-metric.mjs) saves the
 * chart after the same two steps, so a call the tool accepts is a call the hook saves.
 */
import { z } from 'zod';
export declare const reportMetricTool: {
    name: string;
    description: string;
    schema: {
        title: z.ZodString;
        rows: z.ZodArray<z.ZodObject<{
            label: z.ZodString;
            value: z.ZodNumber;
        }, "strip", z.ZodTypeAny, {
            value: number;
            label: string;
        }, {
            value: number;
            label: string;
        }>, "many">;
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
