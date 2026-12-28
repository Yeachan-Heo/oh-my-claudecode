/**
 * The write operations of gitlab_write: merge requests, their notes and discussions, jobs, the CI lint, and the worktrees
 * of merge requests. Bodies go to glab on stdin, never into an argument list. Merge request creation passes --push=false
 * and --yes, as the GitLab tool documented in oh-my-pi does (docs/tools/gitlab.md, MIT); the code is written here.
 */
import { type GitlabTarget } from './glab.js';
export declare const WRITE_OPS: readonly ["mr_create", "mr_update", "mr_note", "mr_discussion_resolve", "job_retry", "ci_lint", "mr_checkout", "mr_push"];
export type WriteOp = (typeof WRITE_OPS)[number];
export interface WriteInput {
    iid?: number;
    title?: string;
    body?: string;
    source_branch?: string;
    target_branch?: string;
    draft?: boolean;
    discussion_id?: string;
    path?: string;
    line?: number;
    old_line?: number;
    internal?: boolean;
    resolved?: boolean;
    job_id?: number;
}
/** The text of one write operation. */
export declare function writeText(op: WriteOp, target: GitlabTarget, input: WriteInput): Promise<string>;
