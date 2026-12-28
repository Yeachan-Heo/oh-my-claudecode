/**
 * Read-only GitHub route through `gh api` (GET only).
 * Every call passes `-X GET` explicitly, so a field flag never turns a read into a POST.
 */
export declare const GH_TIMEOUT_MS = 30000;
export declare class GhError extends Error {
    readonly missing: boolean;
    constructor(message: string, missing: boolean);
}
/** Runs `gh api --hostname github.com -X GET <args>` and returns the parsed JSON body. A missing `gh` binary is reported with `missing` set. */
export declare function ghApiGet(args: string[], env: NodeJS.ProcessEnv): Promise<unknown>;
export interface IssueRef {
    owner: string;
    repo: string;
    number: number;
    /** `pull` for a /pull/<n> URL. repliesSince also reads a pull request named by an /issues/<n> URL. */
    kind: 'issue' | 'pull';
}
/** The issue or pull request named by an https://github.com/<owner>/<repo>/(issues|pull)/<n> URL, or null. */
export declare function parseGithubIssueUrl(url: string): IssueRef | null;
export interface IssueMetadata {
    kind: 'issue' | 'pull_request';
    number: number;
    title: string;
    state: string;
    comments: number;
    updated_at: string;
    html_url: string;
    author: string | null;
}
/** Title, state, counts and times of an issue or pull request. The body is not read. */
export declare function issueMetadata(ref: IssueRef, env: NodeJS.ProcessEnv): Promise<IssueMetadata>;
/**
 * Refuses a repository that is private or whose visibility is unknown: the public probe and the reply monitor read public repositories
 * only, as their names and the source map say.
 */
export declare function assertPublicRepo(ref: IssueRef, env: NodeJS.ProcessEnv): Promise<void>;
/**
 * One item of a reply stream. `at` is when the item became visible: its creation time, or for a review and for a review comment the
 * submission time of its review. Bodies are not kept.
 */
export interface ReplyItem {
    kind: 'issue_comment' | 'review_comment' | 'review';
    id: number;
    url: string;
    author: string | null;
    at: string;
}
/** The key of one reply item: its kind and id. */
export declare function replyKey(item: Pick<ReplyItem, 'kind' | 'id'>): string;
/**
 * The reply stream after `since`: the issue comments and, for a pull request, its reviews and review comments. An item whose visible
 * time (see ReplyItem) is after `since` is returned, and so is one at the same second as `since` unless its key is in `seenAtSince` (the
 * items the last run already reported at that second). An item visible after `boundary` is left for the next poll: a later list in this
 * poll may see a newer item and must not let the cursor skip an item an earlier list did not see. Each item is returned once, ordered by
 * its visible time. Only GET calls are made.
 */
export declare function repliesSince(ref: IssueRef, since: string, env: NodeJS.ProcessEnv, seenAtSince?: ReadonlySet<string>, boundary?: string): Promise<ReplyItem[]>;
export interface RepoSearchItem {
    full_name: string;
    html_url: string;
    stargazers_count: number;
    description: string | null;
}
/** The first page of public repository search results for a query. Private and internal repositories are left out. */
export declare function searchRepositories(query: string, env: NodeJS.ProcessEnv): Promise<RepoSearchItem[]>;
