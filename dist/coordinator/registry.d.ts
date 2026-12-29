/**
 * The session registry: every session this coordinator started or registered. One file shared by all coordinator
 * processes (two controllers are two server processes), so every read-modify-write runs under one lock and ends with
 * an atomic replace.
 */
export interface RegistryEntry {
    /** The registry key: a random key of a started session, or the session_id of a registered one. */
    key: string;
    /** The short id from the `backgrounded · <id>` line (or the host id of a registered session). */
    id: string | null;
    /** The full session id: from `claude agents --json`, or from the first row of the event log. */
    sessionId: string | null;
    /** The --settings file the session was started with; a resume reuses it. */
    settingsPath: string | null;
    cwd: string;
    /** The idempotency key the caller gave to start_session, if any. */
    idempotencyKey: string | null;
    name: string;
    /** The model profile the session was started with, if any. */
    profile: string | null;
    /** True for a session added with register_session (no gates). */
    registered: boolean;
    /** True once a prompt was answered by a copy of the session under a new id. */
    forked: boolean;
    createdAt: string;
    updatedAt: string;
}
export declare function readRegistry(): RegistryEntry[];
/**
 * Runs fn on the registry under the registry lock and writes the result back atomically. fn returns the new list and a value.
 * A writer waits up to REGISTRY_LOCK_WAIT_MS for the lock; a lock still held after that is registry_busy.
 */
export declare function updateRegistry<T>(fn: (entries: RegistryEntry[]) => {
    entries: RegistryEntry[];
    value: T;
}): T;
export declare function findEntry(entries: RegistryEntry[], session: string): RegistryEntry | undefined;
