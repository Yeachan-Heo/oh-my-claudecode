/**
 * Memory of the github_view results: one JSON file per view, in the plugin data directory (outside a plugin, in the OMC
 * state directory). The file name is a hash of the credential fingerprint, the repository, the kind, the number and the
 * comments flag, so neither a token nor the gh hosts file is ever written. Ported from the view cache of gajae-code
 * (packages/coding-agent/src/tools/github-cache.ts, MIT): the TTL rules, the single background refresh per view and the
 * freshness notes follow it. The store is JSON files, not SQLite, because the plugin may run without better-sqlite3.
 */
import { credentialAuthKey, normalizeGhHost, type ViewCredential } from './github-view-auth.js';
export { credentialAuthKey, normalizeGhHost };
export type { ViewCredential };
export type ViewKind = 'issue' | 'pr' | 'pr-diff';
export type ViewStatus = 'fresh' | 'stale' | 'miss' | 'disabled';
export interface ViewRequest {
    repo: string;
    kind: ViewKind;
    number: number;
    comments: boolean;
    /** Whether a pr with comments also fetches its inline review comments. Default true. */
    inlineComments?: boolean;
    refresh: boolean;
    /** Session working directory used to resolve relative gh configuration paths. Default process.cwd(). */
    workingDirectory?: string;
    /**
     * The view-cache key and gh credential of this read, for a read that is not made with the caller's login (a GitHub
     * identity profile). Default: the caller's gh login. undefined as a result turns the view cache off for the read.
     */
    resolveAuth?: () => Promise<{
        key: string;
        credential?: ViewCredential;
    } | undefined>;
    /** Fetches the view text from gh with the fingerprinted credential, or ambient auth when the cache is disabled. */
    fetchView: (credential?: ViewCredential) => Promise<string>;
}
export interface ViewResult {
    text: string;
    status: ViewStatus;
    fetchedAt: number;
}
/** The file that holds one view: a hash of `authKey|owner/name|kind|number|comments|inlineComments`. */
export declare function viewFileName(authKey: string, repo: string, kind: ViewKind, number: number, comments: boolean, inlineComments?: boolean): string;
/** The first line of a view: how old the text is. Shown outside the untrusted frame. */
export declare function formatFreshnessNote(status: ViewStatus, fetchedAt: number, now?: number): string;
/**
 * The view of the request: from memory when a stored view is within the soft TTL; a stored view past the soft TTL but
 * within the hard TTL is returned at once and refreshed in the background; otherwise it is fetched now. Nothing is read
 * from memory when `refresh` is set. A failed fetch rejects, and nothing is stored.
 */
export declare function getGithubView(request: ViewRequest): Promise<ViewResult>;
