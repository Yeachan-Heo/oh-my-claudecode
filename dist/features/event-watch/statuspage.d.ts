import type { WatchEmit } from './git.js';
/** Public status page of GitHub, Statuspage API v2. No token is needed. */
export declare const GITHUB_STATUS_URL = "https://www.githubstatus.com/api/v2/components.json";
export declare const GITHUB_STATUS_POLL_MS: number;
export interface StatusState {
    /** Last observed status of the Actions component; null before the first read. */
    status: string | null;
}
export declare function createStatusState(): StatusState;
/** The status and update time of the GitHub Actions component now. */
export declare function readActionsStatus(fetchFn?: typeof fetch): Promise<{
    status: string;
    updatedAt: string;
}>;
/**
 * One read of the status page. The first read is a baseline; a later change of
 * the Actions status is reported as github-status.
 */
export declare function observeGithubStatus(state: StatusState, emit: WatchEmit, fetchFn?: typeof fetch): Promise<void>;
