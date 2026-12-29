/**
 * The Notion sink of the publish queue. Each queued page becomes one row of a database the integration can reach, keyed by an
 * `Export Key` text property (`<source>:<key>`): a row that is already there is left alone, so a replay never writes a second copy.
 * The API calls, property names and limits follow claude-mem's Notion exporter (src/services/integrations/NotionExporter.ts,
 * Apache-2.0): 2022-06-28 API version, 100 children per request, at least 334 ms between requests, 200,000 characters per property,
 * and a 500 KB request cap that shortens the longest text and never the key.
 */
import type { PublishSink } from './drain.js';
export declare const NOTION_API_BASE = "https://api.notion.com/v1";
export declare const NOTION_API_VERSION = "2022-06-28";
/** About three requests per second, Notion's documented limit. */
export declare const NOTION_MIN_INTERVAL_MS = 334;
export declare const NOTION_REQUEST_TIMEOUT_MS = 15000;
/** Notion takes at most 100 children per request. */
export declare const NOTION_BLOCK_BATCH = 100;
/** Notion takes at most 200,000 characters in one property. A longer value is cut here, with a logged warning. */
export declare const NOTION_MAX_PROPERTY_CHARS = 200000;
/** A request payload is at most 500 KB. */
export declare const NOTION_MAX_REQUEST_BYTES = 500000;
export interface NotionSinkOptions {
    token: string;
    databaseId: string;
    sourceId: string;
    autoCreateProperties: boolean;
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    minIntervalMs?: number;
}
/** A non-2xx answer from Notion. Only the status, the error code and Retry-After are kept; the body can echo the page text. */
export declare class NotionHttpError extends Error {
    readonly status: number;
    readonly code: string | undefined;
    readonly retryAfterMs?: number | undefined;
    constructor(status: number, code: string | undefined, retryAfterMs?: number | undefined);
}
/** The 32-character id of a database, from the id itself, dashed or not, or from a database URL. Null when there is none. */
export declare function normalizeNotionDatabaseId(value: string): string | null;
/** The token of an internal integration: `ntn_` or `secret_` followed by its characters. */
export declare function isNotionToken(value: string): boolean;
export declare function createNotionSink(options: NotionSinkOptions): PublishSink;
/** The Notion sink from the environment. `OMC_NOTION_TOKEN`, `OMC_NOTION_DATABASE_ID`, `OMC_NOTION_AUTO_CREATE_PROPERTIES` (default true). */
export declare function notionSinkFromEnv(env: NodeJS.ProcessEnv, sourceId: string): PublishSink;
