/**
 * The read operations of gitlab_view: merge requests, their diffs and discussions, issues, the project, files at a ref,
 * pipelines with a watch that waits for them, job traces, and search. Each one returns plain text built from the GitLab
 * API reply; the caller caps and frames it.
 */
import { type GitlabTarget } from './glab.js';
export type ViewOp = 'mr' | 'mr_diff' | 'issue' | 'repo' | 'file' | 'mr_discussions' | 'pipeline_list' | 'pipeline_view' | 'pipeline_watch' | 'job_log' | 'search_mrs' | 'search_issues' | 'search_code' | 'search_commits' | 'search_projects';
export interface ViewInput {
    iid?: number;
    path?: string;
    ref?: string;
    pipeline_id?: number;
    job_id?: number;
    query?: string;
    timeout_s?: number;
    include_system?: boolean;
}
/** The time the watch reads and waits on; the tests put a fake one in place. */
export interface Clock {
    now(): number;
    sleep(ms: number): Promise<void>;
}
export declare const SYSTEM_CLOCK: Clock;
/** pipeline_watch waits this long when timeout_s is not given, then answers with done:false if the pipeline runs on. */
export declare const DEFAULT_WATCH_SEC = 100;
/** The most bytes of a job log answer, the frame included. */
export declare const JOB_LOG_MAX_BYTES: number;
export declare function fetchMergeRequest(target: GitlabTarget, iid: number): Promise<string>;
/** The changes of a merge request. A file that GitLab leaves out (too large, or collapsed) is named without its text. */
export declare function fetchMergeRequestDiff(target: GitlabTarget, iid: number): Promise<string>;
/** The discussions of a merge request. System notes (changes made by GitLab) are left out unless asked for. */
export declare function fetchMergeRequestDiscussions(target: GitlabTarget, iid: number, includeSystem: boolean): Promise<string>;
export declare function fetchIssue(target: GitlabTarget, iid: number): Promise<string>;
export declare function fetchProject(target: GitlabTarget): Promise<string>;
/** A file at a ref (HEAD by default). GitLab returns the content base64-encoded. */
export declare function fetchFile(target: GitlabTarget, path: string, ref: string): Promise<string>;
export declare function fetchPipelineList(target: GitlabTarget): Promise<string>;
export declare function fetchPipelineView(target: GitlabTarget, input: ViewInput): Promise<string>;
/**
 * Waits for the pipeline until it is done or the timeout passes. The answer starts with `done:true` or `done:false`;
 * with done:false the pipeline still runs at the timeout, and the caller may watch it again.
 */
export declare function watchPipeline(target: GitlabTarget, input: ViewInput, clock: Clock): Promise<string>;
/**
 * The end of a job trace, redacted. The whole trace is kept in a file, whose path is the first line of the answer; the
 * answer itself stays within JOB_LOG_MAX_BYTES with the frame the caller adds.
 */
export declare function fetchJobLog(target: GitlabTarget, jobId: number): Promise<string>;
declare const SEARCH_SCOPES: {
    readonly search_mrs: "merge_requests";
    readonly search_issues: "issues";
    readonly search_code: "blobs";
    readonly search_commits: "commits";
};
/** A search over the project (the merge requests, issues, code or commits of it) or, for search_projects, over all projects. */
export declare function fetchSearch(op: keyof typeof SEARCH_SCOPES | 'search_projects', target: GitlabTarget, query: string): Promise<string>;
/** The text of one read operation. The operations that need a number, a path or a query refuse a request without it. */
export declare function viewText(op: ViewOp, target: GitlabTarget, input: ViewInput, clock?: Clock): Promise<string>;
export {};
