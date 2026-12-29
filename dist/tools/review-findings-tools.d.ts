/**
 * Review Findings Tool
 *
 * MCP tool `report_findings`: the findings of a code review as typed data, saved to .omc/reviews/<session>.json, so a
 * reader takes severities, confidences and outcomes from the file and not from prose. Registered only when
 * OMC_ENABLE_TOOLS names the review group (opt-in-tools.ts). The file belongs to the session: a later call in the same
 * session replaces the whole list. The checks and the sort order follow packages/core/src/tools/report-findings.ts of
 * qwen-code (Apache-2.0).
 */
import { z } from 'zod';
/** A review id is the id of the session that saved it: a file name without a path. */
export declare const REVIEW_ID_PATTERN: RegExp;
/** The full SHA of a commit: 40 hexadecimal characters (SHA-1) or 64 (SHA-256). */
export declare const HEAD_SHA_PATTERN: RegExp;
export declare const REVIEW_SCHEMA_VERSION = 1;
export declare const REVIEW_SEVERITIES: readonly ["CRITICAL", "HIGH", "MEDIUM", "LOW"];
export declare const REVIEW_CONFIDENCES: readonly ["HIGH", "LOW"];
export declare const REVIEW_OUTCOMES: readonly ["fixed", "skipped", "no_change_needed"];
export declare const REVIEW_SOURCES: readonly ["review", "build", "test", "probe", "lint"];
export declare const REVIEW_LEVELS: readonly ["low", "medium", "high"];
/** The direction axis: certifies-falsely reports a success that is not true; fails-closed refuses or stops where it should go on. */
export declare const REVIEW_DIRECTIONS: readonly ["certifies-falsely", "fails-closed"];
/** The baseline axis: regression breaks behavior that worked before; new-surface adds behavior that had no prior version. */
export declare const REVIEW_BASELINES: readonly ["regression", "new-surface"];
/** The review profile: docs-nav for a change that only relabels or re-displays a navigation file, full for any other change. */
export declare const REVIEW_PROFILES: readonly ["docs-nav", "full"];
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];
export type ReviewConfidence = (typeof REVIEW_CONFIDENCES)[number];
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];
export type ReviewDirection = (typeof REVIEW_DIRECTIONS)[number];
export type ReviewBaseline = (typeof REVIEW_BASELINES)[number];
export type ReviewProfile = (typeof REVIEW_PROFILES)[number];
declare const findingSchema: z.ZodObject<{
    id: z.ZodOptional<z.ZodString>;
    severity: z.ZodEnum<["CRITICAL", "HIGH", "MEDIUM", "LOW"]>;
    confidence: z.ZodOptional<z.ZodEnum<["HIGH", "LOW"]>>;
    direction: z.ZodOptional<z.ZodEnum<["certifies-falsely", "fails-closed"]>>;
    baseline: z.ZodOptional<z.ZodEnum<["regression", "new-surface"]>>;
    source: z.ZodOptional<z.ZodEnum<["review", "build", "test", "probe", "lint"]>>;
    file: z.ZodString;
    line: z.ZodOptional<z.ZodNumber>;
    summary: z.ZodString;
    failureScenario: z.ZodString;
    category: z.ZodOptional<z.ZodString>;
    outcome: z.ZodOptional<z.ZodEnum<["fixed", "skipped", "no_change_needed"]>>;
    outcomeNote: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    file: string;
    summary: string;
    severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    failureScenario: string;
    source?: "review" | "probe" | "test" | "build" | "lint" | undefined;
    id?: string | undefined;
    outcome?: "fixed" | "skipped" | "no_change_needed" | undefined;
    direction?: "certifies-falsely" | "fails-closed" | undefined;
    line?: number | undefined;
    category?: string | undefined;
    confidence?: "LOW" | "HIGH" | undefined;
    baseline?: "regression" | "new-surface" | undefined;
    outcomeNote?: string | undefined;
}, {
    file: string;
    summary: string;
    severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    failureScenario: string;
    source?: "review" | "probe" | "test" | "build" | "lint" | undefined;
    id?: string | undefined;
    outcome?: "fixed" | "skipped" | "no_change_needed" | undefined;
    direction?: "certifies-falsely" | "fails-closed" | undefined;
    line?: number | undefined;
    category?: string | undefined;
    confidence?: "LOW" | "HIGH" | undefined;
    baseline?: "regression" | "new-surface" | undefined;
    outcomeNote?: string | undefined;
}>;
export type FindingInput = z.infer<typeof findingSchema>;
export interface StoredFinding {
    id?: string;
    severity: ReviewSeverity;
    confidence?: ReviewConfidence;
    direction?: ReviewDirection;
    baseline?: ReviewBaseline;
    source?: (typeof REVIEW_SOURCES)[number];
    file: string;
    line?: number;
    summary: string;
    shortSummary: string;
    failureScenario: string;
    category?: string;
    outcome?: ReviewOutcome;
    outcomeNote?: string;
}
export type ReviewVerdict = 'APPROVE' | 'REQUEST CHANGES' | 'COMMENT';
export interface StoredReview {
    schemaVersion: typeof REVIEW_SCHEMA_VERSION;
    reviewId: string;
    level?: (typeof REVIEW_LEVELS)[number];
    /** Full SHA of the reviewed commit, as given to report_findings; absent when the review does not name one. */
    headSha?: string;
    /** The review profile, when the review carries one (OMC_REVIEW_ROUNDS=1). */
    profile?: ReviewProfile;
    updatedAt: string;
    verdict: ReviewVerdict;
    openQuestions: StoredFinding[];
    findings: StoredFinding[];
    /** Absolute path of the Markdown report, attached by `omc review save-artifact`. */
    reportPath?: string;
}
export declare const storedFindingSchema: z.ZodObject<{
    id: z.ZodOptional<z.ZodString>;
    severity: z.ZodEnum<["CRITICAL", "HIGH", "MEDIUM", "LOW"]>;
    confidence: z.ZodOptional<z.ZodEnum<["HIGH", "LOW"]>>;
    direction: z.ZodOptional<z.ZodEnum<["certifies-falsely", "fails-closed"]>>;
    baseline: z.ZodOptional<z.ZodEnum<["regression", "new-surface"]>>;
    source: z.ZodOptional<z.ZodEnum<["review", "build", "test", "probe", "lint"]>>;
    file: z.ZodString;
    line: z.ZodOptional<z.ZodNumber>;
    summary: z.ZodString;
    shortSummary: z.ZodString;
    failureScenario: z.ZodString;
    category: z.ZodOptional<z.ZodString>;
    outcome: z.ZodOptional<z.ZodEnum<["fixed", "skipped", "no_change_needed"]>>;
    outcomeNote: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    file: string;
    summary: string;
    severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    failureScenario: string;
    shortSummary: string;
    source?: "review" | "probe" | "test" | "build" | "lint" | undefined;
    id?: string | undefined;
    outcome?: "fixed" | "skipped" | "no_change_needed" | undefined;
    direction?: "certifies-falsely" | "fails-closed" | undefined;
    line?: number | undefined;
    category?: string | undefined;
    confidence?: "LOW" | "HIGH" | undefined;
    baseline?: "regression" | "new-surface" | undefined;
    outcomeNote?: string | undefined;
}, {
    file: string;
    summary: string;
    severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    failureScenario: string;
    shortSummary: string;
    source?: "review" | "probe" | "test" | "build" | "lint" | undefined;
    id?: string | undefined;
    outcome?: "fixed" | "skipped" | "no_change_needed" | undefined;
    direction?: "certifies-falsely" | "fails-closed" | undefined;
    line?: number | undefined;
    category?: string | undefined;
    confidence?: "LOW" | "HIGH" | undefined;
    baseline?: "regression" | "new-surface" | undefined;
    outcomeNote?: string | undefined;
}>;
/** A saved review, read and checked against its schema. Throws with the file and the first problem when it is damaged. */
export declare function readStoredReview(file: string): StoredReview;
type ToolReply = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
/**
 * The file that holds the review of a session: <omc root>/reviews/<review id>.json. The omc root is the one of the worktree
 * (resolveSessionStateAnchor), so a subdirectory reads and writes the file of the repository root.
 */
