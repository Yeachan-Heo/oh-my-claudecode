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
export interface AstToolDefinition<T extends z.ZodRawShape> {
    name: string;
    description: string;
    schema: T;
    handler: (args: z.infer<z.ZodObject<T>>) => Promise<{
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
/** A bound on a directory walk: it stops at the deadline (ms since the epoch) or after maxEntries entries. `seen` counts across calls that share the object. */
export interface WalkLimit {
    deadline: number;
    maxEntries: number;
    seen: number;
    /** Set when the walk stopped at the limit, so the listing is incomplete. */
    stopped?: boolean;
}
/**
 * Get files matching the language in a directory
 */
export declare function getFilesForLanguage(dirPath: string, language: string, maxFiles?: number, limit?: WalkLimit): string[];
/**
 * Get the files matching each language in a directory, in one walk. `maxFiles` caps each language. `limit` counts every entry
 * once, so the languages share it; when it stops the walk, `limit.stopped` is set and the listing is incomplete.
 */
export declare function getFilesForLanguages(dirPath: string, languages: readonly string[], maxFiles?: number, limit?: WalkLimit): Map<string, string[]>;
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
