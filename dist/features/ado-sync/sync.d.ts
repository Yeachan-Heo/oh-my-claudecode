import { type AdoConnection, type LocalStatus, type StateMap, type Resolved } from './config.js';
export interface SyncResult {
    code: number;
    stdout: string;
}
export interface PushOptions {
    dryRun: boolean;
}
export type Preference = 'newer' | 'local' | 'ado';
export interface PullFilters {
    areaPath?: string;
    iterationPath?: string;
    types: string[];
    states: string[];
}
export interface PullOptions {
    dryRun: boolean;
    prefer: Preference;
    filters: PullFilters;
}
/** The local status that a state of the service stands for: the state_map entries first (case-insensitive), then the Agile names. */
export declare function statusOfState(state: string, map: StateMap): LocalStatus;
/**
 * Sends the main list of the session. A task with no link is created in the initial state (the pending state of the map); when that is
 * not its state, it is moved there.
 * Each write is one request, never retried; a link is saved as soon as its work item exists, so a later failure cannot create it twice.
 * A linked task is moved only when its status differs from the status its link keeps (the one it had at the last sync), never because the
 * state of the service differs: a status the list normalized is no change. A task whose text is reworded is another task: links are by
 * the text, so the work item of the old text stays open.
 */
export declare function pushList(connection: AdoConnection, project: string, sessionId: string, env: NodeJS.ProcessEnv, options: PushOptions): Promise<SyncResult>;
/** The WIQL query of a pull: the projects, the filters, and from `since` (a UTC day) on when it is given. */
export declare function buildWiql(projects: string[], since: string | null, filters: PullFilters): string;
/** The filter flags as the query takes them; a value with a character outside the allowed set is a reason to refuse. */
export declare function parseFilters(flags: {
    areaPath?: string;
    iterationPath?: string;
    types?: string;
    states?: string;
}): Resolved<PullFilters>;
/**
 * Brings the work items of the query into the main list. A new work item becomes a task of the list and is linked. A linked task that
 * changed only on the service takes the status of its state; one that changed only here waits for the next push. A change on both sides
 * is a conflict: with `prefer` 'ado' the service wins, with 'local' this list wins, with 'newer' the later change wins (the list's time
 * of its last call against the service's ChangedDate). A linked task whose text the list no longer has is not brought back.
 * The list is saved in one call of the user, so the agent is told of the change once.
 */
export declare function pullList(connection: AdoConnection, projects: string[], sessionId: string, env: NodeJS.ProcessEnv, options: PullOptions): Promise<SyncResult>;
/**
 * One sync's turn of the reconciliation scan: every linked work item is read. A 404 drops the link and makes the task abandoned only when
 * the token can list the project: the service also answers 404 to a token without access, so an unconfirmed 404 is a warning and the
 * link stays. One the token cannot read (403) is reported and kept. The scan runs when `force` is set or when the syncs since the last
 * scan reach the interval (the counter is kept in the link file). A dry run neither counts nor scans.
 */
export declare function reconcileLinks(connection: AdoConnection, project: string, sessionId: string, env: NodeJS.ProcessEnv, options: {
    dryRun: boolean;
    force: boolean;
}): Promise<SyncResult>;
export interface SyncOptions extends PullOptions {
    pushOnly: boolean;
    pullOnly: boolean;
    reconcile: boolean;
}
/**
 * `omc tasks ado sync`: pull, then the reconciliation turn, then push. A pull that is refused stops the sync, so no push runs on a list
 * the pull could not save. With --pull-only or --push-only one side runs, and no reconciliation turn runs.
 */
export declare function syncMain(connection: AdoConnection, projects: string[], sessionId: string, env: NodeJS.ProcessEnv, options: SyncOptions): Promise<SyncResult>;
