/** Environment switch that enables `omc pr` and `omc session search --pr`. Default off. */
export declare const SESSION_PR_SWITCH = "OMC_SESSION_PR";
export interface PullRequestBinding {
    /** `host/owner/repo`, lower-cased. A number is unique only within its repository, so the pair identifies the pull request. */
    repository: string;
    number: number;
    url: string;
    state: string;
    boundAt: string;
}
export interface SessionPullRequestEntry {
    sessionId: string;
    binding: PullRequestBinding;
}
export declare function requireSessionPrSwitch(): void;
/** Session id from `--session`, else the first non-empty launch session id variable. */
export declare function resolveSessionId(explicit?: string): string | undefined;
export declare function readPullRequestBindings(directory: string, sessionId: string): PullRequestBinding[];
export declare function writePullRequestBindings(directory: string, sessionId: string, bindings: PullRequestBinding[]): void;
/** Bindings of one session, or of every session, optionally narrowed to one pull request number. */
export declare function listPullRequestBindings(options: {
    directory: string;
    sessionId?: string;
    prNumber?: number;
}): SessionPullRequestEntry[];
