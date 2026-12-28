/**
 * The Azure DevOps REST client (api-version 7.1, the version the beads client uses: beads/internal/ado/types.go). It sends the token as
 * the basic credential of the request, and names only the method and the path of a failed request, so no error text carries the token.
 *
 * Retries follow beads/docs/integrations/azure-devops.md:355-361: at most three retries, and only for requests that read (GET and the
 * WIQL query), on network errors, 429 and 5xx. The backoff starts at one second with jitter; a numeric Retry-After replaces it. A write
 * is sent once, so a create is never doubled by a retry. A Retry-After above 60 s is not waited for: the request fails with the value named.
 */
import type { AdoConnection } from './config.js';
export declare const API_VERSION = "7.1";
export declare class AdoError extends Error {
    /** The HTTP status, or null when no response arrived. */
    readonly status: number | null;
    /** The delay the service asked for with Retry-After, in milliseconds. */
    readonly retryAfterMs: number | null;
    constructor(message: string, status: number | null, retryAfterMs?: number | null);
}
export interface AdoRequest {
    method: 'GET' | 'POST' | 'PATCH';
    /** The path under the base URL, starting with a slash. */
    path: string;
    query?: Record<string, string>;
    body?: unknown;
    /** The Content-Type of a body; application/json when omitted. */
    contentType?: string;
}
export interface WorkItemRef {
    id: number;
    rev: number;
}
/** A work item as the pull reads it: the revision, the title, the state and the time of the last change. */
export interface WorkItemData extends WorkItemRef {
    title: string;
    state: string;
    changed: string;
}
/** The most ids one batch read asks for (beads/docs/integrations/azure-devops.md: 200 work items per GET). */
export declare const BATCH_MAX = 200;
export declare class AdoClient {
    private readonly connection;
    constructor(connection: AdoConnection);
    /** A request, with the retries of its kind. The body of a 2xx response is parsed as JSON. */
    send(request: AdoRequest): Promise<unknown>;
    /** The body and the headers of a 2xx response, with the retries of the request's kind. */
    private exchange;
    private once;
    /** The team projects of the organization (or of the server), every page: the service names the next page in the continuation header. */
    projects(): Promise<string[]>;
    /** A new Task with this title, in the initial state of the process template. */
    createTask(project: string, title: string): Promise<WorkItemRef>;
    /** The ids of the work items a WIQL query selects. */
    wiql(project: string, query: string): Promise<number[]>;
    /** The work items with these ids, read in batches of BATCH_MAX. Ids the service does not return are left out. */
    workItems(project: string, ids: number[]): Promise<WorkItemData[]>;
    /** One work item. A deleted one is a 404, one the token cannot read a 403. */
    workItem(project: string, id: number): Promise<WorkItemData>;
    /** Sets the state of a work item. */
    setState(project: string, id: number, state: string): Promise<WorkItemRef>;
}
