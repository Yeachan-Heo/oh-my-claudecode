/**
 * `omc memory inbox`: reviews the memory candidates the capture hook wrote (OMC_MEMORY_CAPTURE=1).
 * Accepting writes through the same guarded paths as the project memory tools and wiki_ingest, so the write
 * guard (OMC_MEMORY_GUARD=1) judges the candidate. Rejecting only removes the row.
 */
import { type InboxRow } from '../../hooks/memory-capture/inbox.js';
export type InboxKind = 'note' | 'directive' | 'wiki';
/** Where `accept --as` can put a candidate. */
export declare const INBOX_KINDS: readonly InboxKind[];
export interface MemoryInboxListOptions {
    json?: boolean;
    workingDirectory?: string;
}
export interface MemoryInboxAcceptOptions {
    /** Default: note. */
    as?: InboxKind;
    workingDirectory?: string;
}
export interface MemoryInboxRejectOptions {
    workingDirectory?: string;
}
interface LoggerLike {
    log: (message?: unknown) => void;
    error: (message?: unknown) => void;
}
/** Prints the pending candidates. */
export declare function memoryInboxListCommand(options: MemoryInboxListOptions, logger?: LoggerLike): Promise<InboxRow[]>;
/** Removes a candidate from the inbox. Returns the process exit code: 0 on success, 1 when the id is unknown. */
export declare function memoryInboxRejectCommand(id: string, options: MemoryInboxRejectOptions, logger?: LoggerLike): Promise<number>;
/**
 * Writes a candidate to project memory or the wiki, then removes it from the inbox. Returns the exit code:
 * 0 on success, 1 for an unknown id, an unknown kind, or a write that failed (the candidate stays in the inbox).
 */
export declare function memoryInboxAcceptCommand(id: string, options: MemoryInboxAcceptOptions, logger?: LoggerLike): Promise<number>;
export {};
