/**
 * gitlab_view and gitlab_write, the tools of the `gitlab` opt-in group: merge requests, issues, files and pipelines
 * through the glab CLI. The text is GitLab's own, framed as untrusted data because merge request and issue text is
 * written by other people.
 */
import { z } from 'zod';
import { type Clock } from './gitlab/view.js';
interface ToolResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}
export declare function gitlabView(args: unknown, clock?: Clock): Promise<ToolResult>;
export declare function gitlabWrite(args: unknown): Promise<ToolResult>;
export declare const gitlabTools: ({
    name: string;
    description: string;
    schema: {
        op: z.ZodEnum<["mr", "mr_diff", "issue", "repo", "file", "mr_discussions", "pipeline_list", "pipeline_view", "pipeline_watch", "job_log", "search_mrs", "search_issues", "search_code", "search_commits", "search_projects"]>;
        project: z.ZodOptional<z.ZodString>;
        host: z.ZodOptional<z.ZodString>;
        iid: z.ZodOptional<z.ZodNumber>;
        pipeline_id: z.ZodOptional<z.ZodNumber>;
        job_id: z.ZodOptional<z.ZodNumber>;
        ref: z.ZodOptional<z.ZodString>;
        path: z.ZodOptional<z.ZodString>;
        query: z.ZodOptional<z.ZodString>;
        timeout_s: z.ZodOptional<z.ZodNumber>;
        include_system: z.ZodOptional<z.ZodBoolean>;
        refresh: z.ZodOptional<z.ZodBoolean>;
    };
    annotations: {
        readOnlyHint: boolean;
        openWorldHint: boolean;
        destructiveHint?: undefined;
    };
    handler: (args: unknown) => Promise<ToolResult>;
} | {
    name: string;
    description: string;
    schema: {
        op: z.ZodEnum<["mr_create", "mr_update", "mr_note", "mr_discussion_resolve", "job_retry", "ci_lint", "mr_checkout", "mr_push"]>;
        project: z.ZodOptional<z.ZodString>;
        host: z.ZodOptional<z.ZodString>;
        iid: z.ZodOptional<z.ZodNumber>;
        title: z.ZodOptional<z.ZodString>;
        body: z.ZodOptional<z.ZodString>;
        source_branch: z.ZodOptional<z.ZodString>;
        target_branch: z.ZodOptional<z.ZodString>;
        draft: z.ZodOptional<z.ZodBoolean>;
        discussion_id: z.ZodOptional<z.ZodString>;
        path: z.ZodOptional<z.ZodString>;
        line: z.ZodOptional<z.ZodNumber>;
        old_line: z.ZodOptional<z.ZodNumber>;
        internal: z.ZodOptional<z.ZodBoolean>;
        resolved: z.ZodOptional<z.ZodBoolean>;
        job_id: z.ZodOptional<z.ZodNumber>;
    };
    annotations: {
        destructiveHint: boolean;
        openWorldHint: boolean;
        readOnlyHint?: undefined;
    };
    handler: (args: unknown) => Promise<ToolResult>;
})[];
export {};
