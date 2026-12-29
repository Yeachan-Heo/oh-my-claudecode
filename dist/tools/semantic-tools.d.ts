/**
 * MCP tool `semantic_search`: finds the project code that matches a question in words, from the semantic index
 * (src/features/semantic-index). Registered only when OMC_SEMANTIC_INDEX=1 is set when the server starts. Read-only: it
 * reads the index and sends the query to the embedding provider; it never builds the index (omc index build does).
 */
import { z } from 'zod';
interface SemanticResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}
declare function semanticHandler(args: unknown): Promise<SemanticResult>;
export declare const semanticSearchTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
    };
    schema: {
        query: z.ZodString;
        limit: z.ZodOptional<z.ZodNumber>;
        path: z.ZodOptional<z.ZodString>;
    };
    handler: typeof semanticHandler;
};
export {};
