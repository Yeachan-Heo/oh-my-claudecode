/**
 * github_publish (the `github-write` opt-in group) and github_identity_status (the `github` group, read only). They act as the
 * configured githubIdentity profile (github-identity/profile.ts) on the repository of the working directory's `origin`
 * remote; the input has no repository field. Two actions check that the head commit is the one the caller expects, so a
 * push made after the agent read the pull request is not merged over: merge (gh is also told to match the head) and
 * add_assignee (a best-effort check: a push between the check and the write is not caught). edit, ready, close and
 * request_review on a pull request have no head check.
 */
import { z } from 'zod';
interface ToolResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}
/** The session's working directory, bound to the tool server; the repository is read from it, not from the server's cwd. */
interface GithubToolContext {
    workingDirectory?: string;
}
declare function githubPublish(args: unknown, context?: GithubToolContext): Promise<ToolResult>;
declare function githubIdentityStatus(_args: unknown, context?: GithubToolContext): Promise<ToolResult>;
export declare const githubPublishTools: ({
    name: string;
    description: string;
    schema: {
        action: z.ZodEnum<["create_issue", "create_comment", "add_assignee", "edit", "ready", "merge", "close", "request_review", "inspect_pr"]>;
        issueNumber: z.ZodOptional<z.ZodNumber>;
        prNumber: z.ZodOptional<z.ZodNumber>;
        number: z.ZodOptional<z.ZodNumber>;
        kind: z.ZodOptional<z.ZodEnum<["issue", "pr"]>>;
        title: z.ZodOptional<z.ZodString>;
        body: z.ZodOptional<z.ZodString>;
        expectedHeadCommit: z.ZodOptional<z.ZodString>;
        assignees: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        reviewers: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        method: z.ZodOptional<z.ZodEnum<["merge", "squash", "rebase"]>>;
    };
    annotations: {
        destructiveHint: boolean;
        openWorldHint: boolean;
        readOnlyHint?: undefined;
    };
    handler: typeof githubPublish;
} | {
    name: string;
    description: string;
    schema: {};
    annotations: {
        readOnlyHint: boolean;
        openWorldHint: boolean;
        destructiveHint?: undefined;
    };
    handler: typeof githubIdentityStatus;
})[];
export {};
