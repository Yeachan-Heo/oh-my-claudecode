import type { CityResponse, Reader } from 'maxmind';
import { type GeoipConfig } from './config.js';
export type MaxmindModule = typeof import('maxmind');
export type FetchLike = (url: string, init: {
    signal: AbortSignal;
    redirect?: 'manual';
}) => Promise<Response>;
export interface GeoipStoreOptions {
    readonly storeDir: () => string;
    readonly fetchImpl: FetchLike;
    readonly now: () => number;
    readonly loadMaxmind: () => Promise<MaxmindModule>;
}
export declare function errorMessage(error: unknown): string;
/** The release URLs to try, in order: the current UTC month, then the previous one. One URL when the template has no date. */
export declare function releaseUrls(template: string, nowMs: number): string[];
export declare class GeoipDatabaseStore {
    private readonly options;
    private reader;
    private readerSource;
    private ensuring;
    private refreshFailedAt;
    private refreshing;
    private releaseTimer;
    constructor(options: GeoipStoreOptions);
    /** Runs `use` with the reader of the configured database. Throws when no database can be used. */
    withReader<T>(config: GeoipConfig, use: (reader: Reader<CityResponse>) => T): Promise<T>;
    private ensureSource;
    private checkUserFile;
    /** The downloaded copy: downloaded when missing, refreshed when stale. A failed refresh keeps the copy. */
    private ensureStoreFile;
    /**
     * Refreshes a stale copy while lookups answer from it, so a slow network does not hold the first lookup.
     * One refresh runs at a time. A success drops the reader so the next lookup reads the new file; a failure keeps the copy.
     */
    private refreshInBackground;
    /** Fetches the first release that is published, validates it, and replaces the file only after validation. */
    private download;
    /** Requests one release URL. Redirects are followed here, so every Location passes the SSRF guard before it is requested. */
    private fetchRelease;
    private scheduleRelease;
    private setReader;
    private parse;
    private loadMaxmind;
}