export declare function reviewFilePath(reviewId: string, cwd?: string): string;
/** The summary in one line of at most 60 characters: a word boundary near the limit, else a hard cut, then an ellipsis. */
export declare function compressSummary(summary: string, max?: number): string;
/** The first problem with a list of findings, or undefined when the list is valid. */
export declare function checkFindings(findings: FindingInput[]): string | undefined;
/** A CRITICAL or HIGH finding at HIGH confidence that is not fixed: it gates the verdict. */
export declare const isBlockingFinding: (finding: StoredFinding) => boolean;
/**
 * The verdict of a review. REQUEST CHANGES: a blocking finding. COMMENT: no blocking finding, but at least one MEDIUM or LOW
 * finding, or the docs-nav profile, whose clean result is never APPROVE. APPROVE: neither. A CRITICAL or HIGH finding at LOW
 * confidence does not gate.
 */
export declare function reviewVerdict(findings: readonly StoredFinding[], profile?: ReviewProfile): ReviewVerdict;
/** The CRITICAL and HIGH findings at LOW confidence: surfaced to the reader, never gating. */
export declare function openQuestionsOf(findings: readonly StoredFinding[]): StoredFinding[];
/** Severity, then confidence, then file and line (a missing line first), then id. */
export declare function sortFindings(findings: StoredFinding[]): StoredFinding[];
export declare const reportFindingsTool: {
    name: string;
    description: string;
    /** Read on each access, so the schema offered to the agent follows OMC_REVIEW_ROUNDS. */
    readonly schema: {
        session: z.ZodOptional<z.ZodString>;
        level: z.ZodOptional<z.ZodEnum<["low", "medium", "high"]>>;
    } & {
        headSha: z.ZodOptional<z.ZodString>;
        findings: z.ZodArray<z.ZodObject<Omit<{
            id: z.ZodOptional<z.ZodString>;
            severity: z.ZodEnum<["CRITICAL", "HIGH", "MEDIUM", "LOW"]>;
            confidence: z.ZodOptional<z.ZodEnum<["HIGH", "LOW"]>>;
            direction: z.ZodOptional<z.ZodEnum<["certifies-falsely", "fails-closed"]>>;
            baseline: z.ZodOptional<z.ZodEnum<["regression", "new-surface"]>>;
            source: z.ZodOptional<z.ZodEnum<["review", "build", "test", "probe", "lint"]>>;
            file: z.ZodString;
            line: z.ZodOptional<z.ZodNumber>;
            summary: z.ZodString;
            failureScenario: z.ZodString;
            category: z.ZodOptional<z.ZodString>;
            outcome: z.ZodOptional<z.ZodEnum<["fixed", "skipped", "no_change_needed"]>>;
            outcomeNote: z.ZodOptional<z.ZodString>;
        }, "direction" | "baseline">, "strip", z.ZodTypeAny, {
            file: string;
            summary: string;
            severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
            failureScenario: string;
            source?: "review" | "probe" | "test" | "build" | "lint" | undefined;
            id?: string | undefined;
            outcome?: "fixed" | "skipped" | "no_change_needed" | undefined;
            line?: number | undefined;
            category?: string | undefined;
            confidence?: "LOW" | "HIGH" | undefined;
            outcomeNote?: string | undefined;
        }, {
            file: string;
            summary: string;
            severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
            failureScenario: string;
            source?: "review" | "probe" | "test" | "build" | "lint" | undefined;
            id?: string | undefined;
            outcome?: "fixed" | "skipped" | "no_change_needed" | undefined;
            line?: number | undefined;
            category?: string | undefined;
            confidence?: "LOW" | "HIGH" | undefined;
            outcomeNote?: string | undefined;
        }>, "many">;
    };
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
        openWorldHint: boolean;
    };
    handler: (args: unknown) => Promise<ToolReply>;
};
export {};
