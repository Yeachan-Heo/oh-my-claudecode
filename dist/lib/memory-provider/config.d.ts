/**
 * Administrator configuration of the external memory provider, named by OMC_MEMORY_EXTERNAL_CONFIG (an absolute path,
 * empty means off). It is read once per process. Any invalid part makes the whole configuration unavailable, so a
 * half-valid file never searches or deletes anything. The credential is never in this file: tokenEnv names the
 * environment variable that holds it, and that name must start with OMC_. The file itself must lie outside the project:
 * project settings can point OMC_MEMORY_EXTERNAL_CONFIG at a file inside the repository, so it is refused after its path
 * is resolved (symlinks and /proc/self/cwd included).
 *
 * Source of the safeguards (bounded file, closed dialect, canonical repository root, endpoint rules): qwen-code
 * (Apache-2.0), docs/design/direct-external-context-auto-recall.md and external-context-mem0-auto-recall.md.
 */
import { z } from 'zod';
/** The closed grammar of the service's wire format. Nothing here is a template or a header choice. */
declare const dialectSchema: z.ZodObject<{
    dialectVersion: z.ZodLiteral<1>;
    id: z.ZodString;
    auth: z.ZodEnum<["authorization-token", "authorization-bearer", "x-api-key"]>;
    search: z.ZodObject<{
        path: z.ZodEffects<z.ZodString, string, string>;
        queryField: z.ZodString;
        userIdLocation: z.ZodEnum<["json", "json.filters"]>;
        userIdField: z.ZodString;
        limitField: z.ZodString;
        collection: z.ZodEnum<["results", "root"]>;
    }, "strict", z.ZodTypeAny, {
        path: string;
        queryField: string;
        userIdLocation: "json" | "json.filters";
        userIdField: string;
        limitField: string;
        collection: "root" | "results";
    }, {
        path: string;
        queryField: string;
        userIdLocation: "json" | "json.filters";
        userIdField: string;
        limitField: string;
        collection: "root" | "results";
    }>;
    record: z.ZodObject<{
        pathPrefix: z.ZodEffects<z.ZodEffects<z.ZodString, string, string>, string, string>;
        pathSuffix: z.ZodEnum<["", "/"]>;
        idField: z.ZodEnum<["id", "memory_id"]>;
        contentField: z.ZodEnum<["memory", "content", "text"]>;
        userIdField: z.ZodEnum<["user_id", "userId"]>;
        notFound: z.ZodLiteral<"http-404">;
    }, "strict", z.ZodTypeAny, {
        userIdField: "user_id" | "userId";
        pathPrefix: string;
        pathSuffix: "" | "/";
        idField: "id" | "memory_id";
        contentField: "memory" | "text" | "content";
        notFound: "http-404";
    }, {
        userIdField: "user_id" | "userId";
        pathPrefix: string;
        pathSuffix: "" | "/";
        idField: "id" | "memory_id";
        contentField: "memory" | "text" | "content";
        notFound: "http-404";
    }>;
}, "strict", z.ZodTypeAny, {
    search: {
        path: string;
        queryField: string;
        userIdLocation: "json" | "json.filters";
        userIdField: string;
        limitField: string;
        collection: "root" | "results";
    };
    record: {
        userIdField: "user_id" | "userId";
        pathPrefix: string;
        pathSuffix: "" | "/";
        idField: "id" | "memory_id";
        contentField: "memory" | "text" | "content";
        notFound: "http-404";
    };
    id: string;
    dialectVersion: 1;
    auth: "authorization-token" | "authorization-bearer" | "x-api-key";
}, {
    search: {
        path: string;
        queryField: string;
        userIdLocation: "json" | "json.filters";
        userIdField: string;
        limitField: string;
        collection: "root" | "results";
    };
    record: {
        userIdField: "user_id" | "userId";
        pathPrefix: string;
        pathSuffix: "" | "/";
        idField: "id" | "memory_id";
        contentField: "memory" | "text" | "content";
        notFound: "http-404";
    };
    id: string;
    dialectVersion: 1;
    auth: "authorization-token" | "authorization-bearer" | "x-api-key";
}>;
export type Dialect = z.infer<typeof dialectSchema>;
export interface ProviderConfig {
    /** Informational only: the behaviour comes from the dialect, never from this value. */
    type: 'mem0' | 'http';
    /** Origin of the service (scheme, host, port). Paths come from the dialect. */
    baseUrl: string;
    tokenEnv: string;
    dialect: Dialect;
    scopeUserId: string;
    /** Automatic recall in the prompt hook, or null when only the on-demand tools exist. */
    autoRecall: {
        repositoryRoot: string;
        timeoutMs: number;
    } | null;
    /** The explicit get and forget tools, or null when they are not configured. */
    delete: {
        enabled: boolean;
        timeoutMs: number;
    } | null;
}
/**
 * The project of a working directory: the nearest directory above it, from its real path, that holds a .git entry, or
 * the directory itself when there is none. A submodule's .git file does not end the project: the superproject above it
 * does, so the superproject's configuration lies inside the project. The filesystem is read, not git: GIT_* variables
 * from project settings (GIT_WORK_TREE) would move the root to a subdirectory, so the file of a repository would pass
 * as outside it.
 */
export declare function projectRootOf(cwd: string): string;
/** The configuration of mem0 or http, or null when it is off, invalid, or names claude-mem. */
export declare function loadProviderConfig(env?: NodeJS.ProcessEnv, projectRoot?: string): ProviderConfig | null;
/** The claude-mem provider: its context endpoint, the project slug of the repository, and the recall scope. */
export interface ClaudeMemConfig {
    /** Origin of the service (scheme, host, port). */
    baseUrl: string;
    tokenEnv: string;
    /** The `project` parameter: the name of the repository root, reduced to safe characters. */
    project: string;
    repositoryRoot: string;
    timeoutMs: number;
}
/** The claude-mem configuration with automatic recall, or null when it is off, invalid, or names another provider. */
export declare function loadClaudeMemConfig(env?: NodeJS.ProcessEnv, projectRoot?: string): ClaudeMemConfig | null;
/**
 * Whether cwd is the repository root or below it. Both sides are resolved with realpath first; a textual prefix is
 * never enough (`/repo-other` is not inside `/repo`).
 */
export declare function isInsideRepository(repositoryRoot: string, cwd: string): boolean;
export {};
