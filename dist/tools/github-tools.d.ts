/**
 * github_view, the tool of the `github` opt-in group: the text of an issue, a pull request or a pull request diff, read
 * with the gh CLI and kept in the view memory (lib/github-view-cache.ts). The gh calls and the review comment lines follow
 * gajae-code (packages/coding-agent/src/tools/gh.ts, MIT). The text is gh's own output, framed as untrusted data because
 * issue and pull request bodies are written by other people.
 */
import { z } from 'zod';
interface ToolResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}
interface GithubToolContext {
    workingDirectory?: string;
}
declare function githubView(args: unknown, context?: GithubToolContext): Promise<ToolResult>;
export declare const githubTools: {
    name: string;
    description: string;
    schema: {
        kind: z.ZodEnum<["issue", "pr", "pr-diff"]>;
        number: z.ZodNumber;
        repo: z.ZodOptional<z.ZodString>;
        comments: z.ZodOptional<z.ZodBoolean>;
        inlineComments: z.ZodOptional<z.ZodBoolean>;
        refresh: z.ZodOptional<z.ZodBoolean>;
    };
    annotations: {
        openWorldHint: boolean;
    };
    handler: typeof githubView;
}[];
export {};
