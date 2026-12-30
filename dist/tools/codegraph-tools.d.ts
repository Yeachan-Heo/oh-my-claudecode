/**
 * MCP tool `codegraph`: questions about the project's code graph, answered by the local CodeGraph CLI
 * (https://github.com/colbymchenry/codegraph). Read-only: the tool runs the query commands of the CLI, never indexes and
 * never edits files. Opt-in group `codegraph` (OMC_ENABLE_TOOLS). Ported from gajae-code docs/codegraph-custom-tool.md (MIT).
 */
import { z } from 'zod';
interface CodegraphResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}
/** Kills the children of running queries; the standalone MCP server calls this on shutdown. */
export declare function killActiveCodegraphChildren(platform?: NodeJS.Platform): void;
export interface CodegraphRun {
    code: number;
    stdout: string;
    stderr: string;
}
/** The CLI executable: OMC_CODEGRAPH_BIN when it is set (an absolute path to a file), otherwise `codegraph` from PATH. */
export declare function codegraphExecutable(): string;
/**
 * Runs the CLI without a shell and resolves with its exit code and output. Rejects when it cannot be started (for
 * example ENOENT), when the hard deadline `timeoutMs` passes (the CLI is killed with SIGKILL), or when its output is too
 * large.
 */
export declare function runCodegraphCli(file: string, args: string[], cwd: string, timeoutMs?: number): Promise<CodegraphRun>;
export declare const codegraphTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
    };
    schema: {
        op: z.ZodEnum<["explore", "search", "callers", "callees", "impact", "status"]>;
        target: z.ZodOptional<z.ZodString>;
        limit: z.ZodOptional<z.ZodNumber>;
        maxFiles: z.ZodOptional<z.ZodNumber>;
    };
    handler: (args: unknown) => Promise<CodegraphResult>;
};
/** The same tool with its project root bound to an SDK session's working directory. */
export declare function bindCodegraphTool(projectRoot: string): {
    handler: (args: unknown) => Promise<CodegraphResult>;
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
    };
    schema: {
        op: z.ZodEnum<["explore", "search", "callers", "callees", "impact", "status"]>;
        target: z.ZodOptional<z.ZodString>;
        limit: z.ZodOptional<z.ZodNumber>;
        maxFiles: z.ZodOptional<z.ZodNumber>;
    };
};
export {};
