/** A lease counts as held while its holder is alive and refreshed within this window. */
export declare const LEASE_TTL_MS = 30000;
/** How often the holder refreshes its lease. */
export declare const LEASE_REFRESH_MS = 10000;
/** Who is asking for a lease. Tests inject the clock and the liveness check. */
export interface LeaseOwner {
    readonly pid: number;
    now(): number;
    isAlive(pid: number): boolean;
}
export declare const processLeaseOwner: LeaseOwner;
export declare function processIsAlive(pid: number): boolean;
/**
 * True when the lease file cannot be renamed because the OS refuses it, as Windows does for a file another process has
 * open. The lease file is then left as it was, so the caller can try again later.
 */
export declare function isRefusedRename(error: unknown): boolean;
/**
 * Takes the lease at `path` unless a live holder has it. A stale or unreadable lease is replaced.
 * The file is created with a hard link from a staged file, so no reader sees a partly written lease.
 */
export declare function acquireLease(path: string, owner: LeaseOwner): boolean;
/**
 * Moves the refresh time forward. Returns false when the lease is no longer held by `owner`. Throws when the rename of the
 * lease file is refused (see isRefusedRename); the lease file is then unchanged.
 */
export declare function refreshLease(path: string, owner: LeaseOwner): boolean;
export declare function releaseLease(path: string, owner: LeaseOwner): void;
/** True when `owner` holds the lease at `path`, whatever its refresh time. */
export declare function holdsLease(path: string, owner: LeaseOwner): boolean;
/**
 * Refreshes the lease every LEASE_REFRESH_MS (unref) until the returned function is called, so an operation longer than
 * LEASE_TTL_MS keeps the lease. A failed refresh is retried by the next tick.
 */
export declare function startLeaseKeepAlive(path: string, owner: LeaseOwner): () => void;
