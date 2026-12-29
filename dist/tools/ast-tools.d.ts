/**
 * AST Tools using ast-grep
 *
 * Provides AST-aware code search and transformation:
 * - Pattern matching with meta-variables ($VAR, $$$)
 * - Code replacement while preserving structure
 * - Support for 25+ programming languages
 */
import { z } from "zod";
export { enclosingSymbols } from "../features/enclosing-symbol/index.js";
export { codegraphExecutable, runCodegraphCli } from "./codegraph-tools.js";
export declare const AST_GREP_RECOVERY_GUIDANCE: string;
export declare function getSgModule(): Promise<typeof import("@ast-grep/napi") | null>;
/**
 * Validate that a tool path is within the project root boundary.
 * Only enforced when OMC_RESTRICT_TOOL_PATHS=true.
 *
 * @param inputPath - The path parameter from tool invocation
 * @returns The resolved absolute path
 * @throws Error if path is outside project root when restriction is enabled
 */
export declare function validateToolPath(inputPath: string): string;
/**
 * Convert lowercase language string to ast-grep Lang enum value
 * This provides type-safe language conversion without using 'as any'
 */
export declare function toLangEnum(sg: typeof import("@ast-grep/napi"), language: string): import("@ast-grep/napi").Lang;
/** Wall-clock budget for listing and searching the files of one ast tool call, in milliseconds. */
export declare const AST_GREP_TIME_BUDGET_MS = 20000;
export interface AstToolRunOptions {
    /** Wall-clock budget in milliseconds; defaults to AST_GREP_TIME_BUDGET_MS. */
    timeBudgetMs?: number;
    /** Clock in milliseconds since the epoch; defaults to Date.now. */
    now?: () => number;
}
export declare function preProcessAstPattern(language: string, pattern: string): string;
/**
 * Reject patterns that @ast-grep/napi would abort on before calling findAll().
 * A pattern with one top-level node and no parse error goes straight to findAll(). Any other pattern is
 * checked once per language in a child process and rejected unless that process exits cleanly.
 */
export declare function assertValidAstPattern(sg: typeof import("@ast-grep/napi"), lang: import("@ast-grep/napi").Lang, language: string, pattern: string): void;
export interface AstToolDefinition<T extends z.ZodRawShape> {
    name: string;
    description: string;
    schema: T;
    handler: (args: z.infer<z.ZodObject<T>>, options?: AstToolRunOptions) => Promise<{
        content: Array<{
            type: "text";
            text: string;
        }>;
    }>;
}
/**
 * Supported languages for AST analysis
 * Maps to ast-grep language identifiers
 */
export declare const SUPPORTED_LANGUAGES: [string, ...string[]];
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];
/**
 * Map file extensions to ast-grep language identifiers
 */
export declare const EXT_TO_LANG: Record<string, string>;
export interface FilesForLanguageResult {
    /** The files found for the language, in walk order. */
    files: string[];
    /** True when the walk stopped at its limit before visiting every directory entry. */
    truncated: boolean;
}
/** A bound on a directory walk: it stops at the deadline (ms since the epoch) or after maxEntries entries. `seen` counts across calls that share the object. */
export interface WalkLimit {
    deadline: number;
    maxEntries: number;
    seen: number;
    /** Clock in milliseconds since the epoch; defaults to Date.now. */
    now?: () => number;
    /** Set when the walk stopped at the limit, so the listing is incomplete. */
    stopped?: boolean;
}
/**
 * Get files matching the language in a directory, bounded by `limit` (a deadline or entry count).
 */
export declare function getFilesForLanguage(dirPath: string, language: string, limit?: WalkLimit): FilesForLanguageResult;
/**
 * Get the files matching each language in a directory, in one walk. `limit` counts every entry
 * once, so the languages share it; when it stops the walk, `limit.stopped` is set and the listing is incomplete.
 */
export declare function getFilesForLanguages(dirPath: string, languages: readonly string[], limit?: WalkLimit): Map<string, string[]>;
/**
 * AST Grep Search Tool - Find code patterns using AST matching
 */
export declare const astGrepSearchTool: AstToolDefinition<{
    pattern: z.ZodString;
    language: z.ZodEnum<[string, ...string[]]>;
    path: z.ZodOptional<z.ZodString>;
    context: z.ZodOptional<z.ZodNumber>;
    maxResults: z.ZodOptional<z.ZodNumber>;
}>;
/**
 * AST Grep Replace Tool - Replace code patterns using AST matching
 */
export declare const astGrepReplaceTool: AstToolDefinition<{
    pattern: z.ZodString;
    replacement: z.ZodString;
    language: z.ZodEnum<[string, ...string[]]>;
    path: z.ZodOptional<z.ZodString>;
    dryRun: z.ZodOptional<z.ZodBoolean>;
}>;
/**
 * Get all AST tool definitions
 */
export declare const astTools: (AstToolDefinition<{
    pattern: z.ZodString;
    language: z.ZodEnum<[string, ...string[]]>;
    path: z.ZodOptional<z.ZodString>;
    context: z.ZodOptional<z.ZodNumber>;
    maxResults: z.ZodOptional<z.ZodNumber>;
}> | AstToolDefinition<{
    pattern: z.ZodString;
    replacement: z.ZodString;
    language: z.ZodEnum<[string, ...string[]]>;
    path: z.ZodOptional<z.ZodString>;
    dryRun: z.ZodOptional<z.ZodBoolean>;
}>)[];
