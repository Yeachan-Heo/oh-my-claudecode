/**
 * Wiki MCP Tools
 *
 * Provides 7 tools for the LLM Wiki knowledge layer:
 * wiki_ingest, wiki_query, wiki_lint, wiki_add, wiki_list, wiki_read, wiki_delete
 */
import { z } from 'zod';
import { ToolDefinition } from './types.js';
declare const WIKI_CATEGORIES: [string, ...string[]];
export declare const wikiIngestTool: ToolDefinition<{
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodArray<z.ZodString>;
    category: z.ZodEnum<typeof WIKI_CATEGORIES>;
    sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    confidence: z.ZodOptional<z.ZodEnum<['high', 'medium', 'low']>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
declare const wikiIngestGraphSchema: {
    relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
        rel: z.ZodString;
        to: z.ZodString;
        evidence: z.ZodString;
        source: z.ZodOptional<z.ZodString>;
        since: z.ZodOptional<z.ZodString>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    }, "strip", z.ZodTypeAny, {
        to: string;
        evidence: string;
        rel: string;
        source?: string | undefined;
        since?: string | undefined;
        confidence?: "low" | "high" | "medium" | undefined;
    }, {
        to: string;
        evidence: string;
        rel: string;
        source?: string | undefined;
        since?: string | undefined;
        confidence?: "low" | "high" | "medium" | undefined;
    }>, "many">>;
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodArray<z.ZodString>;
    category: z.ZodEnum<typeof WIKI_CATEGORIES>;
    sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
/**
 * wiki_ingest with the relations argument. Registered only when OMC_WIKI_GRAPH=1;
 * without the switch the argument is not part of the tool surface.
 */
export declare const wikiIngestGraphTool: ToolDefinition<typeof wikiIngestGraphSchema>;
declare const wikiIngestIndexSchema: {
    aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodArray<z.ZodString>;
    category: z.ZodEnum<typeof WIKI_CATEGORIES>;
    sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
/** wiki_ingest with the aliases argument; registered only when OMC_MEMORY_INDEX=1. */
export declare const wikiIngestIndexTool: ToolDefinition<typeof wikiIngestIndexSchema>;
declare const wikiIngestGraphIndexSchema: {
    aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
        rel: z.ZodString;
        to: z.ZodString;
        evidence: z.ZodString;
        source: z.ZodOptional<z.ZodString>;
        since: z.ZodOptional<z.ZodString>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    }, "strip", z.ZodTypeAny, {
        to: string;
        evidence: string;
        rel: string;
        source?: string | undefined;
        since?: string | undefined;
        confidence?: "low" | "high" | "medium" | undefined;
    }, {
        to: string;
        evidence: string;
        rel: string;
        source?: string | undefined;
        since?: string | undefined;
        confidence?: "low" | "high" | "medium" | undefined;
    }>, "many">>;
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodArray<z.ZodString>;
    category: z.ZodEnum<typeof WIKI_CATEGORIES>;
    sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
/** wiki_ingest in graph mode with the aliases argument; registered only when OMC_MEMORY_INDEX=1. */
export declare const wikiIngestGraphIndexTool: ToolDefinition<typeof wikiIngestGraphIndexSchema>;
export declare const wikiQueryTool: ToolDefinition<{
    query: z.ZodString;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    limit: z.ZodOptional<z.ZodNumber>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
declare const wikiQueryIndexSchema: {
    mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
    query: z.ZodString;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    limit: z.ZodOptional<z.ZodNumber>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
/**
 * wiki_query with the match-mode argument; registered only when OMC_MEMORY_INDEX=1. With
 * OMC_EMBED_URL set, its description says that vector similarity is used too.
 */
export declare function wikiQueryIndexToolFor(vectors: boolean): ToolDefinition<typeof wikiQueryIndexSchema>;
export declare const wikiQueryIndexTool: ToolDefinition<{
    mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
    query: z.ZodString;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    limit: z.ZodOptional<z.ZodNumber>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
export declare const wikiLintTool: ToolDefinition<{
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
export declare const wikiAddTool: ToolDefinition<{
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
export declare const wikiListTool: ToolDefinition<{
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
declare const wikiAddIndexSchema: {
    aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
/** wiki_add with the aliases argument; registered only when OMC_MEMORY_INDEX=1. */
export declare const wikiAddIndexTool: ToolDefinition<typeof wikiAddIndexSchema>;
export declare const wikiReadTool: ToolDefinition<{
    page: z.ZodString;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
declare const wikiReadIndexSchema: {
    page: z.ZodOptional<z.ZodString>;
    id: z.ZodOptional<z.ZodString>;
    workingDirectory: z.ZodOptional<z.ZodString>;
};
/**
 * wiki_read with the id argument; registered only when OMC_MEMORY_INDEX=1. A `page` is read as wiki_read
 * reads it; an `id` reads any memory item, and its wiki page is read the same way.
 */
export declare const wikiReadIndexTool: ToolDefinition<typeof wikiReadIndexSchema>;
/** Registered only when OMC_MEMORY_INDEX=1: exact name lookup, without the search index. */
export declare const wikiLookupTool: ToolDefinition<{
    name: z.ZodString;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
export declare const wikiDeleteTool: ToolDefinition<{
    page: z.ZodString;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
/** wiki_history: the stored versions of a page. Registered only with OMC_WIKI_HISTORY=1. */
export declare const wikiHistoryTool: ToolDefinition<{
    page: z.ZodString;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
/** wiki_lifecycle: correct, withdraw, supersede, merge or undo a page. Registered only with OMC_WIKI_HISTORY=1. */
export declare const wikiLifecycleTool: ToolDefinition<{
    action: z.ZodEnum<['correct', 'withdraw', 'supersede', 'merge', 'undo']>;
    page: z.ZodOptional<z.ZodString>;
    title: z.ZodOptional<z.ZodString>;
    content: z.ZodOptional<z.ZodString>;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    replaces: z.ZodOptional<z.ZodArray<z.ZodString>>;
    other: z.ZodOptional<z.ZodString>;
    target: z.ZodOptional<z.ZodString>;
    expectedRevision: z.ZodOptional<z.ZodNumber>;
    requestId: z.ZodString;
    reason: z.ZodString;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>;
export declare const wikiTools: (ToolDefinition<{
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodArray<z.ZodString>;
    category: z.ZodEnum<typeof WIKI_CATEGORIES>;
    sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    query: z.ZodString;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    limit: z.ZodOptional<z.ZodNumber>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    page: z.ZodString;
    workingDirectory: z.ZodOptional<z.ZodString>;
}>)[];
/**
 * The wiki tools for a server. wiki_ingest takes relations only in graph mode.
 * With the memory index (OMC_MEMORY_INDEX=1) wiki_query takes a match mode, wiki_add and wiki_ingest take
 * aliases, and wiki_lookup is added.
 */
export declare function wikiToolsFor(graphMode: boolean, memoryIndex?: boolean, vectors?: boolean, history?: boolean, claims?: boolean): (ToolDefinition<{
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
    workingDirectory: z.ZodOptional<z.ZodString>;
    writeReports: z.ZodOptional<z.ZodBoolean>;
}> | ToolDefinition<{
    field: z.ZodEnum<["occurred_at", "recorded_at", "updated_at", "due_at"]>;
    from: z.ZodOptional<z.ZodString>;
    to: z.ZodOptional<z.ZodString>;
    mode: z.ZodEnum<["day", "last_seen"]>;
    groupBy: z.ZodOptional<z.ZodEnum<["source"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodArray<z.ZodString>;
    category: z.ZodEnum<typeof WIKI_CATEGORIES>;
    sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
        rel: z.ZodString;
        to: z.ZodString;
        evidence: z.ZodString;
        source: z.ZodOptional<z.ZodString>;
        since: z.ZodOptional<z.ZodString>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    }, "strip", z.ZodTypeAny, {
        to: string;
        evidence: string;
        rel: string;
        source?: string | undefined;
        since?: string | undefined;
        confidence?: "low" | "high" | "medium" | undefined;
    }, {
        to: string;
        evidence: string;
        rel: string;
        source?: string | undefined;
        since?: string | undefined;
        confidence?: "low" | "high" | "medium" | undefined;
    }>, "many">>;
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodArray<z.ZodString>;
    category: z.ZodEnum<typeof WIKI_CATEGORIES>;
    sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodArray<z.ZodString>;
    category: z.ZodEnum<typeof WIKI_CATEGORIES>;
    sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
        rel: z.ZodString;
        to: z.ZodString;
        evidence: z.ZodString;
        source: z.ZodOptional<z.ZodString>;
        since: z.ZodOptional<z.ZodString>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    }, "strip", z.ZodTypeAny, {
        to: string;
        evidence: string;
        rel: string;
        source?: string | undefined;
        since?: string | undefined;
        confidence?: "low" | "high" | "medium" | undefined;
    }, {
        to: string;
        evidence: string;
        rel: string;
        source?: string | undefined;
        since?: string | undefined;
        confidence?: "low" | "high" | "medium" | undefined;
    }>, "many">>;
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodArray<z.ZodString>;
    category: z.ZodEnum<typeof WIKI_CATEGORIES>;
    sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
    confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    query: z.ZodString;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    limit: z.ZodOptional<z.ZodNumber>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
    query: z.ZodString;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    limit: z.ZodOptional<z.ZodNumber>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    title: z.ZodString;
    content: z.ZodString;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    page: z.ZodString;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    page: z.ZodOptional<z.ZodString>;
    id: z.ZodOptional<z.ZodString>;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    name: z.ZodString;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | ToolDefinition<{
    action: z.ZodEnum<["correct", "withdraw", "supersede", "merge", "undo"]>;
    page: z.ZodOptional<z.ZodString>;
    title: z.ZodOptional<z.ZodString>;
    content: z.ZodOptional<z.ZodString>;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
    replaces: z.ZodOptional<z.ZodArray<z.ZodString>>;
    other: z.ZodOptional<z.ZodString>;
    target: z.ZodOptional<z.ZodString>;
    expectedRevision: z.ZodOptional<z.ZodNumber>;
    requestId: z.ZodString;
    reason: z.ZodString;
    workingDirectory: z.ZodOptional<z.ZodString>;
}> | {
    schema: {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodOptional<z.ZodString>;
        id: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        name: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    name: string;
    description: string;
    category?: import("../constants/names.js").ToolCategory;
    annotations?: import("./types.js").ToolAnnotations;
    _meta?: import("./types.js").ToolMeta;
    handler: (args: {
        content: string;
        title: string;
        tags: string[];
        category: string;
        aliases?: string[] | undefined;
        workingDirectory?: string | undefined;
        sources?: string[] | undefined;
        relations?: {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }[] | undefined;
        confidence?: "low" | "high" | "medium" | undefined;
        removeSources?: string[] | undefined;
    }) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
} | {
    schema: {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodOptional<z.ZodString>;
        id: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        name: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    name: string;
    description: string;
    category?: import("../constants/names.js").ToolCategory;
    annotations?: import("./types.js").ToolAnnotations;
    _meta?: import("./types.js").ToolMeta;
    handler: (args: {
        query: string;
        mode?: "all" | "any" | "phrase" | undefined;
        workingDirectory?: string | undefined;
        limit?: number | undefined;
        tags?: string[] | undefined;
        category?: string | undefined;
    }) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
} | {
    schema: {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodOptional<z.ZodString>;
        id: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        name: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    name: string;
    description: string;
    category?: import("../constants/names.js").ToolCategory;
    annotations?: import("./types.js").ToolAnnotations;
    _meta?: import("./types.js").ToolMeta;
    handler: (args: {
        page: string;
        workingDirectory?: string | undefined;
    }) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
} | {
    schema: {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodOptional<z.ZodString>;
        id: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        name: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    name: string;
    description: string;
    category?: import("../constants/names.js").ToolCategory;
    annotations?: import("./types.js").ToolAnnotations;
    _meta?: import("./types.js").ToolMeta;
    handler: (args: {
        id?: string | undefined;
        workingDirectory?: string | undefined;
        page?: string | undefined;
    }) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
} | {
    schema: {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodOptional<z.ZodString>;
        id: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        revision: z.ZodOptional<z.ZodNumber>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        name: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    name: string;
    description: string;
    category?: import("../constants/names.js").ToolCategory;
    annotations?: import("./types.js").ToolAnnotations;
    _meta?: import("./types.js").ToolMeta;
    handler: (args: {
        name: string;
        workingDirectory?: string | undefined;
    }) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
} | {
    schema: {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodOptional<z.ZodString>;
        id: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        name: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    name: string;
    description: string;
    category?: import("../constants/names.js").ToolCategory;
    annotations?: import("./types.js").ToolAnnotations;
    _meta?: import("./types.js").ToolMeta;
    handler: (args: {
        content: string;
        title: string;
        tags: string[];
        category: string;
        aliases?: string[] | undefined;
        workingDirectory?: string | undefined;
        sources?: string[] | undefined;
        relations?: {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }[] | undefined;
        confidence?: "low" | "high" | "medium" | undefined;
        removeSources?: string[] | undefined;
    }) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
} | {
    schema: {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodOptional<z.ZodString>;
        id: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        name: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    name: string;
    description: string;
    category?: import("../constants/names.js").ToolCategory;
    annotations?: import("./types.js").ToolAnnotations;
    _meta?: import("./types.js").ToolMeta;
    handler: (args: {
        query: string;
        mode?: "all" | "any" | "phrase" | undefined;
        workingDirectory?: string | undefined;
        limit?: number | undefined;
        tags?: string[] | undefined;
        category?: string | undefined;
    }) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
} | {
    schema: {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodOptional<z.ZodString>;
        id: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        name: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    name: string;
    description: string;
    category?: import("../constants/names.js").ToolCategory;
    annotations?: import("./types.js").ToolAnnotations;
    _meta?: import("./types.js").ToolMeta;
    handler: (args: {
        page: string;
        workingDirectory?: string | undefined;
    }) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
} | {
    schema: {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodOptional<z.ZodString>;
        id: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        name: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    name: string;
    description: string;
    category?: import("../constants/names.js").ToolCategory;
    annotations?: import("./types.js").ToolAnnotations;
    _meta?: import("./types.js").ToolMeta;
    handler: (args: {
        id?: string | undefined;
        workingDirectory?: string | undefined;
        page?: string | undefined;
    }) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
} | {
    schema: {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        relations: z.ZodOptional<z.ZodArray<z.ZodObject<{
            rel: z.ZodString;
            to: z.ZodString;
            evidence: z.ZodString;
            source: z.ZodOptional<z.ZodString>;
            since: z.ZodOptional<z.ZodString>;
            confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        }, "strip", z.ZodTypeAny, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }, {
            to: string;
            evidence: string;
            rel: string;
            source?: string | undefined;
            since?: string | undefined;
            confidence?: "low" | "high" | "medium" | undefined;
        }>, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodArray<z.ZodString>;
        category: z.ZodEnum<typeof WIKI_CATEGORIES>;
        sources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        removeSources: z.ZodOptional<z.ZodArray<z.ZodString>>;
        confidence: z.ZodOptional<z.ZodEnum<["high", "medium", "low"]>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        mode: z.ZodOptional<z.ZodEnum<["any", "all", "phrase"]>>;
        query: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        limit: z.ZodOptional<z.ZodNumber>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        title: z.ZodString;
        content: z.ZodString;
        tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        category: z.ZodOptional<z.ZodEnum<typeof WIKI_CATEGORIES>>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        page: z.ZodOptional<z.ZodString>;
        id: z.ZodOptional<z.ZodString>;
        workingDirectory: z.ZodOptional<z.ZodString>;
    } | {
        includeInactive: z.ZodOptional<z.ZodBoolean>;
        knownAsOf: z.ZodOptional<z.ZodString>;
        asOf: z.ZodOptional<z.ZodString>;
        name: z.ZodString;
        workingDirectory: z.ZodOptional<z.ZodString>;
    };
    name: string;
    description: string;
    category?: import("../constants/names.js").ToolCategory;
    annotations?: import("./types.js").ToolAnnotations;
    _meta?: import("./types.js").ToolMeta;
    handler: (args: {
        name: string;
        workingDirectory?: string | undefined;
    }) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
        isError?: boolean;
    }>;
})[];
export {};
