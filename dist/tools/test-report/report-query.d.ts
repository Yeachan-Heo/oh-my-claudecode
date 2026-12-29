import { z } from 'zod';
import { type ReportSnapshot } from './contracts.js';
export declare const querySchema: z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
    kind: z.ZodLiteral<"summary">;
}, "strict", z.ZodTypeAny, {
    kind: "summary";
}, {
    kind: "summary";
}>, z.ZodObject<{
    kind: z.ZodLiteral<"list">;
    collection: z.ZodEnum<["failures", "assertions", "file-errors"]>;
    text: z.ZodOptional<z.ZodString>;
    status: z.ZodOptional<z.ZodEnum<["passed", "failed", "skipped", "pending", "todo", "disabled"]>>;
    offset: z.ZodDefault<z.ZodNumber>;
    limit: z.ZodDefault<z.ZodEffects<z.ZodNumber, number, number>>;
}, "strict", z.ZodTypeAny, {
    kind: "list";
    limit: number;
    offset: number;
    collection: "failures" | "assertions" | "file-errors";
    status?: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo" | undefined;
    text?: string | undefined;
}, {
    kind: "list";
    collection: "failures" | "assertions" | "file-errors";
    status?: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo" | undefined;
    text?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"detail">;
    itemId: z.ZodString;
    field: z.ZodDefault<z.ZodEnum<["path", "title", "diagnostics"]>>;
    offset: z.ZodDefault<z.ZodNumber>;
}, "strict", z.ZodTypeAny, {
    kind: "detail";
    field: "path" | "diagnostics" | "title";
    offset: number;
    itemId: string;
}, {
    kind: "detail";
    itemId: string;
    field?: "path" | "diagnostics" | "title" | undefined;
    offset?: number | undefined;
}>]>;
/** The result of test_report_import: the summary and the first failures of the report. */
export declare function importResult(snapshot: ReportSnapshot): string;
/** The result of test_report_query for one query of a stored snapshot. */
export declare function queryReport(snapshot: ReportSnapshot, query: unknown): string;
