/**
 * Claim tools (OMC_WIKI_CLAIMS=1): wiki_evidence here; the claim, query, timeline, status and report tools are
 * added alongside it. Registered by wikiToolsFor(..., claims = true), so they exist only with the switch on.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
declare const wikiEvidenceSchema: {
    action: z.ZodEnum<["attach", "get", "reconcile"]>;
    id: z.ZodOptional<z.ZodString>;
    kind: z.ZodOptional<z.ZodEnum<["file", "url", "session", "command", "page"]>>;
    path: z.ZodOptional<z.ZodString>;
    ref: z.ZodOptional<z.ZodString>;
    attribution: z.ZodOptional<z.ZodString>;
    lineFrom: z.ZodOptional<z.ZodNumber>;
    lineTo: z.ZodOptional<z.ZodNumber>;
    quote: z.ZodOptional<z.ZodString>;
    weight: z.ZodOptional<z.ZodNumber>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    privacyTier: z.ZodOptional<z.ZodEnum<["public", "internal", "private"]>>;
    dryRun: z.ZodOptional<z.ZodBoolean>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
/** wiki_evidence: attach a source to a claim, read it back with its state, or find files that changed. */
export declare const wikiEvidenceTool: ToolDefinition<typeof wikiEvidenceSchema>;
declare const wikiClaimSchema: {
    action: z.ZodEnum<["add", "annotate", "correct", "withdraw", "get"]>;
    requestId: z.ZodOptional<z.ZodString>;
    id: z.ZodOptional<z.ZodString>;
    subject: z.ZodOptional<z.ZodString>;
    text: z.ZodOptional<z.ZodString>;
    claimKind: z.ZodOptional<z.ZodString>;
    assertionOrigin: z.ZodOptional<z.ZodEnum<["source", "user_belief", "agent_inference"]>>;
    attribution: z.ZodOptional<z.ZodString>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    occurredAt: z.ZodOptional<z.ZodString>;
    dueAt: z.ZodOptional<z.ZodString>;
    validFrom: z.ZodOptional<z.ZodString>;
    validUntil: z.ZodOptional<z.ZodString>;
    expiresAt: z.ZodOptional<z.ZodString>;
    evidence: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    to: z.ZodOptional<z.ZodString>;
    relationType: z.ZodOptional<z.ZodString>;
    relation: z.ZodOptional<z.ZodEnum<["reaffirms", "updates", "contradicts"]>>;
    recallSummary: z.ZodOptional<z.ZodString>;
    recallTriggers: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    recallImportance: z.ZodOptional<z.ZodNumber>;
    recallProjects: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    expectedRevision: z.ZodOptional<z.ZodNumber>;
    expectedOntologyFingerprint: z.ZodOptional<z.ZodString>;
    reason: z.ZodOptional<z.ZodString>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
/** wiki_claim: write a claim (add, annotate, correct, withdraw) or read one (get). */
export declare const wikiClaimTool: ToolDefinition<typeof wikiClaimSchema>;
declare const wikiClaimsSchema: {
    query: z.ZodString;
    mode: z.ZodOptional<z.ZodEnum<["auto", "raw-claim", "source-evidence", "find-person", "route-question"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
/** wiki_claims: search the active claims. Each hit names the claim and the evidence it rests on. */
export declare const wikiClaimsTool: ToolDefinition<typeof wikiClaimsSchema>;
declare const wikiStatusSchema: {
    workingDirectory: z.ZodOptional<z.ZodString>;
};
/** wiki_status: the ontology fingerprint, the counts of pages, claims and evidence, and the evidence that drifted. */
export declare const wikiStatusTool: ToolDefinition<typeof wikiStatusSchema>;
declare const wikiLintReportSchema: {
    workingDirectory: z.ZodOptional<z.ZodString>;
    writeReports: z.ZodOptional<z.ZodBoolean>;
};
/**
 * wiki_lint of a server with OMC_WIKI_CLAIMS=1: the same checks, with the claim checks, and writeReports.
 * wikiToolsFor puts it in place of the plain wiki_lint.
 */
export declare const wikiLintReportTool: ToolDefinition<typeof wikiLintReportSchema>;
declare const wikiTimelineSchema: {
    field: z.ZodEnum<["occurred_at", "recorded_at", "updated_at", "due_at"]>;
    from: z.ZodOptional<z.ZodString>;
    to: z.ZodOptional<z.ZodString>;
    mode: z.ZodEnum<["day", "last_seen"]>;
    groupBy: z.ZodOptional<z.ZodEnum<["source"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
/** wiki_timeline: the active claims on a date axis. A different axis from wiki_graph timeline, which uses relation dates. */
export declare const wikiTimelineTool: ToolDefinition<typeof wikiTimelineSchema>;
/** The claim tools of a server with OMC_WIKI_CLAIMS=1 (wikiToolsFor adds them). */
export declare const wikiClaimTools: (ToolDefinition<{
    action: z.ZodEnum<["attach", "get", "reconcile"]>;
    id: z.ZodOptional<z.ZodString>;
    kind: z.ZodOptional<z.ZodEnum<["file", "url", "session", "command", "page"]>>;
    path: z.ZodOptional<z.ZodString>;
    ref: z.ZodOptional<z.ZodString>;
    attribution: z.ZodOptional<z.ZodString>;
    lineFrom: z.ZodOptional<z.ZodNumber>;
    lineTo: z.ZodOptional<z.ZodNumber>;
    quote: z.ZodOptional<z.ZodString>;
    weight: z.ZodOptional<z.ZodNumber>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    privacyTier: z.ZodOptional<z.ZodEnum<["public", "internal", "private"]>>;
    dryRun: z.ZodOptional<z.ZodBoolean>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    action: z.ZodEnum<["add", "annotate", "correct", "withdraw", "get"]>;
    requestId: z.ZodOptional<z.ZodString>;
    id: z.ZodOptional<z.ZodString>;
    subject: z.ZodOptional<z.ZodString>;
    text: z.ZodOptional<z.ZodString>;
    claimKind: z.ZodOptional<z.ZodString>;
    assertionOrigin: z.ZodOptional<z.ZodEnum<["source", "user_belief", "agent_inference"]>>;
    attribution: z.ZodOptional<z.ZodString>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    occurredAt: z.ZodOptional<z.ZodString>;
    dueAt: z.ZodOptional<z.ZodString>;
    validFrom: z.ZodOptional<z.ZodString>;
    validUntil: z.ZodOptional<z.ZodString>;
    expiresAt: z.ZodOptional<z.ZodString>;
    evidence: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    to: z.ZodOptional<z.ZodString>;
    relationType: z.ZodOptional<z.ZodString>;
    relation: z.ZodOptional<z.ZodEnum<["reaffirms", "updates", "contradicts"]>>;
    recallSummary: z.ZodOptional<z.ZodString>;
    recallTriggers: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    recallImportance: z.ZodOptional<z.ZodNumber>;
    recallProjects: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    expectedRevision: z.ZodOptional<z.ZodNumber>;
    expectedOntologyFingerprint: z.ZodOptional<z.ZodString>;
    reason: z.ZodOptional<z.ZodString>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    query: z.ZodString;
    mode: z.ZodOptional<z.ZodEnum<["auto", "raw-claim", "source-evidence", "find-person", "route-question"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    field: z.ZodEnum<["occurred_at", "recorded_at", "updated_at", "due_at"]>;
    from: z.ZodOptional<z.ZodString>;
    to: z.ZodOptional<z.ZodString>;
    mode: z.ZodEnum<["day", "last_seen"]>;
    groupBy: z.ZodOptional<z.ZodEnum<["source"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>)[];
export {};
