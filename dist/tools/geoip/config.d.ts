/**
 * Settings of the ip_lookup tool, read from the environment on every call. The defaults follow the MIT-licensed
 * geolocation extension of openclaw (extensions/geolocation/src/config.ts). The DB-IP City Lite data is licensed under
 * CC BY 4.0, so every answer carries its attribution.
 */
/** The environment the tool reads: passed in, so tests do not change process.env. */
export type GeoipEnv = Record<string, string | undefined>;
export declare const DEFAULT_DATABASE_URL = "https://download.db-ip.com/free/dbip-city-lite-{yyyy}-{mm}.mmdb.gz";
export declare const DEFAULT_ATTRIBUTION_TEXT = "IP Geolocation by DB-IP";
export declare const DEFAULT_ATTRIBUTION_URL = "https://db-ip.com";
/** A downloaded database older than this is refreshed on the next lookup. */
export declare const REFRESH_INTERVAL_MS: number;
export interface GeoipConfig {
    /** OMC_GEOIP_DB: a database file the user provides. It is read as it is: never downloaded, never refreshed. */
    readonly dbPath: string | undefined;
    /** OMC_GEOIP_DOWNLOAD=0 turns the download of the database off. */
    readonly download: boolean;
    /** OMC_GEOIP_DB_URL: release URL template; {yyyy} and {mm} are the UTC year and month. */
    readonly databaseUrl: string;
    readonly attribution: {
        readonly text: string;
        readonly url: string;
    };
}
export declare function readGeoipConfig(env?: GeoipEnv): GeoipConfig;
