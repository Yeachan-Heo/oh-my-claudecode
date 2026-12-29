/**
 * Memory of the view results of gitlab_view: one JSON file per view, in the plugin data directory
 * (outside a plugin, in the OMC state directory). The file name is a hash of the credential fingerprint of the caller,
 * the provider, the target, the kind, the number and the comments flag, so neither a token nor a config file is ever
 * written. Ported from the view cache of gajae-code (packages/coding-agent/src/tools/github-cache.ts, MIT): the TTL
 * rules, the single background refresh per view and the freshness notes follow it. The store is JSON files, not SQLite,
 * because the plugin may run without better-sqlite3.
 */
export type ViewProvider = 'gitlab';
export type ViewStatus = 'fresh' | 'stale' | 'miss' | 'disabled';
export interface ViewRequest {
    /** The fingerprint of the caller's credentials (credentialFingerprint); undefined when there are none, and then nothing is stored. */
    authKey: string | undefined;
    provider: ViewProvider;
    /** What the view is of: a host and a project. */
    target: string;
    /** The kind of view, for example issue, pr or mr. */
    kind: string;
    number: number;
    comments: boolean;
    refresh: boolean;
    /** Fetches the view text. Rejects when the CLI fails. */
    fetchView: () => Promise<string>;
}
export interface ViewResult {
    text: string;
    status: ViewStatus;
    fetchedAt: number;
}
/**
 * Fingerprint of the credentials in use, or undefined when there are none. The caller lists the parts (the host, the
 * token values, the config files); the fingerprint hashes them, so a stored view is handed out only to the same
 * credentials. The account is not asked: that call would cost a round trip on every read from memory.
 */
export declare function credentialFingerprint(parts: string[] | undefined): string | undefined;
/** The file that holds one view: a hash of the fingerprint, the provider, the target, the kind, the number and the comments flag. */
export declare function viewFileName(authKey: string, request: Omit<ViewRequest, 'authKey' | 'fetchView' | 'refresh'>): string;
export interface DropRequest {
    authKey: string | undefined;
    provider: ViewProvider;
    /** The host and project that the views are of. */
    target: string;
    number: number;
    /** The kinds of view to drop, for example mr, mr_diff and issue. */
    kinds: string[];
}
/** Drops the stored views of one number under the caller's credentials, so the next read is fetched again. */
export declare function dropStoredViews(request: DropRequest): void;
/** The first line of a view: how old the text is. Shown outside the untrusted frame. */
export declare function formatFreshnessNote(status: ViewStatus, fetchedAt: number, now?: number): string;
/**
 * The view of the request: from memory when a stored view is within the soft TTL; a stored view past the soft TTL but
 * within the hard TTL is returned at once and refreshed in the background; otherwise it is fetched now. Nothing is read
 * from memory when `refresh` is set. A failed fetch rejects, and nothing is stored.
 */
export declare function getView(request: ViewRequest): Promise<ViewResult>;
