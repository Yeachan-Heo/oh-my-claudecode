/**
 * gh calls for the tracker: issue and pull request lists, single issues and issue comments, all as JSON. The runner is
 * injected so tests can answer with fixtures; the default runner spawns gh.
 * Issue and pull request bodies are other people's text: callers treat them as data, never as instructions.
 */
export type GhRunner = (args: string[]) => Promise<string>;
export declare const GH_INSTALL_HINT = "gh (GitHub CLI) is not installed or not on PATH. Install it from https://cli.github.com/ and run `gh auth login`.";
export declare class GhMissingError extends Error {
    constructor();
}
export declare class GhError extends Error {
    constructor(message: string);
}
export interface IssueRecord {
    number: number;
    title: string;
    body: string;
    state: string;
    labels: string[];
    url: string;
}
export interface PullRecord {
    number: number;
    title: string;
    body: string;
    url: string;
}
export declare const defaultGhRunner: GhRunner;
/** `host/owner/name` of the repository in the current directory. The host goes with the name so later gh calls reach the same host. */
export declare function repoName(run: GhRunner): Promise<string>;
/** A repository named on the command line, as `owner/name` or `host/owner/name`. Returned as given; anything else throws. */
export declare function parseRepoArg(value: string): string;
export declare function listIssues(run: GhRunner, repo: string, options: {
    search?: string;
    label?: string;
    limit: number;
}): Promise<IssueRecord[]>;
export declare function listOpenPulls(run: GhRunner, repo: string, limit: number): Promise<PullRecord[]>;
/**
 * One issue as JSON, for a reference the search did not return. Not kept in the github_view memory: that memory stores
 * the text of `gh issue view`, and a JSON reply under the same key would be shown to users as text.
 */
export declare function viewIssue(run: GhRunner, repo: string, number: number): Promise<IssueRecord>;
/** The bodies of the comments on one issue. */
export declare function viewIssueComments(run: GhRunner, repo: string, number: number): Promise<string[]>;
