/**
 * Settings of the ip_lookup tool, read from the environment on every call. The defaults follow the MIT-licensed
 * geolocation extension of openclaw (extensions/geolocation/src/config.ts). The DB-IP City Lite data is licensed under
 * CC BY 4.0, so every answer carries its attribution.
 */
export const DEFAULT_DATABASE_URL = 'https://download.db-ip.com/free/dbip-city-lite-{yyyy}-{mm}.mmdb.gz';
export const DEFAULT_ATTRIBUTION_TEXT = 'IP Geolocation by DB-IP';
export const DEFAULT_ATTRIBUTION_URL = 'https://db-ip.com';
/** A downloaded database older than this is refreshed on the next lookup. */
export const REFRESH_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
function optional(value) {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
}
export function readGeoipConfig(env = process.env) {
    return {
        dbPath: optional(env.OMC_GEOIP_DB),
        download: env.OMC_GEOIP_DOWNLOAD?.trim() !== '0',
        databaseUrl: optional(env.OMC_GEOIP_DB_URL) ?? DEFAULT_DATABASE_URL,
        attribution: {
            text: optional(env.OMC_GEOIP_ATTRIBUTION_TEXT) ?? DEFAULT_ATTRIBUTION_TEXT,
            url: optional(env.OMC_GEOIP_ATTRIBUTION_URL) ?? DEFAULT_ATTRIBUTION_URL,
        },
    };
}
