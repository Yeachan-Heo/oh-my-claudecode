import type { LocalStatus, Resolved } from './config.js';
export interface LinkRecord {
    id: number;
    rev: number;
    status: LocalStatus;
    /** The Azure DevOps state the service had at the last sync (the state sent by a push, or the one a pull read). */
    state: string;
}
export interface LinkFile {
    /** When the last pull ran; the next incremental pull reads the work items changed from the UTC day before it on. */
    last_sync?: string;
    /** The filters of the pull that set last_sync: a pull with other filters reads the whole query. */
    last_sync_filters?: string;
    /** Syncs since the last reconciliation scan. */
    syncs_since_reconcile: number;
    /** The links by contentKey of the task text. */
    links: Record<string, LinkRecord>;
}
export declare const contentKey: (content: string) => string;
export declare const emptyLinks: () => LinkFile;
export declare function linksPath(sessionId: string, env: NodeJS.ProcessEnv): string;
/** The links of the session: an empty file when none was written yet; a file that cannot be read is a reason to stop, since
 *  an empty answer would create every work item a second time. */
export declare function readLinks(path: string): Resolved<LinkFile>;
export declare function writeLinks(path: string, file: LinkFile): void;
